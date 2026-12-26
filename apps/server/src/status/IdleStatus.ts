import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type ServerIdleBusyThread,
  type ServerIdleStatus,
  type ServerReleaseRunningTool,
} from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { PROCESS_BOUND_EFFECT_TYPES } from "../orchestration-v2/EffectOutbox.ts";

interface ThreadRow {
  readonly threadId: string;
  readonly title: string | null;
}

interface RunRow extends ThreadRow {
  readonly status: "queued" | "preparing" | "starting" | "running" | "waiting";
  readonly provider: string;
  /** 1 when the thread waits for room on this host (patches/fleet-placement.md). */
  readonly waitingForRoom: number;
}

interface SessionRow extends ThreadRow {
  readonly status: "starting" | "running" | "waiting";
  readonly provider: string;
}

interface RuntimeRequestRow extends ThreadRow {
  readonly kind: string;
  readonly responseType: string | null;
  /** 1 for a question restart recovery keeps answerable by message (ProviderRuntimeRecoveryService). */
  readonly answerableAfterRestart: number;
}

/** Work inside a provider process that outlives its turn: background commands, monitors, workflows. */
interface BackgroundRow extends ThreadRow {
  readonly detail: string | null;
}

interface EffectRow extends ThreadRow {
  readonly effectType: string;
  readonly status: string;
}

/** Restart-relevant V2 work, as recorded by the server that owns the database. */
interface IdleWork {
  readonly runs: ReadonlyArray<RunRow>;
  readonly sessions: ReadonlyArray<SessionRow>;
  readonly runtimeRequests: ReadonlyArray<RuntimeRequestRow>;
  readonly effects: ReadonlyArray<EffectRow>;
  readonly background: ReadonlyArray<BackgroundRow>;
}

// Startup recovery terminalizes active runs, stops provider sessions, closes requests that need
// the live provider, and cancels process-bound effects, so all of those block a restart. Queued
// runs, runs of threads waiting for room, requests answered by a later message and, for the
// release lease, turns waiting on such an answer survive the restart and are only counted.
function summarizeServerIdleStatus(
  work: IdleWork,
  checkedAt: string,
  options: IdleStatusOptions,
): ServerIdleStatus {
  const answerable = (request: RuntimeRequestRow) =>
    options.askingIsIdle === true &&
    request.kind === "user_input" &&
    request.responseType === "live" &&
    request.answerableAfterRestart === 1;
  const holdsProvider = (request: RuntimeRequestRow) =>
    request.responseType !== "message" &&
    request.responseType !== "not_resumable" &&
    !answerable(request);
  // A thread whose turn also waits on a request the restart would close stays busy. The lease's
  // caller checks that no tool call runs beside the question (status/http.ts).
  const blocked = new Set(work.runtimeRequests.filter(holdsProvider).map((row) => row.threadId));
  const asking = new Set(
    work.runtimeRequests
      .filter((request) => answerable(request) && !blocked.has(request.threadId))
      .map((request) => request.threadId),
  );
  const busyThreads: Array<ServerIdleBusyThread> = [];
  const seen = new Set<string>();
  const busy = (row: ThreadRow, thread: Omit<ServerIdleBusyThread, "threadId" | "title">) => {
    const threadId = ThreadId.make(row.threadId);
    const key = `${thread.source}:${thread.reason}:${threadId}`;
    if (seen.has(key)) return;
    seen.add(key);
    const title = row.title?.trim();
    busyThreads.push({ threadId, ...thread, ...(title ? { title } : {}) });
  };
  const counts = {
    liveActiveTurnCount: 0,
    projectedActiveTurnCount: 0,
    projectedStartingSessionCount: 0,
    projectedRunningTurnCount: 0,
    queuedMessageCount: 0,
    pendingApprovalCount: 0,
    pendingUserInputCount: 0,
  };

  for (const run of work.runs) {
    switch (run.status) {
      case "queued":
        counts.queuedMessageCount += 1;
        break;
      case "preparing":
        if (run.waitingForRoom === 1) {
          counts.queuedMessageCount += 1;
          break;
        }
        busy(run, {
          reason: "command-in-progress",
          source: "command-preprocessing",
          turnId: null,
          status: run.status,
          provider: run.provider,
          detail: "workspace preparation for the next run is still in progress",
        });
        break;
      case "starting":
        counts.projectedStartingSessionCount += 1;
        busy(run, {
          reason: "projected-session-starting",
          source: "projection",
          turnId: null,
          status: run.status,
          provider: run.provider,
        });
        break;
      case "running":
      case "waiting":
        counts.projectedRunningTurnCount += 1;
        if (asking.has(run.threadId)) break;
        busy(run, {
          reason: "projected-latest-turn-running",
          source: "projection",
          turnId: null,
          status: run.status,
          provider: run.provider,
        });
        break;
    }
  }

  for (const session of work.sessions) {
    const starting = session.status === "starting";
    if (starting) counts.projectedStartingSessionCount += 1;
    else counts.projectedActiveTurnCount += 1;
    if (!starting && asking.has(session.threadId)) continue;
    busy(session, {
      reason: starting ? "projected-session-starting" : "projected-active-turn",
      source: "projection",
      turnId: null,
      status: session.status,
      provider: session.provider,
    });
  }

  for (const request of work.runtimeRequests) {
    const userInput = request.kind === "user_input";
    if (userInput) counts.pendingUserInputCount += 1;
    else counts.pendingApprovalCount += 1;
    if (!holdsProvider(request)) continue;
    busy(request, {
      reason: userInput ? "pending-user-input" : "pending-approval",
      source: "projection",
      turnId: null,
      detail: "the provider process must stay alive to receive the answer",
    });
  }

  // A restart ends the provider process, and its background work with it (fu-13ec0516).
  for (const work_ of work.background) {
    busy(work_, {
      reason: "background-work",
      source: "projection",
      turnId: null,
      ...(work_.detail ? { detail: work_.detail } : {}),
    });
  }

  for (const effect of work.effects) {
    busy(effect, {
      reason: "command-in-progress",
      source: "command-preprocessing",
      turnId: null,
      status: effect.status,
      detail: `${effect.effectType} effect is ${effect.status}`,
    });
  }

  return {
    idle: busyThreads.length === 0,
    checkedAt,
    busyThreadCount: new Set(busyThreads.map((thread) => thread.threadId)).size,
    ...counts,
    busyThreads,
  };
}

const readIdleWork = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [runs, sessions, runtimeRequests, effects, backgroundTasks, subagents] = yield* Effect.all([
    sql<RunRow>`
      SELECT
        run.thread_id AS "threadId",
        thread.title,
        run.status,
        run.provider,
        CASE WHEN json_valid(thread.payload_json)
          THEN json_type(thread.payload_json, '$.placement.waitingSince') = 'text'
          ELSE 0
        END AS "waitingForRoom"
      FROM orchestration_v2_projection_runs AS run
      LEFT JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = run.thread_id
      WHERE thread.deleted_at IS NULL
        AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
    `,
    sql<SessionRow>`
      SELECT binding.thread_id AS "threadId", thread.title, session.status, session.provider
      FROM orchestration_v2_projection_provider_sessions AS session
      JOIN orchestration_v2_projection_provider_session_bindings AS binding
        ON binding.provider_session_id = session.provider_session_id
      LEFT JOIN orchestration_v2_projection_threads AS thread
        ON thread.thread_id = binding.thread_id
      WHERE thread.deleted_at IS NULL
        AND session.status IN ('starting', 'running', 'waiting')
    `,
    sql<RuntimeRequestRow>`
      SELECT
        request.thread_id AS "threadId",
        thread.title,
        request.kind,
        CASE WHEN json_valid(request.payload_json)
          THEN json_extract(request.payload_json, '$.responseCapability.type')
        END AS "responseType",
        CASE WHEN request.kind = 'user_input'
          AND NOT (
            json_valid(thread.payload_json)
            AND coalesce(json_extract(thread.payload_json, '$.lineage.relationshipToParent'), '') = 'subagent'
            AND coalesce(json_extract(thread.payload_json, '$.creationSource'), '') = 'provider'
          )
          AND EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_turn_items AS item
            WHERE item.thread_id = request.thread_id
              AND item.node_id = request.node_id
              AND item.type = 'user_input_request'
              AND json_valid(item.payload_json)
              AND json_extract(item.payload_json, '$.requestId') = request.runtime_request_id
              AND json_array_length(item.payload_json, '$.questions') > 0
              AND NOT EXISTS (
                SELECT 1 FROM json_each(item.payload_json, '$.questions') AS question
                WHERE trim(coalesce(json_extract(question.value, '$.question'), '')) = ''
              )
          )
          THEN 1 ELSE 0
        END AS "answerableAfterRestart"
      FROM orchestration_v2_projection_runtime_requests AS request
      LEFT JOIN orchestration_v2_projection_threads AS thread
        ON thread.thread_id = request.thread_id
      WHERE thread.deleted_at IS NULL AND request.status = 'pending'
    `,
    sql<EffectRow>`
      SELECT
        effect.thread_id AS "threadId",
        thread.title,
        effect.effect_type AS "effectType",
        effect.status
      FROM orchestration_v2_effect_outbox AS effect
      LEFT JOIN orchestration_v2_projection_threads AS thread
        ON thread.thread_id = effect.thread_id
      WHERE thread.deleted_at IS NULL
        AND effect.status IN ('pending', 'running')
        AND effect.effect_type IN ${sql.in(PROCESS_BOUND_EFFECT_TYPES)}
    `,
    sql<BackgroundRow>`
      SELECT
        provider_thread.thread_id AS "threadId",
        thread.title,
        (SELECT group_concat(coalesce(json_extract(task.value, '$.description'),
            json_extract(task.value, '$.kind')), ', ')
          FROM json_each(provider_thread.payload_json, '$.pendingBackgroundTasks') AS task
        ) AS "detail"
      FROM orchestration_v2_projection_provider_threads AS provider_thread
      LEFT JOIN orchestration_v2_projection_threads AS thread
        ON thread.thread_id = provider_thread.thread_id
      WHERE thread.deleted_at IS NULL
        AND json_valid(provider_thread.payload_json)
        AND json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
    `,
    sql<BackgroundRow>`
      SELECT
        subagent.thread_id AS "threadId",
        thread.title,
        CASE WHEN json_valid(subagent.payload_json)
            AND json_type(subagent.payload_json, '$.workflow') IS NOT NULL
          THEN 'a workflow' ELSE 'a subagent' END AS "detail"
      FROM orchestration_v2_projection_subagents AS subagent
      LEFT JOIN orchestration_v2_projection_threads AS thread
        ON thread.thread_id = subagent.thread_id
      WHERE thread.deleted_at IS NULL
        AND subagent.origin = 'provider_native'
        AND subagent.status IN ('pending', 'running', 'waiting')
    `,
  ]);
  return {
    runs,
    sessions,
    runtimeRequests,
    effects,
    background: [...backgroundTasks, ...subagents],
  } satisfies IdleWork;
});

export interface IdleStatusOptions {
  /**
   * The release lease's check: a turn waiting only on such an answer does not hold a restart.
   * Plain `t3 status idle` keeps it busy, because tower's sleep check reads it and a sleeping
   * tower can't take the answer.
   */
  readonly askingIsIdle?: boolean;
}

export const getServerIdleStatus = Effect.fn("getServerIdleStatus")(function* (
  options: IdleStatusOptions = {},
) {
  const work = yield* readIdleWork;
  const now = yield* DateTime.now;
  return summarizeServerIdleStatus(work, DateTime.formatIso(now), options);
});

interface RunningToolRow extends ThreadRow {
  readonly type: string;
  readonly toolName: string | null;
  readonly input: string | null;
  readonly fileName: string | null;
  readonly nativeId: string | null;
  readonly startedAt: string | null;
}

// Tools that only wait on other work. A restart ends the wait, and recovery wakes the turn for what
// it waited on, so a forced restart does not wait for them. Names are normalized as the Claude
// adapter does; MCP tools match by suffix.
const WAITING_TOOLS = new Set(["agent", "task", "taskoutput", "askuserquestion"]);
const WAITING_MCP_TOOL_SUFFIXES = ["t3threadwait", "delegatetask"];

const normalizedToolName = (toolName: string) => toolName.toLowerCase().replaceAll(/[\s_-]/g, "");

const isQuestion = (toolName: string | null) =>
  toolName !== null && normalizedToolName(toolName) === "askuserquestion";

const isWaitingTool = (toolName: string | null) => {
  if (toolName === null) return false;
  const normalized = normalizedToolName(toolName);
  return (
    WAITING_TOOLS.has(normalized) ||
    WAITING_MCP_TOOL_SUFFIXES.some(
      (suffix) => normalized.startsWith("mcp") && normalized.endsWith(suffix),
    )
  );
};

const toolLabel = (row: RunningToolRow) => {
  const text =
    row.type === "command_execution"
      ? row.input
      : row.type === "file_change"
        ? `edit ${row.fileName ?? "a file"}`
        : row.type === "approval_request"
          ? "a call that waits for approval"
          : (row.toolName ?? row.type);
  const compact = (text ?? row.type).replaceAll(/\s+/g, " ").trim();
  return compact.length > 120 ? `${compact.slice(0, 119)}…` : compact || row.type;
};

interface OwnerRow {
  readonly id: string;
}

interface RestartRow extends ThreadRow {
  readonly startedAt: string | null;
}

/**
 * Work a restart would cut, which the release lease waits for (patches/release-lease.md). Held calls
 * never count; `forced` also passes over tools that only wait, where the normal check passes over
 * only the question it exempts.
 */
export const getRunningToolCalls = Effect.fn("getRunningToolCalls")(function* (
  heldToolIds: ReadonlySet<string>,
  options: { readonly forced: boolean },
) {
  const sql = yield* SqlClient.SqlClient;
  // A native subagent's items have no run, and a steered run's old attempt can still run a tool
  // while the run starts again; both hang off a running provider turn. The owners are few, so the
  // items come through the provider turn and run indexes.
  const [turns, runs, restarts] = yield* Effect.all([
    sql<OwnerRow>`
      SELECT provider_turn_id AS "id"
      FROM orchestration_v2_projection_provider_turns
      WHERE status = 'running'
    `,
    sql<OwnerRow>`
      SELECT run_id AS "id"
      FROM orchestration_v2_projection_runs
      WHERE status IN ('running', 'starting')
    `,
    // Shutdown before the new attempt took its prompt would lose the user's steer.
    sql<RestartRow>`
      SELECT effect.thread_id AS "threadId", thread.title, effect.created_at AS "startedAt"
      FROM orchestration_v2_effect_outbox AS effect
      LEFT JOIN orchestration_v2_projection_threads AS thread
        ON thread.thread_id = effect.thread_id
      WHERE effect.effect_type = 'provider-turn.restart'
        AND effect.status IN ('pending', 'running')
        AND thread.deleted_at IS NULL
    `,
  ]);
  type ToolRow = RunningToolRow & { readonly turnItemId: string };
  const columns = sql`
    item.turn_item_id AS "turnItemId",
    item.thread_id AS "threadId",
    thread.title,
    item.type,
    json_extract(item.payload_json, '$.toolName') AS "toolName",
    CASE WHEN json_type(item.payload_json, '$.input') = 'text'
      THEN json_extract(item.payload_json, '$.input')
    END AS "input",
    json_extract(item.payload_json, '$.fileName') AS "fileName",
    json_extract(item.payload_json, '$.nativeItemRef.nativeId') AS "nativeId",
    json_extract(item.payload_json, '$.startedAt') AS "startedAt"
  `;
  const open = sql`
    thread.deleted_at IS NULL
    AND item.status IN ('pending', 'running', 'waiting')
    AND item.type IN (
      'command_execution', 'file_change', 'file_search', 'web_search', 'dynamic_tool',
      'approval_request'
    )
    AND json_valid(item.payload_json)
  `;
  const turnIds = turns.map((row) => row.id);
  const runIds = runs.map((row) => row.id);
  const byTurn =
    turnIds.length === 0
      ? []
      : yield* sql<ToolRow>`
          SELECT ${columns}
          FROM orchestration_v2_projection_turn_items AS item
          LEFT JOIN orchestration_v2_projection_threads AS thread
            ON thread.thread_id = item.thread_id
          WHERE item.provider_turn_id IN ${sql.in(turnIds)} AND ${open}
        `;
  const byRun =
    runIds.length === 0
      ? []
      : yield* sql<ToolRow>`
          SELECT ${columns}
          FROM orchestration_v2_projection_turn_items AS item
          LEFT JOIN orchestration_v2_projection_threads AS thread
            ON thread.thread_id = item.thread_id
          WHERE item.run_id IN ${sql.in(runIds)} AND ${open}
        `;
  const rows = [...new Map([...byTurn, ...byRun].map((row) => [row.turnItemId, row])).values()];
  const tools = rows.flatMap((row): Array<ServerReleaseRunningTool> => {
    if (row.nativeId !== null && heldToolIds.has(row.nativeId)) return [];
    if (
      row.type === "dynamic_tool" &&
      (options.forced ? isWaitingTool(row.toolName) : isQuestion(row.toolName))
    )
      return [];
    const title = row.title?.trim();
    return [
      {
        threadId: ThreadId.make(row.threadId),
        tool: toolLabel(row),
        ...(title ? { title } : {}),
        ...(typeof row.startedAt === "string" ? { startedAt: row.startedAt } : {}),
      },
    ];
  });
  return [
    ...tools,
    ...restarts.map((row): ServerReleaseRunningTool => {
      const title = row.title?.trim();
      return {
        threadId: ThreadId.make(row.threadId),
        tool: "a turn restarting with a new prompt",
        ...(title ? { title } : {}),
        ...(row.startedAt === null ? {} : { startedAt: row.startedAt }),
      };
    }),
  ];
});

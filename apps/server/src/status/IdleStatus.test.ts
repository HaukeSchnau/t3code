import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { formatForcedRestart, formatIdleStatus } from "../cli/status.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { getRunningToolCalls, getServerIdleStatus } from "./IdleStatus.ts";

const at = "2026-10-01T00:00:00.000Z";

const insertThread = (
  threadId: string,
  deletedAt: string | null = null,
  title = "Thread",
  payload: object = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, deleted_at, payload_json
      ) VALUES (
        ${threadId}, 'project', ${title}, 'codex', 'full-access', 'default',
        ${at}, ${at}, ${deletedAt}, ${JSON.stringify(payload)}
      )
    `;
  });

const insertRun = (threadId: string, ordinal: number, status: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json
      ) VALUES (${`${threadId}:run:${ordinal}`}, ${threadId}, ${ordinal}, 'codex', ${status}, ${at}, '{}')
    `;
  });

const insertSession = (threadId: string, status: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sessionId = `${threadId}:session`;
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_sessions (
        provider_session_id, thread_id, provider, status, updated_at, payload_json
      ) VALUES (${sessionId}, ${threadId}, 'codex', ${status}, ${at}, '{}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_session_bindings (provider_session_id, thread_id)
      VALUES (${sessionId}, ${threadId})
    `;
  });

const insertRequest = (threadId: string, kind: string, responseType: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runtime_requests (
        runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json
      ) VALUES (
        ${`${threadId}:${kind}:${responseType}`}, ${threadId}, 'node', ${kind}, 'pending', ${at},
        ${`{"responseCapability":{"type":"${responseType}"}}`}
      )
    `;
  });

const insertItem = (
  threadId: string,
  id: string,
  type: string,
  status: string,
  payload: Record<string, unknown>,
  owner: { readonly runId: string | null; readonly providerTurnId?: string } = {
    runId: `${threadId}:run:1`,
  },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, run_id, node_id, provider_turn_id, ordinal, type, status,
        updated_at, payload_json
      ) VALUES (
        ${id}, ${threadId}, ${owner.runId}, 'node', ${owner.providerTurnId ?? null}, 1, ${type},
        ${status}, ${at}, ${JSON.stringify({ id, type, status, ...payload })}
      )
    `;
  });

const insertProviderTurn = (threadId: string, providerTurnId: string, status: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_turns (
        provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, payload_json
      ) VALUES (${providerTurnId}, ${threadId}, ${`${threadId}:provider`}, 'node', 1, ${status}, '{}')
    `;
  });

const insertEffect = (threadId: string, effectType: string, status: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        available_at, created_at, updated_at
      ) VALUES (
        ${`${threadId}:${effectType}`}, 'command', ${threadId}, ${effectType}, '{}', ${status},
        ${at}, ${at}, ${at}
      )
    `;
  });

const busyReasons = Effect.map(getServerIdleStatus(), (status) =>
  status.busyThreads.map((thread) => `${thread.threadId}:${thread.reason}`).toSorted(),
);

it.effect("blocks restart on work that dies with the server process", () =>
  Effect.gen(function* () {
    for (const threadId of ["preparing", "running", "session", "approval", "effect"]) {
      yield* insertThread(threadId);
    }
    yield* insertRun("preparing", 1, "preparing");
    yield* insertRun("running", 1, "waiting");
    yield* insertSession("session", "running");
    yield* insertRequest("approval", "command", "live");
    yield* insertEffect("effect", "provider-turn.start", "pending");

    const status = yield* getServerIdleStatus();
    assert.isFalse(status.idle);
    assert.equal(status.busyThreadCount, 5);
    assert.equal(status.projectedRunningTurnCount, 1);
    assert.equal(status.projectedActiveTurnCount, 1);
    assert.equal(status.pendingApprovalCount, 1);
    assert.deepEqual(yield* busyReasons, [
      "approval:pending-approval",
      "effect:command-in-progress",
      "preparing:command-in-progress",
      "running:projected-latest-turn-running",
      "session:projected-active-turn",
    ]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("counts durable work without blocking restart", () =>
  Effect.gen(function* () {
    yield* insertThread("thread");
    yield* insertThread("deleted", at);
    yield* insertRun("thread", 1, "completed");
    yield* insertRun("thread", 2, "queued");
    yield* insertSession("thread", "ready");
    yield* insertRequest("thread", "user_input", "message");
    yield* insertEffect("thread", "checkpoint.capture", "running");
    yield* insertEffect("thread", "provider-turn.interrupt", "succeeded");
    yield* insertRun("deleted", 1, "running");
    // A placed thread waiting for room waits again after a restart.
    yield* insertThread("waiting", null, "Thread", { placement: { waitingSince: at } });
    yield* insertRun("waiting", 1, "preparing");

    const status = yield* getServerIdleStatus();
    assert.isTrue(status.idle);
    assert.equal(status.busyThreadCount, 0);
    assert.equal(status.queuedMessageCount, 2);
    assert.equal(status.pendingUserInputCount, 1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("names what keeps a release waiting, the user's questions first", () =>
  Effect.gen(function* () {
    yield* insertThread("turn", null, "Refactor the parser");
    yield* insertRun("turn", 1, "running");
    yield* insertThread("question", null, "M2 Office\nAttendance Patterns");
    yield* insertRun("question", 1, "running");
    yield* insertRequest("question", "user_input", "live");

    const status = yield* getServerIdleStatus();
    assert.equal(
      formatIdleStatus(status, { json: false }),
      [
        "T3 Code is busy with 2 threads:",
        '"M2 Office Attendance Patterns" (question) waits for an answer to its question',
        '"Refactor the parser" (turn) is running a turn',
      ].join("\n"),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "lets a release restart a turn that waits only on its user's answer, unless a provider asked",
  () =>
    Effect.gen(function* () {
      const question = (threadId: string) =>
        insertItem(threadId, `${threadId}:ask`, "user_input_request", "running", {
          requestId: `${threadId}:user_input:live`,
          questions: [{ id: "q", header: "Restart", question: "May T3 restart?", options: [] }],
        });
      yield* insertThread("asking", null, "Asks its user");
      yield* insertRun("asking", 1, "running");
      yield* insertSession("asking", "running");
      yield* insertRequest("asking", "user_input", "live");
      yield* question("asking");

      // Tower's sleep check still sees the question: a sleeping tower can't take the answer.
      assert.isFalse((yield* getServerIdleStatus()).idle);
      const asking = yield* getServerIdleStatus({ askingIsIdle: true });
      assert.isTrue(asking.idle);
      assert.equal(asking.pendingUserInputCount, 1);

      // The turn also waits on an approval, which the restart would close.
      yield* insertThread("approving", null, "Asks and waits for approval");
      yield* insertRun("approving", 1, "running");
      yield* insertRequest("approving", "user_input", "live");
      yield* question("approving");
      yield* insertRequest("approving", "command", "live");
      assert.deepEqual(
        (yield* getServerIdleStatus({ askingIsIdle: true })).busyThreads
          .map((thread) => `${thread.threadId}:${thread.reason}`)
          .toSorted(),
        ["approving:pending-approval", "approving:projected-latest-turn-running"],
      );
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM orchestration_v2_projection_runtime_requests WHERE thread_id = 'approving'`;
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE thread_id = 'approving'`;

      // A provider's own subagent thread can't take the answer by message after a restart.
      yield* insertThread("native", null, "Native subagent", {
        lineage: { relationshipToParent: "subagent" },
        creationSource: "provider",
      });
      yield* insertRun("native", 1, "running");
      yield* insertRequest("native", "user_input", "live");
      yield* question("native");
      const native = yield* getServerIdleStatus({ askingIsIdle: true });
      assert.deepEqual(
        native.busyThreads.map((thread) => `${thread.threadId}:${thread.reason}`).toSorted(),
        ["native:pending-user-input", "native:projected-latest-turn-running"],
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("lists running tool calls a forced restart waits for", () =>
  Effect.gen(function* () {
    yield* insertThread("busy", null, "Builds the flake");
    yield* insertRun("busy", 1, "running");
    yield* insertItem("busy", "build", "command_execution", "running", {
      input: "nix build .#checks",
      startedAt: at,
    });
    yield* insertItem("busy", "held", "command_execution", "pending", {
      input: "rm -rf result",
      nativeItemRef: { nativeId: "toolu_held" },
    });
    yield* insertItem("busy", "wait", "dynamic_tool", "running", {
      toolName: "mcp__t3-code__t3_thread_wait",
    });
    yield* insertItem("busy", "done", "command_execution", "completed", { input: "ls" });
    yield* insertThread("ended", null, "Ended");
    yield* insertRun("ended", 1, "completed");
    yield* insertItem("ended", "stale", "command_execution", "running", { input: "sleep 999" });
    // A Claude native subagent's calls belong to its own provider turn, not to a run.
    yield* insertThread("subagent", null, "Native subagent");
    yield* insertProviderTurn("subagent", "subagent:turn", "running");
    yield* insertItem(
      "subagent",
      "grep",
      "command_execution",
      "running",
      { input: "rg lease" },
      { runId: null, providerTurnId: "subagent:turn" },
    );

    // A steer's restart that hasn't reached the provider yet would lose the new prompt.
    yield* insertEffect("busy", "provider-turn.restart", "pending");
    const tools = (forced: boolean) =>
      getRunningToolCalls(new Set(["toolu_held"]), { forced }).pipe(
        Effect.map((calls) => calls.map((call) => call.tool).toSorted()),
      );
    assert.deepEqual(yield* tools(true), [
      "a turn restarting with a new prompt",
      "nix build .#checks",
      "rg lease",
    ]);
    // The normal check passes over only the question; a wait still runs beside it.
    assert.deepEqual(yield* tools(false), [
      "a turn restarting with a new prompt",
      "mcp__t3-code__t3_thread_wait",
      "nix build .#checks",
      "rg lease",
    ]);
    assert.deepEqual(
      (yield* getRunningToolCalls(new Set(), { forced: true })).find(
        (call) => call.tool === "nix build .#checks",
      ),
      {
        threadId: ThreadId.make("busy"),
        title: "Builds the flake",
        tool: "nix build .#checks",
        startedAt: at,
      },
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("says why a busy host restarts, and which tool calls the wait gave up on", () => {
  const lease = {
    forced: true,
    leaseId: "lease",
    status: { idle: false } as never,
  };
  assert.equal(
    formatForcedRestart(
      { lease: { ...lease, ready: true, runningTools: [] }, waitedMs: 4_000 },
      "2026-12-02T06:00:00Z",
    ),
    "A release has waited since 2026-12-02T06:00:00Z, so T3 Code restarts although it is busy: no tool call runs.",
  );
  assert.equal(
    formatForcedRestart(
      {
        lease: {
          ...lease,
          ready: false,
          runningTools: [
            { threadId: ThreadId.make("build"), title: "Builds\nthe flake", tool: "nix build" },
          ],
        },
        waitedMs: 600_000,
      },
      "2026-12-02T06:00:00Z",
    ),
    [
      "A release has waited since 2026-12-02T06:00:00Z, so T3 Code restarts although it is busy, after waiting 10 min for this tool call:",
      '"Builds the flake" (build) runs nix build',
    ].join("\n"),
  );
});

// fu-13ec0516: an ultracode workflow kept running after its turn ended, and a release nearly
// restarted T3 under it.
it.effect("blocks restart on background work that outlives its turn", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* insertThread("command", null, "Build the world game");
    yield* insertRun("command", 1, "completed");
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_threads (
        provider_thread_id, thread_id, provider, status, updated_at, payload_json
      ) VALUES (
        'command:provider', 'command', 'claudeAgent', 'idle', ${at},
        ${JSON.stringify({
          pendingBackgroundTasks: [
            { taskId: "b1", kind: "command", description: "pnpm test --watch" },
          ],
        })}
      )
    `;
    yield* insertThread("workflow");
    yield* insertRun("workflow", 1, "completed");
    yield* sql`
      INSERT INTO orchestration_v2_projection_subagents (
        subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json
      ) VALUES (
        'workflow:subagent', 'workflow', 'node', 'claudeAgent', 'provider_native', 'running', ${at},
        ${JSON.stringify({ workflow: { name: "ultracode" } })}
      )
    `;
    // A delegated child runs in its own thread, which survives a restart of this one.
    yield* insertThread("delegated");
    yield* sql`
      INSERT INTO orchestration_v2_projection_subagents (
        subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json
      ) VALUES ('delegated:child', 'delegated', 'node', 'claudeAgent', 'app_owned', 'running', ${at}, '{}')
    `;

    const status = yield* getServerIdleStatus();
    assert.isFalse(status.idle);
    assert.deepEqual(
      status.busyThreads
        .map((thread) => `${thread.threadId}:${thread.reason}:${thread.detail}`)
        .toSorted(),
      ["command:background-work:pnpm test --watch", "workflow:background-work:a workflow"],
    );
    assert.include(
      formatIdleStatus(status, { json: false }),
      '"Build the world game" (command) runs background work',
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

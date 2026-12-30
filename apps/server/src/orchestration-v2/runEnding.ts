import {
  isDelegatedAppThread,
  isOrchestrationV2WorkActive,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  RUN_STOPPED_BY_PROVIDER_REASON,
} from "@t3tools/contracts/orchestrationV2";
import { type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { isCodexOverloadFailure } from "@t3tools/shared/codexTurnContinuation";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";
import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
  ProjectionRecords,
  ProjectionRuntimeRecoveryState,
} from "./ProjectionStore.ts";
import {
  continuationFailedBeforePrompt,
  continuationStartRetryDelayMs,
} from "./RestartBackgroundNote.ts";

/**
 * How a run ended, decided here for everything that acts on it: T3's automatic resume, Needs you,
 * failure alerts and a delegated task's report (patches/run-endings.md).
 */
export type RunEnding =
  | { readonly type: "completed" }
  /** A Stop from the user, the watchdog or the delegating parent; or cancelled or rolled back. */
  | { readonly type: "stopped" }
  /** A usage limit or an overloaded Codex model, which their own workers resume. */
  | { readonly type: "recovering" }
  /**
   * The failure was not the turn's, so T3 resumes it once. `failure` is what the agent hears about.
   * `startRetryMs`: the provider never took the resuming turn's prompt, so it starts again then.
   * A delegated task's own failure is not resumed: its parent hears of it and decides.
   */
  | {
      readonly type: "resumable";
      readonly failure: OrchestrationV2ProviderFailure | null;
      readonly startRetryMs: number | null;
    }
  /**
   * A person has to look at it, or for a delegated task its parent. `resumed`: it already was T3's
   * automatic resume of a failed run. A failure without an error item, and an interruption nobody
   * asked for, have no `failure`.
   */
  | {
      readonly type: "needs_you";
      readonly failure: OrchestrationV2ProviderFailure | null;
      readonly resumed: boolean;
    };

type ProviderTurnState = Pick<
  OrchestrationV2ProviderTurn,
  "runAttemptId" | "providerThreadId" | "status" | "promptDropped"
>;

export interface RunEndingFacts {
  readonly run: OrchestrationV2Run;
  /** At least the runs `run` continues, back through its restart continuations. */
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  /** At least those runs' provider turns. */
  readonly providerTurns: ReadonlyArray<ProviderTurnState>;
  /** At least those runs' error items. */
  readonly turnItems: Parameters<typeof latestRootProviderFailure>[1];
  readonly stopRequested: boolean;
  /** The run's thread reports to the parent that delegated it. */
  readonly delegated: boolean;
}

/**
 * Process deaths, dropped streams, and failures their producer marks retryable, such as a session
 * that failed to open. One its producer marks not retryable (a request too large, a retry loop
 * that gave up), a refused or invalid request, a missing workspace and an error inside a running
 * turn are the turn's own.
 */
function notTheTurnsFault(failure: OrchestrationV2ProviderFailure): boolean {
  // Without its workspace a resume would run in the project checkout, so only a retry prepares it.
  if (failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE) return false;
  if (failure.retryable !== null) return failure.retryable;
  return failure.class === "transport_error" || failure.class === "unknown";
}

/** The run a chain of continuations the provider never took started from. */
function continuationOrigin(run: OrchestrationV2Run, facts: RunEndingFacts) {
  let current = run;
  for (const _ of facts.runs) {
    if (!continuationFailedBeforePrompt(current, facts.providerTurns)) break;
    const previous = facts.runs.find(
      (candidate) => candidate.id === current.restartContinuationOfRunId,
    );
    if (previous === undefined) break;
    current = previous;
  }
  return current;
}

/** Null while the run has not ended. */
export function runEnding(facts: RunEndingFacts): RunEnding | null {
  const { run } = facts;
  switch (run.status) {
    case "queued":
    case "preparing":
    case "starting":
    case "running":
      return null;
    case "completed":
    case "waiting":
      return { type: "completed" };
    case "cancelled":
    case "rolled_back":
      return { type: "stopped" };
    case "interrupted":
      return facts.stopRequested
        ? { type: "stopped" }
        : { type: "needs_you", failure: null, resumed: false };
    case "failed":
      break;
  }
  if (facts.stopRequested) return { type: "stopped" };
  const failure = latestRootProviderFailure(run, facts.turnItems);
  if (failure?.class === "usage_limit" || isCodexOverloadFailure(failure)) {
    return { type: "recovering" };
  }
  // The provider never took this continuation's prompt. A restart's continuation starts again a
  // few times, with backoff; a failed run's resume gets its one chance.
  if (continuationFailedBeforePrompt(run, facts.providerTurns)) {
    const originFailed = continuationOrigin(run, facts).status === "failed";
    const startRetryMs =
      failure?.retryable === false || originFailed
        ? undefined
        : continuationStartRetryDelayMs(run, facts);
    return startRetryMs === undefined
      ? { type: "needs_you", failure, resumed: originFailed }
      : { type: "resumable", failure, startRetryMs };
  }
  const resumed =
    facts.runs.find((candidate) => candidate.id === run.restartContinuationOfRunId)?.status ===
    "failed";
  return failure !== null && !resumed && !facts.delegated && notTheTurnsFault(failure)
    ? { type: "resumable", failure, startRetryMs: null }
    : { type: "needs_you", failure, resumed };
}

type ReadRecords<E> = <K extends ProjectionRecordField>(
  threadId: ThreadId,
  fields: ReadonlyArray<K>,
  filter?: ProjectionRecordFilter,
) => Effect.Effect<ProjectionRecords<K>, E>;

/**
 * A Stop from the user, the watchdog or the parent that delegated the task reached the run. Force
 * stop settles the run without a request; its result names it, where a provider's own names none.
 */
export const runStopRequested = Effect.fn("runEnding.runStopRequested")(function* <E>(
  getThreadRecords: ReadRecords<E>,
  thread: Pick<ProjectionRuntimeRecoveryState["thread"], "id" | "lineage" | "forkedFrom">,
  source: Pick<OrchestrationV2Run, "id" | "delegatedTaskId">,
) {
  const { turnItems } = yield* getThreadRecords(thread.id, ["turnItems"], {
    turnItemRunIds: [source.id],
    turnItemTypes: ["run_interrupt_request", "run_interrupt_result"],
    turnItemStatuses: ["completed", "interrupted"],
  });
  if (
    turnItems.some(
      (item) =>
        item.runId === source.id &&
        (item.type === "run_interrupt_request" ||
          (item.type === "run_interrupt_result" &&
            item.message !== RUN_STOPPED_BY_PROVIDER_REASON)),
    )
  )
    return true;
  const { lineage, forkedFrom } = thread;
  const taskId =
    source.delegatedTaskId ?? (forkedFrom?.type === "node" ? forkedFrom.nodeId : undefined);
  if (
    lineage.relationshipToParent !== "subagent" ||
    lineage.parentThreadId === null ||
    taskId === undefined
  )
    return false;
  const task = (yield* getThreadRecords(lineage.parentThreadId, ["subagents"], {
    subagentIds: [taskId],
  })).subagents.find((candidate) => candidate.id === taskId);
  // A settled task no longer owns later work in its thread.
  if (
    task === undefined ||
    task.runId === null ||
    task.result !== null ||
    !isOrchestrationV2WorkActive(task.status)
  )
    return false;
  return (
    (yield* getThreadRecords(lineage.parentThreadId, ["turnItems"], {
      turnItemTypes: ["run_interrupt_request"],
      turnItemStatuses: ["completed"],
      turnItemRunIds: [task.runId],
    })).turnItems.length > 0
  );
});

/** Reads what `runEnding` needs for one run. Null when the run is unknown. */
export const readRunEnding = Effect.fn("runEnding.read")(function* <E>(
  read: ReadRecords<E>,
  threadId: ThreadId,
  runId: RunId,
) {
  const { thread, runs } = yield* read(threadId, ["runs"], { runIds: [runId] });
  const run = runs.find((candidate) => candidate.id === runId);
  if (run === undefined) return null;
  const chain = [run];
  for (
    let sourceId = run.restartContinuationOfRunId;
    sourceId !== undefined && !chain.some((candidate) => candidate.id === sourceId);
  ) {
    const id = sourceId;
    const source = (yield* read(threadId, ["runs"], { runIds: [id] })).runs.find(
      (candidate) => candidate.id === id,
    );
    if (source === undefined) break;
    chain.push(source);
    sourceId = source.restartContinuationOfRunId;
  }
  const { providerTurns, turnItems } = yield* read(threadId, ["providerTurns", "turnItems"], {
    providerTurnAttemptIds: chain.flatMap((candidate) => candidate.activeAttemptId ?? []),
    turnItemRunIds: chain.map((candidate) => candidate.id),
    turnItemTypes: ["error"],
  });
  const ending = runEnding({
    run,
    runs: chain,
    providerTurns,
    turnItems,
    stopRequested: yield* runStopRequested(read, thread, run),
    delegated: isDelegatedAppThread(thread),
  });
  return { thread, run, ending };
});

import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  MessageId,
  type RunId,
  type ThreadId,
  ThreadAskId,
} from "@t3tools/contracts/baseSchemas";
import {
  idleCompactionOf,
  isCompactionCommandMessage,
  type OrchestrationV2Run,
  isDelegatedAppThread,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  isListedThreadLineage,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import { THREAD_ASK_LINE_MAX_LENGTH } from "@t3tools/contracts/threadAsks";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { ProjectionRecords, ProjectionRuntimeRecoveryState } from "./ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { isNativeMaintenanceCommand } from "./CommandPolicy.ts";
import { isPromptCacheWarm } from "./IdleCompaction.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import {
  type BackgroundWorkLossCause,
  awaitingProviderThreadId,
  cancelledTurnItemWork,
  isRestartContinuationSource,
  cancelledBeforeStart,
  isRestartNoteSource,
  neverStarted,
  restartCancelledBackgroundWorkNote,
  restartContinuationBlockReason,
  restartContinuationNote,
  CONTINUE_PROMPT,
  CUT_CALL_NOTE,
  compactLabel,
  failedRunContinuationText,
} from "./RestartBackgroundNote.ts";
import { readRunEnding, runStopRequested, type RunEnding } from "./runEnding.ts";

const MAX_CONTINUATION_CHAIN = 3;
const CONTINUATION_LOOP_WINDOW_MS = 5 * 60 * 1_000;

export function restartContinuationBlocked(
  ...args: Parameters<typeof restartContinuationBlockReason>
) {
  return restartContinuationBlockReason(...args) !== undefined;
}

/**
 * Background work the restart cuts, each of which wakes the thread (patches/thread-waits.md).
 * App-owned delegations continue in their own threads and report back.
 */
function hasOpenBackgroundWork(
  projection: Pick<ProjectionRuntimeRecoveryState, "runs" | "turnItems">,
  providerThread: ProjectionRuntimeRecoveryState["providerThreads"][number],
): boolean {
  const openItem = projection.turnItems.some((item) => {
    if (item.status !== "pending" && item.status !== "running" && item.status !== "waiting")
      return false;
    if (
      item.type === "subagent" &&
      item.origin === "app_owned" &&
      (item.childThreadId !== null || item.remoteChild !== undefined)
    )
      return false;
    return (
      cancelledTurnItemWork(item) !== undefined &&
      awaitingProviderThreadId(item, projection.runs) === providerThread.id
    );
  });
  return (
    openItem ||
    (providerThread.ownerNodeId === null &&
      (providerThread.pendingBackgroundTasks ?? []).length > 0)
  );
}

/** Settled runs require a live session so stale crash records cannot wake them. */
export function restartContinuationRun(
  projection: Pick<
    ProjectionRuntimeRecoveryState,
    | "thread"
    | "runs"
    | "providerThreads"
    | "providerSessions"
    | "providerTurns"
    | "runtimeRequests"
    | "turnItems"
  >,
  now: DateTime.Utc,
): OrchestrationV2Run | undefined {
  const run = projection.runs.reduce<OrchestrationV2Run | undefined>(
    (latest, candidate) =>
      candidate.status !== "queued" &&
      !neverStarted(candidate) &&
      (!latest || runRanAfter(candidate, latest))
        ? candidate
        : latest,
    undefined,
  );
  if (!run) return;
  const preparedContinuation =
    run.status === "starting" && run.restartContinuationOfRunId !== undefined;
  const settled = run.status === "completed" || run.status === "waiting";
  if (run.status !== "running" && !preparedContinuation && !settled) return;
  if (restartContinuationBlocked(projection, run, now, settled)) return;
  const liveTurnRequired = !preparedContinuation && !settled;
  if (projection.thread.providerInstanceId !== run.providerInstanceId) return;
  const providerThread = projection.providerThreads.find(
    (thread) => thread.id === run.providerThreadId,
  );
  if (
    !providerThread ||
    providerThread.appThreadId !== projection.thread.id ||
    providerThread.ownerNodeId !== null ||
    providerThread.providerInstanceId !== run.providerInstanceId ||
    providerThread.nativeThreadRef?.nativeId == null ||
    providerThread.nativeThreadRef.strength !== "strong" ||
    providerThread.nativeThreadRef.driver !== providerThread.driver ||
    (liveTurnRequired && providerThread.status !== "active") ||
    providerThread.status === "closed" ||
    providerThread.status === "archived"
  )
    return;
  const session = projection.providerSessions.find(
    (candidate) => candidate.id === providerThread.providerSessionId,
  );
  // Adapters remain ready during turns; only stopped or failed sessions rule out liveness.
  if (
    session === undefined ||
    session.providerInstanceId !== run.providerInstanceId ||
    session.driver !== providerThread.driver ||
    (!preparedContinuation && (session.status === "stopped" || session.status === "error"))
  )
    return;
  if (settled) return hasOpenBackgroundWork(projection, providerThread) ? run : undefined;
  if (
    liveTurnRequired &&
    !projection.providerTurns.some(
      (turn) =>
        turn.providerThreadId === providerThread.id &&
        turn.runAttemptId === run.activeAttemptId &&
        turn.status === "running",
    )
  )
    return;
  return run;
}

/** A turn that keeps crashing the server, or failing, would otherwise restart forever. */
function continuationChainExhausted(
  source: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
  processLossCount: number | undefined,
): boolean {
  let chainLength = 0;
  const loopWindowStart =
    DateTime.toEpochMillis(source.completedAt ?? source.requestedAt) - CONTINUATION_LOOP_WINDOW_MS;
  for (
    let run: OrchestrationV2Run | undefined = source;
    run?.restartContinuationOfRunId !== undefined && chainLength < MAX_CONTINUATION_CHAIN;
    run = runs.find((candidate) => candidate.id === run?.restartContinuationOfRunId)
  ) {
    if (DateTime.toEpochMillis(run.requestedAt) < loopWindowStart) break;
    chainLength += 1;
  }
  return processLossCount === undefined
    ? chainLength >= MAX_CONTINUATION_CHAIN
    : processLossCount > MAX_CONTINUATION_CHAIN;
}

const continuationMessageId = (sourceRunId: RunId) =>
  MessageId.make(`message:restart-continuation:${sourceRunId}`);

const continuationsEnabled = Effect.fn("RestartContinuation.continuationsEnabled")(function* (
  thread: Pick<OrchestrationV2AppThread, "projectId">,
) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const current = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
  return (
    current !== null &&
    resolveProjectSettings(current, thread.projectId).settings.continueThreadsAfterServerUpdate
  );
});

const skipContinuation = (
  ids: { readonly threadId: ThreadId; readonly sourceRunId: RunId },
  reason: string,
) => Effect.logInfo("orchestration-v2.restart-continuation.skipped", { ...ids, reason });

/** Starts the turn that continues `source`, or its cut `/compact` again; false when it did not start. */
const dispatchContinuation = Effect.fn("RestartContinuation.dispatchContinuation")(function* (
  threadId: ThreadId,
  source: OrchestrationV2Run,
  text: string,
  summary: string,
  compact?: OrchestrationV2ConversationMessage,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const ids = { threadId, sourceRunId: source.id };
  return yield* threads
    .dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`command:restart-continuation:${source.id}`),
      threadId,
      messageId: continuationMessageId(source.id),
      text: compact?.text ?? text,
      idleCompaction: compact && idleCompactionOf(compact),
      notification: compact
        ? undefined
        : {
            source: { kind: "system" },
            outcome: "updated",
            summary,
            detail: text,
          },
      attachments: [],
      modelSelection: source.modelSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: compact?.createdBy ?? "agent",
      // An agent's source distinguishes manual and idle compactions.
      creationSource: compact?.createdBy === "agent" ? compact.creationSource : "server",
      restartContinuationOfRunId: source.id,
    })
    .pipe(
      Effect.flatMap(({ storedEvents, replayed }) => {
        // The command accepts a continuation the thread no longer allows without starting a run.
        const created = storedEvents.find(({ event }) => event.type === "run.created");
        if (replayed) return skipContinuation(ids, "command-replayed").pipe(Effect.as(!!created));
        if (!created) return skipContinuation(ids, "no-run-created").pipe(Effect.as(false));
        return Effect.logInfo("orchestration-v2.restart-continuation.dispatched", {
          ...ids,
          runId: created.event.runId,
        }).pipe(Effect.as(true));
      }),
      // Disabled instances, and threads above a policy ceiling, cannot resume; still run success
      // cleanup so delegated children recover without futile retries.
      Effect.catchTags({
        ThreadManagementProviderInstanceDisabledError: () =>
          skipContinuation(ids, "instance-disabled").pipe(Effect.as(false)),
        OrchestratorRuntimeModeAboveCeilingError: () =>
          skipContinuation(ids, "above-ceiling").pipe(Effect.as(false)),
      }),
    );
});

/** The option a failed run's ask offers; the user's own words for it, sent as the reply. */
const FAILED_RUN_CONTINUE_OPTION = "Continue where you left off";

/** One ask per failure: a run whose workspace failed to prepare can fail again under its id. */
const failedRunAskId = (runId: RunId, failedAt: DateTime.Utc) =>
  ThreadAskId.make(`failed_run:${runId}@${DateTime.toEpochMillis(failedAt)}`);

type UnansweredEnding = Extract<RunEnding, { readonly type: "resumable" | "needs_you" }>;

/** Puts a failed run nobody resumes in Needs you. Tasks delegated here report to their parent. */
const raiseFailedRunAsk = Effect.fn("RestartContinuation.raiseFailedRunAsk")(function* (
  thread: OrchestrationV2AppThread,
  source: OrchestrationV2Run,
  ending: UnansweredEnding,
) {
  if (
    source.completedAt === null ||
    !isListedThreadLineage(thread.lineage) ||
    isDelegatedAppThread(thread) ||
    // Its new host owns its needs (patches/capsules.md).
    thread.move?.state === "moving" ||
    thread.move?.state === "moved"
  )
    return;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const askId = failedRunAskId(source.id, source.completedAt);
  // The workspace never existed, so a reply would run in the project checkout; the thread retries it.
  const unprepared = ending.failure?.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE;
  yield* threads.dispatch({
    type: "thread.ask.raise",
    commandId: CommandId.make(`thread-ask:${askId}`),
    threadId: thread.id,
    askId,
    source: { type: "turn_end", runId: source.id },
    text:
      ending.failure === null
        ? source.status === "interrupted"
          ? "The run was interrupted."
          : "The run failed."
        : (compactLabel(`Run failed: ${ending.failure.message}`, THREAD_ASK_LINE_MAX_LENGTH) ??
          "The run failed."),
    why:
      ending.type === "needs_you" && ending.resumed
        ? "It failed again after T3 Code resumed it once."
        : unprepared
          ? "Retry the workspace preparation from the thread."
          : "Nothing resumes it until you reply.",
    ...(unprepared ? {} : { options: [{ label: FAILED_RUN_CONTINUE_OPTION }] }),
    failedRun: { failedAt: DateTime.formatIso(source.completedAt) },
  });
});

type ContinuationProjection = ProjectionRecords<
  "messages" | "runs" | "providerTurns" | "attempts" | "runtimeRequests" | "turnItems"
>;

/** Someone answered the failure, or put its thread away. A Stop refuses the ask itself. */
const failedRunAnswered = (
  projection: Pick<ContinuationProjection, "thread" | "runs" | "runtimeRequests">,
  source: OrchestrationV2Run,
) =>
  projection.thread.archivedAt !== null ||
  projection.thread.deletedAt !== null ||
  projection.thread.settledOverride === "settled" ||
  projection.runs.some(
    (run) =>
      run.id !== source.id &&
      run.status !== "queued" &&
      !cancelledBeforeStart(run) &&
      runRanAfter(run, source),
  ) ||
  // A pending request already needs the user.
  projection.runtimeRequests.some((request) => request.status === "pending");

/**
 * A failed run (`runEnding`): resumed once when the failure was not the turn's, otherwise put in
 * Needs you. Nothing happens once someone answered it, stopped it or put its thread away.
 */
const continueFailedRun = Effect.fn("RestartContinuation.continueFailedRun")(function* (
  input: { readonly threadId: ThreadId; readonly processLossCount?: number | undefined },
  projection: ContinuationProjection,
  source: OrchestrationV2Run,
  ending: RunEnding | null | undefined,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  if (ending?.type !== "resumable" && ending?.type !== "needs_you") return;
  let { thread } = projection;
  if (failedRunAnswered(projection, source)) return;
  const sourceMessage = (yield* threads.getThreadRecords(input.threadId, ["messages"], {
    messageIds: [source.userMessageId],
  })).messages.find((message) => message.id === source.userMessageId);
  // A failed /compact is the user's to run again; one the server started for itself asks nothing.
  if (sourceMessage !== undefined && isNativeMaintenanceCommand(sourceMessage)) {
    if (sourceMessage.createdBy === "user") yield* raiseFailedRunAsk(thread, source, ending);
    return;
  }
  const resumes =
    ending.type === "resumable" &&
    // A failed turn has ended; only the thread and its requests decide.
    !restartContinuationBlocked(projection, source, yield* DateTime.now, true) &&
    thread.providerInstanceId === source.providerInstanceId &&
    (yield* continuationsEnabled(thread));
  if (resumes && continuationChainExhausted(source, projection.runs, input.processLossCount)) {
    yield* Effect.logWarning("Not resuming a run that failed too many times in a row", {
      threadId: input.threadId,
      sourceRunId: source.id,
    });
  } else if (resumes) {
    const text = failedRunContinuationText(
      ending.failure,
      restartContinuationNote(
        source,
        projection.runs,
        projection.providerTurns,
        projection.attempts,
      ).work,
    );
    if (
      yield* dispatchContinuation(
        input.threadId,
        source,
        text,
        "The run failed, so T3 Code resumed it once",
      )
    )
      return;
    // The thread changed while the resume was decided; it may have been answered or put away.
    const current = yield* threads.getThreadRecords(input.threadId, ["runs", "runtimeRequests"]);
    if (failedRunAnswered(current, source)) return;
    thread = current.thread;
  }
  yield* raiseFailedRunAsk(thread, source, ending);
});

export const continueRestartedRun = Effect.fn("RestartContinuation.continueRestartedRun")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly sourceRunId: RunId;
    readonly processLossCount?: number;
    readonly unheldQueuedRunIds?: ReadonlyArray<RunId>;
    readonly cause?: BackgroundWorkLossCause | "run_failed";
  }) {
    const ids = { threadId: input.threadId, sourceRunId: input.sourceRunId };
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const messageId = continuationMessageId(input.sourceRunId);
    const projection = yield* threads.getThreadRecords(
      input.threadId,
      ["messages", "runs", "providerTurns", "attempts", "runtimeRequests", "turnItems"],
      { messageIds: [messageId], turnItemTypes: ["secret_request"] },
    );
    if (projection.messages.some((message) => message.id === messageId))
      return yield* skipContinuation(ids, "already-dispatched");
    const source = projection.runs.find((run) => run.id === input.sourceRunId);
    if (source === undefined) return yield* skipContinuation(ids, "source-not-found");
    // A failed source is runEnding's, whichever effect woke it; only a restart's continuation the
    // provider never took starts again here, with the restart's own note.
    const { cause } = input;
    if (cause === "run_failed" || source.status === "failed") {
      const ending = (yield* readRunEnding(threads.getThreadRecords, input.threadId, source.id))
        ?.ending;
      if (cause === "run_failed" || ending?.type !== "resumable" || ending.startRetryMs === null)
        return yield* continueFailedRun(input, projection, source, ending);
    }
    if (!(yield* continuationsEnabled(projection.thread)))
      return yield* skipContinuation(ids, "disabled");
    if (
      source.status !== "failed" &&
      !isRestartContinuationSource(source, projection.providerTurns)
    )
      return yield* skipContinuation(ids, "source-ineligible");
    const settled = isRestartNoteSource(source, projection.providerTurns);
    const reason = restartContinuationBlockReason(projection, source, yield* DateTime.now, settled);
    if (reason) return yield* skipContinuation(ids, reason);
    if (
      projection.runs.some(
        (run) =>
          run.id !== source.id &&
          run.status !== "queued" &&
          !cancelledBeforeStart(run) &&
          runRanAfter(run, source),
      )
    )
      return yield* skipContinuation(ids, "newer-run");
    if (projection.thread.providerInstanceId !== source.providerInstanceId)
      return yield* skipContinuation(ids, "provider-changed");
    if (continuationChainExhausted(source, projection.runs, input.processLossCount)) {
      return yield* Effect.logWarning("orchestration-v2.restart-continuation.skipped", {
        ...ids,
        reason: "restart-limit",
      });
    }
    if (yield* runStopRequested(threads.getThreadRecords, projection.thread, source))
      return yield* skipContinuation(ids, "stop-requested");
    const sourceMessage = (yield* threads.getThreadRecords(input.threadId, ["messages"], {
      messageIds: [source.userMessageId],
    })).messages.find((message) => message.id === source.userMessageId);
    const compact =
      sourceMessage && isCompactionCommandMessage(sourceMessage) ? sourceMessage : undefined;
    if (sourceMessage && isNativeMaintenanceCommand(sourceMessage) && (!compact || settled))
      return yield* skipContinuation(ids, "maintenance-command");
    // With nothing waiting, this /compact only pays off while the cache it was sent to beat is warm.
    if (
      compact &&
      idleCompactionOf(compact) === "beforeCacheExpires" &&
      !projection.runs.some(
        (run) => run.status === "queued" && input.unheldQueuedRunIds?.includes(run.id),
      ) &&
      !isPromptCacheWarm(
        projection.providerTurns,
        source.providerThreadId,
        DateTime.toEpochMillis(yield* DateTime.now),
      )
    )
      return yield* skipContinuation(ids, "prompt-cache-expired");
    const note = restartContinuationNote(
      source,
      projection.runs,
      projection.providerTurns,
      projection.attempts,
    );
    const noteText =
      note.work.length === 0 ? undefined : restartCancelledBackgroundWorkNote(note.work, cause);
    const text =
      noteText === undefined
        ? CONTINUE_PROMPT
        : note.settled
          ? `${noteText}\n\n${CUT_CALL_NOTE}`
          : `${noteText}\n\n${CONTINUE_PROMPT}`;
    yield* dispatchContinuation(
      input.threadId,
      source,
      text,
      cause === "provider_exit"
        ? "The agent runtime exited and stopped background work"
        : note.settled
          ? "T3 Code restarted and stopped background work"
          : "T3 Code restarted and resumed this turn",
      compact,
    );
  },
  // Declined child continuations still owe parent results; existing continuation runs settle them instead.
  (effect, input) =>
    effect.pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          yield* threads.recoverDelegatedTask(input.threadId, { sourceRunId: input.sourceRunId });
        }),
      ),
    ),
);

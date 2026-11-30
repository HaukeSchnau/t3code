import type { TurnEndAskGenerationResult } from "@t3tools/provider-core/server/textGeneration";
import type { TurnEndOpenAsk } from "@t3tools/provider-core/server/textGenerationPrompts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  askedRunId,
  CommandId,
  isDelegatedAppThread,
  isListedThreadLineage,
  ThreadAskId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as NeedsYouLedger from "../agentAwareness/NeedsYouLedger.ts";
import { NEEDS_YOU_ALERT_WINDOW_MS } from "../agentAwareness/needsYouRules.ts";
import * as ServerSettings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { userWrotePastLinkCardsAt } from "./userTurn.ts";

const DETECT_CONCURRENCY = 3;
/** An ending whose cover an agent keeps replacing while the model reads stays covered after this. */
const MAX_READS = 3;
const FALLBACK_ASK = "Answer the agent's question";
/** A failed read is tried again while an ask raised from it would still alert: 7.5 minutes. */
const RETRY = Schedule.exponential("30 seconds").pipe(Schedule.upTo({ times: 4 }));

/** The turn-end ask of a run; one per run. */
const turnEndAskId = (runId: RunId) => ThreadAskId.make(`turn_end:${runId}`);
/** Enough for the asks one orchestration holds, without letting a crowded one bloat the prompt. */
const OPEN_ASKS_LIMIT = 12;

const openAskIds = (groups: ReadonlyArray<ProjectionStore.OrchestrationOpenAsks>) =>
  groups.flatMap((group) => group.asks.map((ask) => ask.id));

/** What the detector reads of the open asks around a run: newest first, this thread's first. */
export function turnEndOpenAsks(
  groups: ReadonlyArray<ProjectionStore.OrchestrationOpenAsks>,
): ReadonlyArray<TurnEndOpenAsk> {
  return groups
    .flatMap((group) =>
      group.asks.map((ask) => ({
        own: group.relation === "this",
        raisedAt: ask.raisedAt,
        ask: { thread: group.relation, title: group.title, text: ask.text },
      })),
    )
    .toSorted(
      (left, right) =>
        Number(right.own) - Number(left.own) || right.raisedAt.localeCompare(left.raisedAt),
    )
    .slice(0, OPEN_ASKS_LIMIT)
    .map(({ ask }) => ask);
}

class TurnEndAskDetector extends Context.Service<
  TurnEndAskDetector,
  {
    /** Asks the text-generation model whether the run's ending waits on the user. */
    readonly detect: (threadId: ThreadId, runId: RunId) => Effect.Effect<void>;
    /**
     * Reads the completed runs the needs-you ledger recorded (`needs_you_checks`) and nobody read
     * within the alert window, such as across a deploy.
     */
    readonly recover: Effect.Effect<void>;
    /** Waits until no detection is running. */
    readonly drain: Effect.Effect<void>;
    /** Once the ledger is ready, recovers while it reads each completed run the ledger records. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/orchestration-v2/TurnEndAskDetector") {}

export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const ledger = yield* NeedsYouLedger.NeedsYouLedger;
  const running = yield* FiberMap.make<RunId, void, never>();
  const permits = yield* Semaphore.make(DETECT_CONCURRENCY);

  // One lock per orchestration root, kept for the server's life: there are a few hundred roots.
  const locks = new Map<ThreadId, Semaphore.Semaphore>();
  const orchestrationLock = (rootThreadId: ThreadId) => {
    let lock = locks.get(rootThreadId);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(rootThreadId, lock);
    }
    return lock;
  };

  const raiseTurnEndAsk = Effect.fn("TurnEndAskDetector.raise")(function* (
    threadId: ThreadId,
    runId: RunId,
    generated: TurnEndAskGenerationResult,
  ) {
    yield* threads.dispatch({
      type: "thread.ask.raise",
      commandId: CommandId.make(`thread-ask:turn-end:${runId}`),
      threadId,
      askId: turnEndAskId(runId),
      source: { type: "turn_end", runId },
      text: generated.ask === "" ? FALLBACK_ASK : generated.ask,
      ...(generated.options.length === 0 ? {} : { options: generated.options }),
      ...(generated.why === "" ? {} : { why: generated.why }),
    });
  });

  /**
   * How the asks around the ending changed while the model read, and what the next read is shown:
   * the open asks now, plus shown asks the user answered or dismissed meanwhile, which settled
   * their decision and stay as cover. `lapsed` when an agent replaced or withdrew a shown ask;
   * `added` when an ask that was not shown is open now.
   */
  const coverSince = Effect.fn("TurnEndAskDetector.coverSince")(function* (
    shown: ReadonlyArray<ProjectionStore.OrchestrationOpenAsks>,
    now: ReadonlyArray<ProjectionStore.OrchestrationOpenAsks>,
  ) {
    const open = new Set(openAskIds(now));
    const seen = new Set(openAskIds(shown));
    let lapsed = false;
    const settled: Array<ProjectionStore.OrchestrationOpenAsks> = [];
    for (const group of shown) {
      const closed = group.asks.filter((ask) => !open.has(ask.id));
      if (closed.length === 0) continue;
      const { thread } = yield* threads.getThreadRecords(group.threadId, []);
      const statusOf = (id: ThreadAskId) => thread.asks?.find((ask) => ask.id === id)?.status;
      const kept = closed.filter((ask) => {
        const status = statusOf(ask.id);
        return status !== "replaced" && status !== "withdrawn";
      });
      if (kept.length < closed.length) lapsed = true;
      if (kept.length > 0) settled.push({ ...group, asks: kept });
    }
    const merged = now.map((group) => {
      const extra = settled.find((entry) => entry.threadId === group.threadId);
      return extra === undefined ? group : { ...group, asks: [...group.asks, ...extra.asks] };
    });
    return {
      lapsed,
      added: [...open].some((id) => !seen.has(id)),
      next: [
        ...merged,
        ...settled.filter((entry) => !now.some((group) => group.threadId === entry.threadId)),
      ],
    };
  });

  const classify = Effect.fn("TurnEndAskDetector.classify")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const shell = yield* threads.getThreadShell(threadId);
    // Subagents and delegated children ask through their parent as subagent requests.
    if (
      shell === null ||
      shell.archivedAt !== null ||
      shell.deletedAt !== null ||
      // Its world is leaving or gone; the ask would land on a thread that lives elsewhere.
      shell.move?.state === "moving" ||
      shell.move?.state === "moved" ||
      !isListedThreadLineage(shell.lineage) ||
      isDelegatedAppThread(shell)
    ) {
      return;
    }
    const { thread, runs, messages, turnItems } = yield* threads.getThreadRecords(
      threadId,
      ["runs", "messages", "turnItems"],
      {
        runIds: [runId],
        messageRunIds: [runId],
        messageRoles: ["assistant"],
        turnItemRunIds: [runId],
        turnItemTypes: ["run_interrupt_request"],
      },
    );
    const run = runs.find((candidate) => candidate.id === runId);
    if (
      run?.status !== "completed" ||
      run.completedAt === null ||
      turnItems.length > 0 ||
      // The run set a page's ask; its ending repeats that question, even once the user answered
      // or dismissed it. A withdrawn ask leaves the ending free to ask something else.
      thread.asks?.some((ask) => askedRunId(ask) === runId)
    ) {
      return;
    }
    // Every question or card the ending waited on, not the shell's summary, which a later run's
    // approval takes over. As in the shell, a secret card asks while its run is live, a link card
    // until the user writes after it; one the user answered after the run ended still asked then.
    const waiting = yield* threads.getThreadRecords(
      threadId,
      ["runs", "runtimeRequests", "turnItems"],
      {
        runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
        runtimeRequestStatuses: ["pending"],
        turnItemTypes: ["secret_request", "link_request"],
      },
    );
    const endedAt = run.completedAt;
    const before = (at: DateTime.Utc) => !DateTime.isGreaterThan(at, endedAt);
    // A reply bound to an ask answers that ask alone; it does not move past a link card.
    const wrote = userWrotePastLinkCardsAt(shell);
    const liveRunIds = new Set(waiting.runs.map((live) => live.id));
    if (
      waiting.runtimeRequests.some(
        (request) => request.kind !== "auth_refresh" && before(request.createdAt),
      ) ||
      waiting.turnItems.some((card) => {
        const asked = card.startedAt ?? card.updatedAt;
        const open =
          card.status === "waiting" || (card.completedAt !== null && !before(card.completedAt));
        return (
          card.nodeId !== null &&
          before(asked) &&
          (card.type === "secret_request"
            ? card.status === "waiting" && card.runId !== null && liveRunIds.has(card.runId)
            : open && (wrote === null || !DateTime.isGreaterThan(wrote, asked)))
        );
      })
    ) {
      return;
    }
    const finalMessage = messages
      .filter((message) => !message.streaming && message.text.trim() !== "")
      .toSorted((left, right) => DateTime.Order(left.createdAt, right.createdAt))
      .at(-1);
    if (finalMessage === undefined) return;
    const latestUserMessage = yield* projections.getLatestUserReply(threadId);
    // The user already wrote again; the decider would drop the ask anyway.
    if (
      latestUserMessage !== undefined &&
      DateTime.isGreaterThan(latestUserMessage.createdAt, run.completedAt)
    ) {
      return;
    }
    // What the ending answered, also a reply bound to an ask, which stops no ask but was still
    // the user's latest word, so the model can tell when the ending hands it back.
    const userMessage = yield* projections.getUserReplyAt(threadId, run.completedAt);
    const project = yield* projects.get(thread.projectId);
    if (Option.isNone(project)) return;

    const settings = yield* serverSettings.getSettings;
    const generate = (related: ReadonlyArray<ProjectionStore.OrchestrationOpenAsks>) =>
      textGeneration.generateTurnEndAsk({
        cwd: thread.worktreePath ?? project.value.workspaceRoot,
        finalMessage: finalMessage.text,
        userMessage: userMessage?.text,
        openAsks: turnEndOpenAsks(related),
        modelSelection: resolveProjectSettings(settings, thread.projectId).settings
          .textGenerationModelSelection,
        projectId: thread.projectId,
      });
    // One alert per problem: an ask already open here or in a related thread covers it. Each read
    // is checked against the asks open once the model answered: a shown ask that lapsed meanwhile
    // reads again, whatever the model said, and so does a raise when a related thread raised an
    // ask meanwhile, such as a sibling's page.
    let shown = (yield* projections.getOrchestrationOpenAsks(threadId)).groups;
    let generated = yield* generate(shown);
    for (let reads = 1; generated.waitsOnUser; reads += 1) {
      const now = (yield* projections.getOrchestrationOpenAsks(threadId)).groups;
      const cover = yield* coverSince(shown, now);
      if (!cover.lapsed && (generated.alreadyAsked || !cover.added)) {
        if (!generated.alreadyAsked) yield* raiseTurnEndAsk(threadId, runId, generated);
        return;
      }
      if (reads === MAX_READS) return;
      shown = cover.next;
      generated = yield* generate(cover.next);
    }
  });

  /**
   * Runs of one orchestration read one at a time, so a sibling's raise is seen, not raised twice.
   * A run waits for its orchestration before it takes a permit, so a busy orchestration never
   * holds the permits other orchestrations need.
   */
  const classifyInTurn = Effect.fn("TurnEndAskDetector.classifyInTurn")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const { rootThreadId } = yield* projections.getOrchestrationOpenAsks(threadId);
    yield* orchestrationLock(rootThreadId).withPermit(
      permits.withPermit(classify(threadId, runId)),
    );
  });

  /**
   * Reads the run once: the check is marked done only after the read and any raise succeeded, so
   * a failure is tried again within the window and on the next start. Each step is tried again on
   * its own, so a failed mark does not read the run again.
   */
  const detect: TurnEndAskDetector["Service"]["detect"] = (threadId, runId) =>
    FiberMap.run(
      running,
      runId,
      Effect.gen(function* () {
        if (yield* ledger.isChecked(runId).pipe(Effect.retry(RETRY))) return;
        yield* classifyInTurn(threadId, runId).pipe(Effect.retry(RETRY));
        yield* ledger.markChecked(runId).pipe(Effect.retry(RETRY));
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Turn-end ask detection failed", { threadId, runId, cause }),
        ),
      ),
      { onlyIfMissing: true },
    ).pipe(Effect.asVoid);

  // A failed read is tried again with the window's start as it is then.
  const recover = Effect.gen(function* () {
    const since = DateTime.toEpochMillis(yield* DateTime.now) - NEEDS_YOU_ALERT_WINDOW_MS;
    for (const check of yield* ledger.pendingChecks(since)) {
      yield* detect(check.threadId, check.runId);
    }
  }).pipe(
    Effect.retry(RETRY),
    Effect.catchCause((cause) => Effect.logWarning("Turn-end ask recovery failed", { cause })),
    Effect.withSpan("TurnEndAskDetector.recover"),
  );

  const start: TurnEndAskDetector["Service"]["start"] = Effect.fn("TurnEndAskDetector.start")(
    function* () {
      yield* forkParked(
        Effect.gen(function* () {
          yield* ledger.ready;
          const added = yield* PubSub.subscribe(ledger.checksAdded);
          // New checks do not wait while a failed backlog read is tried again.
          yield* Effect.all(
            [
              recover,
              Stream.runForEach(Stream.fromSubscription(added), (check) =>
                detect(check.threadId, check.runId),
              ),
            ],
            { concurrency: "unbounded", discard: true },
          );
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Turn-end ask detection stopped", { cause }),
          ),
        ),
      );
    },
  );

  return TurnEndAskDetector.of({
    detect,
    recover,
    drain: FiberMap.awaitEmpty(running),
    start,
  });
});

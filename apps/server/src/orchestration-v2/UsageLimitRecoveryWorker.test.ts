import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  UsageLimitSourceId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2DomainEvent,
  type ServerProviderUsageLimits,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  TEST_PROVIDER_DRIVER,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { limitRecoveryCommand, limitRecoveryEarlyResume } from "./usageLimitRecovery.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    yield* TestClock.setTime(startMs);
    const startAt = DateTime.makeUnsafe(startMs);
    const queries = yield* Queue.unbounded<number>();
    const settings = {
      autoResumeLimitedThreads: true,
      snoozeLimitedThreads: false,
    };

    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "usage-limit-recovery-worker" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer, runEffectWorker: false, settings },
    );
    const observedProjectionStore = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        return ProjectionStore.ProjectionStoreV2.of({
          ...store,
          getLimitRecoveryCandidates: (now) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
              Effect.andThen(store.getLimitRecoveryCandidates(now)),
            ),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));

    const workerDeps = Layer.mergeAll(
      baseRuntime,
      observedProjectionStore,
      Scheduler.layer,
      ServerSettings.layerTest(settings),
    );

    const threadId = ThreadId.make("thread:limit-recovery-idle-sweep");
    const armedRunId = RunId.make("run:limit-recovery-armed");
    const failedRunId = RunId.make("run:limit-recovery-failed");

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      // Seed one armed thread whose resetAt is 60s ahead so SQLite reports a 60s wake time.
      const thread = makeThread(threadId, startAt, {
        limitRecovery: {
          runId: armedRunId,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 60_000)),
          autoResume: true,
        },
      });
      yield* sink.write({
        events: [
          threadCreatedEvent("event:limit-sweep:thread", thread, startAt),
          runEvent(
            "event:limit-sweep:armed-run",
            "run.created",
            makeRun(threadId, armedRunId, startAt, {
              status: "completed",
              completedAt: startAt,
            }),
            startAt,
          ),
        ],
      });

      yield* Layer.build(UsageLimitRecoveryWorker.layer);

      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);

      const streamingEvent: OrchestrationV2DomainEvent = turnItemUpdatedEvent(
        "event:limit-sweep:assistant-delta",
        {
          id: TurnItemId.make("item:limit-sweep:assistant"),
          threadId,
          runId: armedRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: null,
          startedAt: DateTime.makeUnsafe(startMs + 60_000),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(startMs + 60_000),
          type: "assistant_message",
          messageId: MessageId.make("message:limit-sweep:assistant"),
          text: "working",
          streaming: true,
        },
        DateTime.makeUnsafe(startMs + 60_000),
      );
      yield* sink.write({ events: [streamingEvent] });
      yield* TestClock.adjust("30 seconds");

      const failedAt = DateTime.makeUnsafe(startMs + 90_000);
      yield* sink.write({
        events: [
          runEvent(
            "event:limit-sweep:failed-run",
            "run.updated",
            makeRun(threadId, failedRunId, failedAt, {
              ordinal: 2,
              status: "failed",
              completedAt: failedAt,
            }),
            failedAt,
          ),
        ],
      });
      yield* TestClock.adjust("5 seconds");
      // A streaming item does not wake the worker; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
      // The candidates leave out a moving thread, so the end of its move must re-run the sweep.
      yield* sink.write({
        events: [
          {
            ...threadCreatedEvent("event:limit-sweep:move-ended", thread, failedAt),
            id: EventId.make("event:limit-sweep:move-ended"),
            type: "thread.move-updated",
          },
        ],
      });
      yield* TestClock.adjust("5 seconds");
      assert.equal(yield* Queue.take(queries), 100_000);
    }).pipe(Effect.provide(workerDeps));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
    providerInstanceId: ProviderInstanceId.make("claude"),
    modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus-4-7" },
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });
});

/** Failed an hour ago, armed to auto-resume at a reset a day away. */
const waitingThread = (id: string, snooze: "recovery" | "user") => {
  const thread = failedThread(HOUR_MS, -24 * HOUR_MS);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    ...thread,
    id: ThreadId.make(id),
    limitRecovery: {
      runId: thread.latestRunId!,
      resetAt: thread.usageLimitResetAt!,
      autoResume: true,
      snooze: snooze === "recovery",
      requestId: CommandId.make("recovery:armed"),
    },
    snoozedUntil:
      snooze === "recovery"
        ? DateTime.makeUnsafe(thread.usageLimitResetAt!)
        : DateTime.makeUnsafe(nowMs + 2 * HOUR_MS),
  };
  return candidate;
};

describe("limitRecoveryEarlyResume", () => {
  it("continues a thread its recovery snoozed, before the reset", () => {
    const thread = waitingThread("thread:recovery-snoozed", "recovery");
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
    const early = limitRecoveryEarlyResume(thread, nowMs);
    assert.deepInclude(early, {
      type: "message.dispatch",
      usageLimitContinuationOfRunId: thread.latestRunId!,
      usageLimitRecoveryRequestId: CommandId.make("recovery:armed"),
      text: "Continue where you left off.",
    });
    // A declined early wake must not use up the resume at the reset.
    assert.notEqual(
      early?.commandId,
      limitRecoveryCommand(thread, true, Date.parse(thread.usageLimitResetAt!), true)?.commandId,
    );
  });

  it("never wakes a snooze the user set", () => {
    assert.isNull(limitRecoveryEarlyResume(waitingThread("thread:user-snoozed", "user"), nowMs));
  });

  it("leaves a thread alone when auto-resume is not armed", () => {
    const thread = waitingThread("thread:not-armed", "recovery");
    assert.isNull(
      limitRecoveryEarlyResume(
        { ...thread, limitRecovery: { ...thread.limitRecovery!, autoResume: false } },
        nowMs,
      ),
    );
  });
});

it.effect("a fresh hub reading with room wakes only the recovery-snoozed thread early", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const failedAt = DateTime.makeUnsafe(nowMs - HOUR_MS);
    const resetAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs + 24 * HOUR_MS));
    const sweepsDone = yield* Queue.unbounded<void>();
    const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
    const changes = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
    const sources = yield* Ref.make<ReadonlyArray<UsageLimitSourceSnapshot>>([]);
    const read = (
      usageLimits: Partial<ServerProviderUsageLimits> & { readonly readAt: number },
    ) => {
      const { readAt, ...rest } = usageLimits;
      const reading: UsageLimitSourceSnapshot = {
        id: UsageLimitSourceId.make("pool"),
        kind: "cliproxy",
        label: "Pool",
        origin: "http://hub.test",
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(readAt)),
        accounts: [
          {
            id: "account-1",
            driver: TEST_PROVIDER_DRIVER,
            usageLimits: {
              checkedAt: DateTime.formatIso(DateTime.makeUnsafe(readAt)),
              windows: [],
              ...rest,
            },
          },
        ],
      };
      return Ref.set(sources, [reading]).pipe(Effect.andThen(Queue.offer(changes, [reading])));
    };
    const weekly = (usedPercent: number) => [
      { id: "weekly", kind: "weekly" as const, label: "Weekly", usedPercent },
    ];
    // The hub is outside T3, so its readings come from a ref; the room check itself is real.
    const hubRoom = UsageLimitSources.layerHubRoom.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(UsageLimitSources.UsageLimitSources, {
            current: Ref.get(sources),
            streamChanges: Stream.fromQueue(changes),
            refresh: Effect.void,
            consumeResetCredit: () => Effect.die("The hub test redeems no reset credit."),
          }),
          Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
            getInstance: () =>
              Effect.succeed({
                driverKind: TEST_PROVIDER_DRIVER,
                snapshot: {
                  getSnapshot: Effect.succeed({ auth: { endpoint: "http://hub.test" } }),
                },
              } as never),
            listInstances: Effect.succeed([]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.never,
          }),
        ),
      ),
    );
    const settings = { autoResumeLimitedThreads: true, snoozeLimitedThreads: true };
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "usage-limit-recovery-hub-room" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { runEffectWorker: false, settings },
    );
    const observedProjectionStore = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        return ProjectionStore.ProjectionStoreV2.of({
          ...store,
          getLimitRecoveryWakeAt: (at) =>
            store
              .getLimitRecoveryWakeAt(at)
              .pipe(Effect.tap(() => Queue.offer(sweepsDone, undefined))),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));
    // The orchestrator's own hub check is covered in runtimeLayer.test.ts; this one is the sweep's.
    const observedThreads = Layer.effect(
      ThreadManagement.ThreadManagementService,
      Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        return ThreadManagement.ThreadManagementService.of({
          ...threads,
          dispatch: (command) =>
            Queue.offer(dispatched, command).pipe(Effect.andThen(threads.dispatch(command))),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));
    const workerDeps = Layer.mergeAll(
      baseRuntime,
      observedProjectionStore,
      observedThreads,
      hubRoom,
      Scheduler.layer,
      ServerSettings.layerTest(settings),
    );

    const seed = (id: string, snooze: "recovery" | "user") =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(id);
        const runId = RunId.make(`${id}:run`);
        yield* sink.write({
          events: [
            threadCreatedEvent(
              `${id}:created`,
              makeThread(threadId, failedAt, {
                limitRecovery: {
                  runId,
                  resetAt,
                  autoResume: true,
                  snooze: snooze === "recovery",
                  requestId: CommandId.make(`${id}:armed`),
                },
                snoozedUntil:
                  snooze === "recovery"
                    ? DateTime.makeUnsafe(resetAt)
                    : DateTime.makeUnsafe(nowMs + 2 * HOUR_MS),
              }),
              failedAt,
            ),
            runEvent(
              `${id}:run`,
              "run.created",
              makeRun(threadId, runId, failedAt, { status: "failed", completedAt: failedAt }),
              failedAt,
            ),
            turnItemUpdatedEvent(`${id}:error`, {
              id: TurnItemId.make(`${id}:error`),
              type: "error",
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "failed",
              title: "Usage limit reached",
              startedAt: failedAt,
              completedAt: failedAt,
              updatedAt: failedAt,
              failure: {
                class: "usage_limit",
                message: "Plan limit reached.",
                code: "usageLimitExceeded",
                retryable: null,
                resetAt,
              },
            }),
          ],
        });
        return threadId;
      });

    yield* Effect.gen(function* () {
      const recoverySnoozed = yield* seed("thread:recovery-snoozed", "recovery");
      yield* seed("thread:user-snoozed", "user");
      yield* Layer.build(UsageLimitRecoveryWorker.layer);
      yield* Queue.take(sweepsDone);
      // Each reading re-runs the sweep that idled until the reset a day away.
      const sweepAfter = (reading: Effect.Effect<boolean>) =>
        reading.pipe(
          Effect.andThen(TestClock.adjust("5 seconds")),
          Effect.andThen(Queue.take(sweepsDone)),
          Effect.andThen(Queue.clear(dispatched)),
        );
      assert.deepEqual(yield* sweepAfter(read({ readAt: nowMs, windows: weekly(100) })), []);
      assert.deepEqual(
        yield* sweepAfter(
          read({ readAt: nowMs, unavailable: { reason: "probeFailed" }, windows: weekly(10) }),
        ),
        [],
      );
      // Read before the failure, so the room may already be gone.
      assert.deepEqual(
        yield* sweepAfter(
          read({ readAt: DateTime.toEpochMillis(failedAt) - 60_000, windows: weekly(10) }),
        ),
        [],
      );
      const woken = yield* sweepAfter(read({ readAt: nowMs + 15_000, windows: weekly(10) }));
      assert.deepEqual(
        woken.map((command) => command.commandId),
        [
          `limit-early:${recoverySnoozed}:${recoverySnoozed}:run:${Date.parse(resetAt)}:${recoverySnoozed}:armed`,
        ],
      );
    }).pipe(Effect.provide(workerDeps));
  }),
);

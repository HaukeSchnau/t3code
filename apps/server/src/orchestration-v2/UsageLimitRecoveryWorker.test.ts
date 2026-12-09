import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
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

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import { limitRecoveryCommand, limitRecoveryEarlyResume } from "./UsageLimitRecoveryWorker.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    const queries = yield* Queue.unbounded<number>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
                Effect.as([]),
              ),
            // One armed thread resets at 60s.
            getLimitRecoveryWakeAt: (now) =>
              Effect.succeed(
                DateTime.toEpochMillis(now) < startMs + 60_000 ? startMs + 60_000 : null,
              ),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
            } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);
      yield* Queue.offer(events, {
        type: "turn-item.updated",
        payload: { type: "assistant_message" },
      } as never);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
      yield* TestClock.adjust("5 seconds");
      // A streaming item at 90s does not wake it; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
      // The candidates leave out a moving thread, so the end of its move must re-run the sweep.
      yield* Queue.offer(events, { type: "thread.move-updated" } as never);
      yield* TestClock.adjust("5 seconds");
      assert.equal(yield* Queue.take(queries), 100_000);
    }).pipe(Effect.provide(layer));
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

  it("arms a reset that is exactly 24 hours overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("does not arm a reset that is 24 hours and 1ms overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS + 1);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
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
    const failedAtMs = nowMs - HOUR_MS;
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
            driver: ProviderDriverKind.make("claudeAgent"),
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
    const hubRoom = UsageLimitSources.layerHubRoom.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(UsageLimitSources.UsageLimitSources)({
            current: Ref.get(sources),
            streamChanges: Stream.fromQueue(changes),
          }),
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            getInstance: () =>
              Effect.succeed({
                driverKind: ProviderDriverKind.make("claudeAgent"),
                snapshot: {
                  getSnapshot: Effect.succeed({ auth: { endpoint: "http://hub.test" } }),
                },
              } as never),
          }),
        ),
      ),
    );
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(hubRoom),
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () =>
              Effect.succeed([
                waitingThread("thread:recovery-snoozed", "recovery"),
                waitingThread("thread:user-snoozed", "user"),
              ]),
            getLimitRecoveryWakeAt: () =>
              Queue.offer(sweepsDone, undefined).pipe(Effect.as(nowMs + 24 * HOUR_MS)),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            dispatch: (command) => Queue.offer(dispatched, command).pipe(Effect.as({} as never)),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: true,
            } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      yield* Queue.take(sweepsDone);
      // Each reading re-runs the sweep that idled until the reset a day away.
      const sweepAfter = (reading: Effect.Effect<boolean>) =>
        reading.pipe(
          Effect.andThen(TestClock.adjust("5 seconds")),
          Effect.andThen(Queue.take(sweepsDone)),
          Effect.andThen(Queue.clear(dispatched)),
        );
      const fresh = nowMs;
      assert.deepEqual(yield* sweepAfter(read({ readAt: fresh, windows: weekly(100) })), []);
      assert.deepEqual(
        yield* sweepAfter(
          read({ readAt: fresh, unavailable: { reason: "probeFailed" }, windows: weekly(10) }),
        ),
        [],
      );
      // Read before the failure, so the room may already be gone.
      assert.deepEqual(
        yield* sweepAfter(read({ readAt: failedAtMs - 60_000, windows: weekly(10) })),
        [],
      );
      const woken = yield* sweepAfter(read({ readAt: fresh + 15_000, windows: weekly(10) }));
      assert.deepEqual(
        woken.map((command) => command.commandId),
        [
          limitRecoveryEarlyResume(waitingThread("thread:recovery-snoozed", "recovery"), nowMs)!
            .commandId,
        ],
      );
    }).pipe(Effect.provide(layer));
  }),
);

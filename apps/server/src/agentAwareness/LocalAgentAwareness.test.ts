import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  RelayAgentActivityState,
  RelayDeviceRegistrationRequest,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { makeMemorySecretStore } from "../auth/ServerSecretStore.testkit.ts";
import * as ApnsProvider from "./ApnsProvider.ts";
import {
  make as makeLocalAgentAwareness,
  makeLocalAgentActivityAggregate,
  type NeedsYouPush,
} from "./LocalAgentAwareness.ts";

const runningState = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
  projectTitle: "T3 Code",
  threadTitle: "Accountless notifications",
  phase: "running",
  headline: "Working",
  modelTitle: "Codex",
  updatedAt: "2026-08-10T12:00:00.000Z",
  deepLink: "/environment/environment-1/thread/thread-1",
} satisfies RelayAgentActivityState;

const registration = {
  deviceId: "device-1",
  label: "iPhone",
  platform: "ios",
  iosMajorVersion: 27,
  bundleId: "dev.schnau.t3code",
  apsEnvironment: "sandbox",
  pushToken: "device-token",
  preferences: {
    liveActivitiesEnabled: true,
    notificationsEnabled: true,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
    // The test clock starts at midnight.
    quietHours: { enabled: false, timeZone: "UTC" },
  },
} satisfies RelayDeviceRegistrationRequest;

describe("local agent-awareness aggregation", () => {
  it("keeps the single environment's active and recent terminal rows in one card", () => {
    const completed = {
      ...runningState,
      threadId: ThreadId.make("thread-2"),
      threadTitle: "Earlier task",
      phase: "completed",
      headline: "Done",
      updatedAt: "2026-08-10T11:59:00.000Z",
    } satisfies RelayAgentActivityState;

    expect(
      makeLocalAgentActivityAggregate({
        states: [runningState, completed],
        terminalState: null,
        nowMs: Date.parse("2026-08-10T12:01:00.000Z"),
      }),
    ).toMatchObject({
      subtitle: "Agent work in progress",
      activeCount: 1,
      activities: [
        { threadId: "thread-1", status: "Working" },
        { threadId: "thread-2", status: "Done" },
      ],
    });
  });

  it("keeps the needs-you count when no row is left, for the widget", () => {
    const nowMs = Date.parse("2026-08-10T12:00:00.000Z");
    expect(
      makeLocalAgentActivityAggregate({
        states: [],
        terminalState: null,
        nowMs,
        attentionCount: 2,
      }),
    ).toMatchObject({ activeCount: 0, attentionCount: 2, activities: [] });
    expect(
      makeLocalAgentActivityAggregate({
        states: [],
        terminalState: null,
        nowMs,
        attentionCount: 0,
      }),
    ).toBeNull();
  });

  it("expires abandoned running work from the aggregate", () => {
    expect(
      makeLocalAgentActivityAggregate({
        states: [runningState],
        terminalState: null,
        nowMs: Date.parse("2026-08-10T14:00:01.000Z"),
      }),
    ).toBeNull();
  });

  const delivered = { ok: true, status: 200, reason: null, apnsId: "apns-id" } as const;

  /** `count` threads that need the user, the first `count` of the same few. */
  const threads = (count: number, from = 0) =>
    Array.from({ length: count }, (_, index) => ({
      id: ThreadId.make(`thread-${from + index}`),
      title: "",
      needs: [],
    }));

  const ids = (count: number, from = 0) => new Set(threads(count, from).map(({ id }) => id));

  const makeAwareness = (
    apns: ApnsProvider.ApnsProvider["Service"],
    appIconBadge?: "own" | "sum" | "none",
    secrets: ServerSecretStore.ServerSecretStore["Service"] = makeMemorySecretStore(),
  ) =>
    makeLocalAgentAwareness.pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
      Effect.provideService(ApnsProvider.ApnsProvider, apns),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: appIconBadge === undefined ? {} : { T3CODE_APP_ICON_BADGE: appIconBadge },
          }),
        ),
      ),
    );

  /** APNs that records each badge and alert as `<token>:<badge>`. */
  const recordingApns = Effect.gen(function* () {
    const badges = yield* Ref.make<ReadonlyArray<string>>([]);
    const alerts = yield* Ref.make<ReadonlyArray<string>>([]);
    const apns: ApnsProvider.ApnsProvider["Service"] = {
      configured: true,
      sendLiveActivity: () => Effect.succeed(delivered),
      sendBadge: (input) =>
        Ref.update(badges, (all) => [...all, `${input.target.token}:${input.badge}`]).pipe(
          Effect.as(delivered),
        ),
      sendNotification: (input) =>
        Ref.update(alerts, (all) => [...all, `${input.target.token}:${input.badge}`]).pipe(
          Effect.as(delivered),
        ),
    };
    return { apns, badges, alerts };
  });

  const alertTo = (device: string) => ({
    device,
    prepare: Effect.succeed({
      push: {
        title: "Accountless notifications",
        body: "Pick blue or green?",
        environmentId: runningState.environmentId,
        threadId: runningState.threadId,
        deepLink: runningState.deepLink,
        kind: "input" as const,
        collapseKey: "ask:1",
      },
      silent: false,
    }),
  });

  it.effect(
    "updates the Live Activity from rows without alerting, keeps a push token that changed meanwhile, and sends a refused end again",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-10T12:00:30.000Z"));
        const updates = yield* Ref.make<ReadonlyArray<string>>([]);
        const sending = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        // APNs refuses the first end for now.
        let endFails = 1;
        const awareness = yield* makeAwareness({
          configured: true,
          sendLiveActivity: (input) =>
            Deferred.succeed(sending, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(Ref.update(updates, (all) => [...all, input.event])),
              Effect.andThen(
                Effect.sync(() =>
                  input.event === "end" && endFails-- > 0
                    ? { ...delivered, ok: false, status: 503 }
                    : delivered,
                ),
              ),
            ),
          sendBadge: () => Effect.die("Badge delivery was not expected"),
          sendNotification: () => Effect.die("Rows must not alert"),
        });
        yield* awareness.registerDevice(registration);
        yield* awareness.publish({ threadId: runningState.threadId, state: runningState });
        // The phone registers a new push token while its Live Activity's first update is sent.
        const registering = yield* awareness
          .registerLiveActivity({
            deviceId: registration.deviceId,
            activityPushToken: "activity-token",
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(sending);
        yield* awareness.registerDevice({ ...registration, pushToken: "new-token" });
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(registering);
        expect((yield* awareness.alertTargets("input")).map((target) => target.token)).toEqual([
          "new-token",
        ]);
        for (const phase of ["waiting_for_input", "completed"] as const) {
          yield* awareness.publish({
            threadId: runningState.threadId,
            state: { ...runningState, phase, updatedAt: "2026-08-10T12:00:20.000Z" },
          });
        }
        // The next publication sends the end again.
        yield* awareness.publish({ threadId: runningState.threadId, state: null });
        expect(yield* Ref.get(updates)).toEqual(["update", "update", "end", "end"]);
      }),
  );

  it.effect("delivers an alert to a device that wants it, and says what became of it", () =>
    Effect.gen(function* () {
      const sent = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
      let next: ApnsProvider.ApnsDeliveryResult | "no answer" = delivered;
      // What the provider reports when APNs does not answer by its deadline.
      const noAnswer = new ApnsProvider.ApnsProviderDeliveryError({
        message: "APNs did not answer.",
        tokenSuffix: "e-token",
        cause: "deadline",
      });
      const awareness = yield* makeAwareness({
        configured: true,
        sendLiveActivity: () => Effect.die("Live Activity delivery was not expected"),
        sendBadge: () => Effect.succeed(delivered),
        sendNotification: ({ target: _target, ...input }) =>
          Ref.update(sent, (all) => [...all, input]).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                next === "no answer" ? Effect.fail(noAnswer) : Effect.succeed(next),
              ),
            ),
          ),
      });
      yield* awareness.registerDevice(registration);
      yield* awareness.setNeedsYouThreads(threads(2));
      const push: NeedsYouPush = {
        title: "Accountless notifications",
        body: "Pick blue or green?",
        environmentId: runningState.environmentId,
        threadId: runningState.threadId,
        deepLink: runningState.deepLink,
        kind: "input",
        collapseKey: "run:1",
      };
      const deliver = (silent = false, input: Partial<NeedsYouPush> = {}) =>
        awareness.deliverAlert({
          device: "device-1",
          prepare: Effect.succeed({ push: { ...push, ...input }, silent }),
        });
      expect((yield* awareness.alertTargets("input")).map((target) => target.token)).toEqual([
        "device-token",
      ]);
      expect(yield* deliver()).toBe("accepted");
      expect(yield* deliver(true)).toBe("accepted");
      expect(yield* deliver(false, { kind: "digest", title: "2 threads need you" })).toBe(
        "accepted",
      );
      expect(
        (yield* Ref.get(sent)).map((input) => [
          input.title,
          input.collapseId,
          input.badge,
          input.category,
          input.interruptionLevel,
          input.silent,
        ]),
      ).toEqual([
        // A question breaks through Focus.
        [
          "Accountless notifications",
          ApnsProvider.apnsCollapseId("run:1"),
          2,
          "AGENT_INPUT",
          "time-sensitive",
          false,
        ],
        // An ask replacing its run's "Done" is quiet.
        [
          "Accountless notifications",
          ApnsProvider.apnsCollapseId("run:1"),
          2,
          "AGENT_INPUT",
          undefined,
          true,
        ],
        [
          "2 threads need you",
          ApnsProvider.apnsCollapseId("run:1"),
          2,
          undefined,
          undefined,
          false,
        ],
      ]);

      // Server trouble passes; a refusal does not; no answer by the deadline fails.
      next = { ...delivered, ok: false, status: 503 };
      expect(yield* deliver()).toBe("failed");
      next = { ...delivered, ok: false, status: 400, reason: "PayloadTooLarge" };
      expect(yield* deliver()).toBe("rejected");
      next = "no answer";
      expect(yield* deliver()).toBe("failed");

      // A device that turned this kind off, or another token, no longer gets it.
      yield* awareness.registerDevice({
        ...registration,
        preferences: { ...registration.preferences, notifyOnInput: false },
      });
      expect(yield* awareness.alertTargets("input")).toEqual([]);
      expect(yield* deliver()).toBe("gone");
      // An ask that took a failure's place still goes where failure alerts are on.
      next = delivered;
      expect((yield* awareness.alertTargets("input", true)).map((target) => target.token)).toEqual([
        "device-token",
      ]);
      expect(yield* deliver(false, { standsForFailure: true })).toBe("accepted");
      expect(
        yield* awareness.deliverAlert({
          device: "device-1",
          prepare: Effect.succeed({ push, silent: false }),
        }),
      ).toBe("gone");
    }),
  );

  it.effect(
    "sends the stuck-alerts alarm to every device with notifications on, opening no thread, while an alert holds the lock",
    () =>
      Effect.gen(function* () {
        const sent = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
        const awareness = yield* makeAwareness({
          configured: true,
          sendLiveActivity: () => Effect.die("Live Activity delivery was not expected"),
          sendBadge: () => Effect.succeed(delivered),
          sendNotification: ({ target: _target, ...input }) =>
            Ref.update(sent, (all) => [...all, input]).pipe(Effect.as(delivered)),
        });
        // Every kind switched off: the alarm is about all of them.
        const quiet = {
          ...registration.preferences,
          notifyOnApproval: false,
          notifyOnInput: false,
          notifyOnCompletion: false,
          notifyOnFailure: false,
        };
        yield* awareness.registerDevice({ ...registration, preferences: quiet });
        expect((yield* awareness.alertTargets("alarm")).map((target) => target.token)).toEqual([
          "device-token",
        ]);
        const alarm: NeedsYouPush = {
          title: "Alerts are stuck",
          body: "Alerts from srv-2 stopped 10 minutes ago. Threads may be waiting for you.",
          environmentId: runningState.environmentId,
          threadId: "",
          deepLink: "/",
          kind: "alarm",
          collapseKey: "needs-you-stalled",
        };
        // An alert waits under the lock on a decision that never comes, as on a stuck read.
        yield* awareness
          .deliverAlert({ device: "device-1", prepare: Effect.never })
          .pipe(Effect.forkChild({ startImmediately: true }));
        expect(yield* awareness.deliverAlarm({ token: "device-token", push: alarm })).toBe(
          "accepted",
        );
        expect(
          (yield* Ref.get(sent)).map((input) => [
            input.title,
            input.threadId,
            input.deepLink,
            input.collapseId,
            input.category,
            input.interruptionLevel,
            input.silent,
            input.badge,
          ]),
        ).toEqual([
          [
            "Alerts are stuck",
            "",
            "/",
            ApnsProvider.apnsCollapseId("needs-you-stalled"),
            undefined,
            undefined,
            false,
            undefined,
          ],
        ]);
        yield* awareness.registerDevice({
          ...registration,
          preferences: { ...quiet, notificationsEnabled: false },
        });
        expect(yield* awareness.alertTargets("alarm")).toEqual([]);
      }),
  );

  it.effect("keeps the badge an alert saved while an alarm waited for APNs", () =>
    Effect.gen(function* () {
      const alarmSending = yield* Deferred.make<void>();
      const releaseAlarm = yield* Deferred.make<void>();
      const badges = yield* Ref.make<ReadonlyArray<number>>([]);
      let answer: ApnsProvider.ApnsDeliveryResult = delivered;
      const awareness = yield* makeAwareness({
        configured: true,
        sendLiveActivity: () => Effect.succeed(delivered),
        sendBadge: (input) =>
          Ref.update(badges, (all) => [...all, input.badge]).pipe(Effect.as(delivered)),
        sendNotification: (input) =>
          input.title === "Alerts are stuck"
            ? Deferred.succeed(alarmSending, undefined).pipe(
                Effect.andThen(Deferred.await(releaseAlarm)),
                Effect.andThen(Effect.sync(() => answer)),
              )
            : Effect.succeed(delivered),
      });
      yield* awareness.registerDevice(registration);
      yield* awareness.setNeedsYouThreads(threads(4));
      const push: NeedsYouPush = {
        title: "Alerts are stuck",
        body: "Alerts from srv-2 stopped 10 minutes ago. Threads may be waiting for you.",
        environmentId: runningState.environmentId,
        threadId: "",
        deepLink: "/",
        kind: "alarm",
        collapseKey: "needs-you-stalled",
      };
      const alarm = yield* awareness
        .deliverAlarm({ token: "device-token", push })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(alarmSending);
      // An alert goes out with the count meanwhile, and the device now has badge 4.
      expect(
        yield* awareness.deliverAlert({
          device: "device-1",
          prepare: Effect.succeed({
            push: { ...push, title: "Thread", kind: "input" as const, collapseKey: "ask:1" },
            silent: false,
          }),
        }),
      ).toBe("accepted");
      yield* Deferred.succeed(releaseAlarm, undefined);
      expect(yield* Fiber.join(alarm)).toBe("accepted");
      // The count reconcile finds badge 4 there and sends nothing.
      yield* TestClock.adjust("3 seconds");
      expect(yield* Ref.get(badges)).toEqual([]);
      // A token APNs calls gone is still dropped.
      answer = { ...delivered, ok: false, status: 410, reason: "Unregistered" };
      expect(yield* awareness.deliverAlarm({ token: "device-token", push })).toBe("rejected");
      expect(yield* awareness.alertTargets("alarm")).toEqual([
        { deviceId: "device-1", token: null },
      ]);
    }),
  );

  it.effect("decides an alert only once it holds the lock a badge request kept", () =>
    Effect.gen(function* () {
      const badgeSending = yield* Deferred.make<void>();
      const releaseBadge = yield* Deferred.make<void>();
      const sent = yield* Ref.make<ReadonlyArray<string>>([]);
      const awareness = yield* makeAwareness({
        configured: true,
        sendLiveActivity: () => Effect.succeed(delivered),
        sendBadge: () =>
          Deferred.succeed(badgeSending, undefined).pipe(
            Effect.andThen(Deferred.await(releaseBadge)),
            Effect.as(delivered),
          ),
        sendNotification: (input) =>
          Ref.update(sent, (all) => [...all, input.body]).pipe(Effect.as(delivered)),
      });
      yield* awareness.registerDevice(registration);
      yield* awareness.setNeedsYouThreads(threads(1));
      yield* TestClock.adjust("3 seconds");
      yield* Deferred.await(badgeSending);
      let open = true;
      const alert = yield* awareness
        .deliverAlert({
          device: "device-1",
          prepare: Effect.sync(() =>
            open
              ? {
                  push: {
                    title: "Accountless notifications",
                    body: "Pick blue or green?",
                    environmentId: runningState.environmentId,
                    threadId: runningState.threadId,
                    deepLink: runningState.deepLink,
                    kind: "input" as const,
                    collapseKey: "ask:1",
                  },
                  silent: false,
                }
              : null,
          ),
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      // The user answers while the badge request holds the lock.
      open = false;
      yield* Deferred.succeed(releaseBadge, undefined);
      expect(yield* Fiber.join(alert)).toBe("cancelled");
      expect(yield* Ref.get(sent)).toEqual([]);
    }),
  );

  it.effect(
    "coalesces count changes into one badge push and retries a device whose last one failed",
    () =>
      Effect.gen(function* () {
        const badges = yield* Ref.make<ReadonlyArray<string>>([]);
        let failNext = false;
        const awareness = yield* makeAwareness({
          configured: true,
          sendLiveActivity: () => Effect.succeed(delivered),
          sendNotification: () => Effect.succeed(delivered),
          sendBadge: (input) =>
            Effect.suspend(() => {
              const ok = !failNext;
              failNext = false;
              return Ref.update(badges, (all) => [
                ...all,
                `${input.target.token}:${input.badge}${ok ? "" : " failed"}`,
              ]).pipe(Effect.as(ok ? delivered : { ...delivered, ok: false, status: 500 }));
            }),
        });
        yield* awareness.registerDevice(registration);
        yield* awareness.setNeedsYouThreads(threads(1));
        yield* TestClock.adjust("2 seconds");
        yield* awareness.setNeedsYouThreads(threads(2));
        yield* awareness.setNeedsYouThreads(threads(3));
        expect(yield* Ref.get(badges)).toEqual([]);
        yield* TestClock.adjust("1 second");
        expect(yield* Ref.get(badges)).toEqual(["device-token:3"]);

        // The same count again sends nothing.
        yield* awareness.setNeedsYouThreads(threads(3));
        yield* TestClock.adjust("3 seconds");
        expect(yield* Ref.get(badges)).toEqual(["device-token:3"]);

        failNext = true;
        yield* awareness.setNeedsYouThreads(threads(4));
        yield* TestClock.adjust("3 seconds");
        // The next reconcile, with no change in the count, tries that device again.
        yield* awareness.setNeedsYouThreads(threads(4));
        yield* TestClock.adjust("3 seconds");
        expect((yield* Ref.get(badges)).slice(1)).toEqual([
          "device-token:4 failed",
          "device-token:4",
        ]);

        // A new token has no count yet.
        yield* awareness.registerDevice({ ...registration, pushToken: "new-token" });
        yield* TestClock.adjust("3 seconds");
        expect((yield* Ref.get(badges)).at(-1)).toBe("new-token:4");
      }),
  );

  it.effect("a server set to none sends no count", () =>
    Effect.gen(function* () {
      const { apns, badges, alerts } = yield* recordingApns;
      const awareness = yield* makeAwareness(apns, "none");
      expect(yield* awareness.registerDevice(registration)).toEqual({
        accepted: true,
        deliveryConfigured: true,
      });
      yield* awareness.setNeedsYouThreads(threads(2));
      yield* TestClock.adjust("3 seconds");
      yield* awareness.deliverAlert(alertTo("device-1"));
      expect(yield* Ref.get(badges)).toEqual([]);
      expect(yield* Ref.get(alerts)).toEqual(["device-token:undefined"]);
    }),
  );

  it.effect("an unconfigured server sets its own count", () =>
    Effect.gen(function* () {
      const { apns, badges, alerts } = yield* recordingApns;
      const awareness = yield* makeAwareness(apns);
      yield* awareness.registerDevice(registration);
      yield* awareness.setNeedsYouThreads(threads(2));
      // Only a server set to sum counts what linked environments count.
      yield* awareness.setLinkedNeedsYouThreads(ids(5, 10));
      yield* TestClock.adjust("3 seconds");
      yield* awareness.deliverAlert(alertTo("device-1"));
      expect(yield* Ref.get(badges)).toEqual(["device-token:2"]);
      expect(yield* Ref.get(alerts)).toEqual(["device-token:2"]);
    }),
  );

  it.effect("a server set to sum counts every environment's threads, each once", () =>
    Effect.gen(function* () {
      const { apns, badges, alerts } = yield* recordingApns;
      const awareness = yield* makeAwareness(apns, "sum");
      yield* awareness.registerDevice(registration);
      yield* awareness.setNeedsYouThreads(threads(1));
      // thread-0 moved here from a linked environment that still lists it while it sleeps.
      yield* awareness.setLinkedNeedsYouThreads(ids(3));
      yield* TestClock.adjust("3 seconds");
      expect(yield* Ref.get(badges)).toEqual(["device-token:3"]);
      expect((yield* awareness.getSnapshot).aggregate?.attentionCount).toBe(3);
      // Linked environments read this server's own threads.
      expect(yield* awareness.ownNeedsYouThreads).toEqual(["thread-0"]);
      yield* awareness.setLinkedNeedsYouThreads(ids(1, 1));
      yield* TestClock.adjust("3 seconds");
      yield* awareness.deliverAlert(alertTo("device-1"));
      expect(yield* Ref.get(badges)).toEqual(["device-token:3", "device-token:2"]);
      expect(yield* Ref.get(alerts)).toEqual(["device-token:2"]);
    }),
  );

  it.effect("nothing arrives in quiet hours, then each server sums up its own threads", () =>
    Effect.gen(function* () {
      const at = (time: string) => Date.parse(`2026-12-28T${time}+01:00`);
      yield* TestClock.setTime(at("07:00:00"));
      type Sent = Parameters<ApnsProvider.ApnsProvider["Service"]["sendNotification"]>[0];
      const sent: Array<Sent> = [];
      const { apns } = yield* recordingApns;
      const recording: ApnsProvider.ApnsProvider["Service"] = {
        ...apns,
        sendNotification: (input) =>
          Effect.sync(() => void sent.push(input)).pipe(Effect.as(delivered)),
      };
      const summing = yield* makeAwareness(recording, "sum");
      const linked = yield* makeAwareness(recording, "none");
      const quietHours = { enabled: true, timeZone: "Europe/Berlin" };
      const phone = { ...registration, preferences: { ...registration.preferences, quietHours } };
      yield* summing.registerDevice(phone);
      yield* linked.registerDevice(phone);
      yield* linked.registerDevice({
        ...phone,
        deviceId: "device-2",
        pushToken: "only-token",
        onlyServer: true,
      });
      const need = { since: at("07:30:00"), text: "Ship it?" };
      yield* summing.setNeedsYouThreads([
        { id: ThreadId.make("own"), title: "Release", needs: [need] },
      ]);
      // Quotes double in JSON and an emoji takes four bytes: the most a push can grow to.
      const wide = {
        title: '"\\\u{1F600}'.repeat(40),
        needs: Array.from({ length: 7 }, () => ({ ...need, text: '"\u{1F600}\u0007'.repeat(100) })),
      };
      yield* linked.setNeedsYouThreads(threads(2).map((thread) => ({ ...thread, ...wide })));
      yield* summing.setLinkedNeedsYouThreads(ids(2));
      const send = (time: string, startedAt = time) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(at(time));
          const { push } = yield* alertTo("device-1").prepare;
          const about = { id: "ask:a", source: "ask", at: at(startedAt) } as const;
          const subject = { ...about, publishedAt: at(time) };
          return yield* summing.deliverAlert({
            device: "device-1",
            prepare: Effect.succeed({
              push: { ...push, environmentId: "srv-1", subject },
              silent: false,
            }),
          });
        });
      const sumUp = Effect.gen(function* () {
        for (const [server, name] of [
          [summing, "srv-1"],
          [linked, "tower"],
        ] as const) {
          const machine = Effect.succeed(name);
          yield* server.deliverSummaries({ environmentId: EnvironmentId.make(name), machine });
        }
      });
      expect(yield* send("07:59:00")).toBe("gone");
      yield* sumUp;
      expect(sent).toEqual([]);
      // Raised in the night and read right after it: the summary's, not its own alert's.
      expect(yield* send("08:00:30", "07:59:30")).toBe("gone");
      yield* sumUp;
      yield* sumUp;
      expect(sent.map(({ title, badge, target }) => [target.token, title, badge])).toEqual([
        // Its own threads alone, with the count of every server's.
        ["device-token", "srv-1: 1 thread needs you", 3],
        ["device-token", "tower: 2 threads need you", undefined],
        ["only-token", "2 threads need you", undefined],
      ]);
      expect(sent[0]!.body).toBe("Release: Ship it?");
      expect(sent[1]!.body.split("\n").at(-1)).toBe("and 9 more");
      expect(sent[0]!.collapseId).not.toBe(sent[1]!.collapseId);
      const payload = JSON.stringify(ApnsProvider.makeNotificationPayload(sent[1]!));
      expect(new TextEncoder().encode(payload).length).toBeLessThan(4_096);
      // Read only once the summary was out, so nothing told it.
      expect(yield* send("08:01:00", "07:59:59")).toBe("accepted");
      // A phone that is offline gets it only until its next quiet hours begin.
      expect(sent.at(-1)!.expiration).toBe(at("22:00:00") / 1_000);
    }),
  );

  it.effect("sends the same count again once another server stopped setting it", () =>
    Effect.gen(function* () {
      const { apns, badges } = yield* recordingApns;
      const awareness = yield* makeAwareness(apns, "sum");
      yield* awareness.registerDevice(registration);
      yield* awareness.setNeedsYouThreads(threads(2));
      yield* TestClock.adjust("3 seconds");
      yield* awareness.resendCount;
      yield* TestClock.adjust("3 seconds");
      expect(yield* Ref.get(badges)).toEqual(["device-token:2", "device-token:2"]);
    }),
  );

  it.effect("sends the count again when a Live Activity update was under way", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-08-10T12:00:30.000Z"));
      const { apns, badges } = yield* recordingApns;
      const sending = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let hold = false;
      const awareness = yield* makeAwareness(
        {
          ...apns,
          sendLiveActivity: () =>
            hold
              ? Deferred.succeed(sending, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(delivered),
                )
              : Effect.succeed(delivered),
        },
        "sum",
      );
      yield* awareness.registerDevice(registration);
      yield* awareness.publish({ threadId: runningState.threadId, state: runningState });
      yield* awareness.setNeedsYouThreads(threads(2));
      yield* TestClock.adjust("3 seconds");
      yield* awareness.registerLiveActivity({
        deviceId: registration.deviceId,
        activityPushToken: "activity-token",
      });
      hold = true;
      const updating = yield* awareness
        .publish({
          threadId: runningState.threadId,
          state: { ...runningState, phase: "waiting_for_input", headline: "Input" },
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(sending);
      // A linked server stops setting the count while the card's update is under way.
      const resending = yield* awareness.resendCount.pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(updating);
      yield* Fiber.join(resending);
      yield* TestClock.adjust("3 seconds");
      expect(yield* Ref.get(badges)).toEqual(["device-token:2", "device-token:2"]);
    }),
  );

  it.effect(
    "a server set to none drops the Live Activity token it took before, and takes none without saying it delivers",
    () =>
      Effect.gen(function* () {
        const updates = yield* Ref.make(0);
        const apns: ApnsProvider.ApnsProvider["Service"] = {
          configured: true,
          sendLiveActivity: () =>
            Ref.update(updates, (count) => count + 1).pipe(Effect.as(delivered)),
          sendBadge: () => Effect.succeed(delivered),
          sendNotification: () => Effect.succeed(delivered),
        };
        const secrets = makeMemorySecretStore();
        const stored = secrets
          .get("agent-awareness-devices-v1")
          .pipe(
            Effect.map((bytes) =>
              bytes._tag === "Some" ? new TextDecoder().decode(bytes.value) : "",
            ),
          );
        // Before the server was set to none, it took the card's token.
        const before = yield* makeAwareness(apns, "own", secrets);
        yield* before.registerDevice(registration);
        yield* before.registerLiveActivity({
          deviceId: registration.deviceId,
          activityPushToken: "activity-token",
        });
        expect(yield* stored).toContain("activity-token");
        const sentBefore = yield* Ref.get(updates);

        const awareness = yield* makeAwareness(apns, "none", secrets);
        expect(yield* stored).not.toContain("activity-token");
        expect(
          yield* awareness.registerLiveActivity({
            deviceId: registration.deviceId,
            activityPushToken: "new-activity-token",
          }),
        ).toEqual({ accepted: true, deliveryConfigured: false });
        expect(yield* stored).not.toContain("activity-token");
        yield* awareness.publish({ threadId: runningState.threadId, state: runningState });
        yield* awareness.setNeedsYouThreads(threads(1));
        yield* TestClock.adjust("3 seconds");
        expect(yield* Ref.get(updates)).toBe(sentBefore);
      }),
  );
});

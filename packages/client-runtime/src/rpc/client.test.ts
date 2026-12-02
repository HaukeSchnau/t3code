import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  type OrchestrationV2SubscribeThreadInput,
  type OrchestrationV2ThreadStreamItem,
  type RelayClientInstallProgressEvent,
  type ServerConfig,
  type ServerLifecycleStreamEvent,
  WS_METHODS,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { RpcClientError } from "effect/rpc";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as RpcSession from "../rpc/session.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import {
  refreshVcsBranch,
  runStream,
  subscribe,
  subscribeDynamic,
  subscribeDynamicWithSession,
} from "./client.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const INSTALL_CHECKING: RelayClientInstallProgressEvent = {
  type: "progress",
  stage: "checking",
};
const INSTALL_DOWNLOADING: RelayClientInstallProgressEvent = {
  type: "progress",
  stage: "downloading",
};

const decodeNumber = Schema.decodeUnknownEffect(Schema.Number);

function session(client: WsRpcProtocolClient): RpcSession.RpcSession {
  return {
    client,
    initialConfig: Effect.never,
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

const makeHarness = Effect.fn("TestEnvironmentRpc.makeHarness")(function* () {
  const state = yield* SubscriptionRef.make<SupervisorConnectionState>(AVAILABLE_CONNECTION_STATE);
  const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
    Option.none(),
  );
  const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none());
  const retryCount = yield* Ref.make(0);
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state,
    session: activeSession,
    prepared,
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Ref.update(retryCount, (count) => count + 1),
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  return {
    activeSession,
    retryCount,
    supervisor,
  };
});

describe("environment RPC", () => {
  it.effect("binds finite streaming commands to one active session", () =>
    Effect.gen(function* () {
      const firstEvents = yield* Queue.unbounded<RelayClientInstallProgressEvent>();
      const secondEvents = yield* Queue.unbounded<RelayClientInstallProgressEvent>();
      const firstClient = {
        [WS_METHODS.cloudInstallRelayClient]: () => Stream.fromQueue(firstEvents),
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.cloudInstallRelayClient]: () => Stream.fromQueue(secondEvents),
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(firstClient)));
      const resultFiber = yield* runStream(WS_METHODS.cloudInstallRelayClient, {}).pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* Effect.yieldNow;

      yield* Queue.offer(firstEvents, INSTALL_CHECKING);
      yield* SubscriptionRef.set(activeSession, Option.some(session(secondClient)));
      yield* Queue.offer(secondEvents, INSTALL_DOWNLOADING);
      yield* Queue.offer(firstEvents, INSTALL_DOWNLOADING);

      expect(yield* Fiber.join(resultFiber)).toEqual([INSTALL_CHECKING, INSTALL_DOWNLOADING]);
    }),
  );

  it.effect("switches durable subscriptions when the supervisor replaces the session", () =>
    Effect.gen(function* () {
      const subscriptions: string[] = [];
      const subscriptionChanges = yield* Queue.make<void>();
      const firstClient = {
        [WS_METHODS.subscribeTerminalMetadata]: () => {
          subscriptions.push("first");
          Queue.offerUnsafe(subscriptionChanges, undefined);
          return Stream.never;
        },
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.subscribeTerminalMetadata]: () => {
          subscriptions.push("second");
          Queue.offerUnsafe(subscriptionChanges, undefined);
          return Stream.never;
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, retryCount, supervisor } = yield* makeHarness();
      const awaitSubscriptions = Effect.fn("TestEnvironmentRpc.awaitSubscriptions")(function* (
        count: number,
      ) {
        for (;;) {
          if (subscriptions.length >= count) {
            return;
          }
          yield* Queue.take(subscriptionChanges);
        }
      });

      const subscriptionFiber = yield* subscribe(WS_METHODS.subscribeTerminalMetadata, {}).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* SubscriptionRef.set(activeSession, Option.some(session(firstClient)));
      yield* awaitSubscriptions(1);
      yield* SubscriptionRef.set(activeSession, Option.some(session(secondClient)));
      yield* awaitSubscriptions(2);
      yield* Fiber.interrupt(subscriptionFiber);

      expect(subscriptions).toEqual(["first", "second"]);
      expect(yield* Ref.get(retryCount)).toBe(0);
    }),
  );

  it.effect("keeps the producer session on an old value buffered across a session switch", () =>
    Effect.gen(function* () {
      const firstSubscribed = yield* Deferred.make<void>();
      const secondSubscribed = yield* Deferred.make<void>();
      const firstValueBlocked = yield* Deferred.make<void>();
      const releaseFirstValue = yield* Deferred.make<void>();
      const firstValue = { source: "first", index: 1 } as unknown as ServerLifecycleStreamEvent;
      const bufferedFirstValue = {
        source: "first",
        index: 2,
      } as unknown as ServerLifecycleStreamEvent;
      const secondValue = { source: "second", index: 1 } as unknown as ServerLifecycleStreamEvent;
      const firstClient = {
        [WS_METHODS.subscribeServerLifecycle]: () =>
          Stream.fromEffect(Deferred.succeed(firstSubscribed, undefined)).pipe(
            Stream.drain,
            Stream.concat(Stream.fromIterable([firstValue, bufferedFirstValue])),
            Stream.concat(Stream.never),
          ),
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.subscribeServerLifecycle]: () =>
          Stream.fromEffect(Deferred.succeed(secondSubscribed, undefined)).pipe(
            Stream.drain,
            Stream.concat(Stream.make(secondValue)),
            Stream.concat(Stream.never),
          ),
      } as unknown as WsRpcProtocolClient;
      const firstSession = session(firstClient);
      const secondSession = session(secondClient);
      const { activeSession, supervisor } = yield* makeHarness();

      const resultFiber = yield* subscribeDynamicWithSession(
        WS_METHODS.subscribeServerLifecycle,
        () => Effect.succeed({}),
      ).pipe(
        Stream.mapEffect(([producerSession, value]) =>
          value === firstValue
            ? Deferred.succeed(firstValueBlocked, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFirstValue)),
                Effect.as([producerSession, value] as const),
              )
            : Effect.succeed([producerSession, value] as const),
        ),
        Stream.take(3),
        Stream.runCollect,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );

      yield* SubscriptionRef.set(activeSession, Option.some(firstSession));
      yield* Deferred.await(firstSubscribed);
      yield* Deferred.await(firstValueBlocked);
      yield* SubscriptionRef.set(activeSession, Option.some(secondSession));
      yield* Deferred.await(secondSubscribed);
      yield* Deferred.succeed(releaseFirstValue, undefined);

      const result = yield* Fiber.join(resultFiber);
      expect(result).toEqual([
        [firstSession, firstValue],
        [firstSession, bufferedFirstValue],
        [secondSession, secondValue],
      ]);
    }),
  );

  it.effect("keeps durable subscriptions alive across a transport failure and new session", () =>
    Effect.gen(function* () {
      const subscriptions: string[] = [];
      const subscriptionChanges = yield* Queue.make<void>();
      const firstClient = {
        [WS_METHODS.subscribeTerminalMetadata]: () => {
          subscriptions.push("first");
          Queue.offerUnsafe(subscriptionChanges, undefined);
          return Stream.fail(
            new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "socket closed",
                cause: new Error("socket closed"),
              }),
            }),
          );
        },
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.subscribeTerminalMetadata]: () => {
          subscriptions.push("second");
          Queue.offerUnsafe(subscriptionChanges, undefined);
          return Stream.never;
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, retryCount, supervisor } = yield* makeHarness();

      const subscriptionFiber = yield* subscribe(WS_METHODS.subscribeTerminalMetadata, {}).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* SubscriptionRef.set(activeSession, Option.some(session(firstClient)));
      while (subscriptions.length < 1) {
        yield* Queue.take(subscriptionChanges);
      }
      yield* SubscriptionRef.set(activeSession, Option.none());
      yield* SubscriptionRef.set(activeSession, Option.some(session(secondClient)));

      while (subscriptions.length < 2) {
        yield* Queue.take(subscriptionChanges);
      }
      // The pending same-session retry must not resubscribe the replaced session.
      yield* TestClock.adjust("1 minute");
      yield* Fiber.interrupt(subscriptionFiber);

      expect(subscriptions).toEqual(["first", "second"]);
      expect(yield* Ref.get(retryCount)).toBe(0);
    }),
  );

  it.effect("keeps durable subscriptions alive when a failed opening route closes its client", () =>
    Effect.gen(function* () {
      const subscriptions: string[] = [];
      const subscriptionChanges = yield* Queue.make<void>();
      // Stands in for the opening route's RpcClient, whose scope fails open stream queues with
      // an interrupt when the route attempt fails.
      const openingStream = yield* Queue.unbounded<never, Cause.NoSuchElementError>();
      const openingClient = {
        [WS_METHODS.subscribeTerminalMetadata]: () => {
          subscriptions.push("opening");
          Queue.offerUnsafe(subscriptionChanges, undefined);
          return Stream.fromQueue(openingStream);
        },
      } as unknown as WsRpcProtocolClient;
      const fallbackClient = {
        [WS_METHODS.subscribeTerminalMetadata]: () => {
          subscriptions.push("fallback");
          Queue.offerUnsafe(subscriptionChanges, undefined);
          return Stream.never;
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();
      const openingSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
        Option.none(),
      );

      const subscriptionFiber = yield* subscribe(
        WS_METHODS.subscribeTerminalMetadata,
        {},
        { includeOpeningSession: true },
      ).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, {
          ...supervisor,
          openingSession,
        }),
        Effect.forkChild,
      );
      yield* SubscriptionRef.set(openingSession, Option.some(session(openingClient)));
      while (subscriptions.length < 1) {
        yield* Queue.take(subscriptionChanges);
      }
      // The route scope closes before the supervisor clears the opening session.
      yield* Queue.failCause(openingStream, Cause.interrupt(1));
      yield* Effect.yieldNow;
      yield* SubscriptionRef.set(openingSession, Option.none());
      yield* SubscriptionRef.set(activeSession, Option.some(session(fallbackClient)));
      yield* Effect.yieldNow;

      expect(
        subscriptionFiber.pollUnsafe(),
        "durable subscription ended when the failed opening route's client closed",
      ).toBeUndefined();
      expect(subscriptions).toEqual(["opening", "fallback"]);
      yield* Fiber.interrupt(subscriptionFiber);
    }),
  );

  // The session stays healthy (`closed` never resolves), as when one stream chunk fails to decode,
  // so the supervisor will not replace it and only resubscribing restores delivery.
  const resumesOnTheSameSession = Effect.fn("TestEnvironmentRpc.resumesOnTheSameSession")(
    function* (streamFailure: Stream.Stream<never, unknown>) {
      const resumedValue = { source: "resumed" } as unknown as ServerLifecycleStreamEvent;
      const firstSubscribed = yield* Deferred.make<void>();
      let subscriptions = 0;
      const client = {
        [WS_METHODS.subscribeServerLifecycle]: () => {
          subscriptions += 1;
          return subscriptions === 1
            ? Stream.fromEffect(Deferred.succeed(firstSubscribed, undefined)).pipe(
                Stream.drain,
                Stream.concat(streamFailure),
              )
            : Stream.make(resumedValue).pipe(Stream.concat(Stream.never));
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, retryCount, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const resultFiber = yield* subscribe(WS_METHODS.subscribeServerLifecycle, {}).pipe(
        Stream.runHead,
        Effect.timeoutOption("2 seconds"),
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* Deferred.await(firstSubscribed);
      yield* TestClock.adjust("2 seconds");

      expect(
        yield* Fiber.join(resultFiber),
        "durable subscription stopped delivering after its stream ended on a healthy session",
      ).toEqual(Option.some(Option.some(resumedValue)));
      expect(subscriptions).toBe(2);
      expect(yield* Ref.get(retryCount)).toBe(0);
    },
  );

  it.effect("resubscribes on the same session after a transport failure", () =>
    resumesOnTheSameSession(
      Stream.fail(
        new RpcClientError.RpcClientError({
          reason: new RpcClientError.RpcClientDefect({
            message: "stream failed",
            cause: new Error("stream failed"),
          }),
        }),
      ),
    ),
  );

  it.effect("resubscribes on the same session after a stream chunk fails to decode", () =>
    // Mirrors RpcClient, which decodes each chunk with `Effect.orDie`.
    resumesOnTheSameSession(
      Stream.fromEffect(decodeNumber("not a number").pipe(Effect.orDie)).pipe(Stream.drain),
    ),
  );

  it.effect(
    "backs off a same-session stream that keeps failing to decode after its first value",
    () =>
      Effect.gen(function* () {
        // Like the shell stream: a valid value (metadata) arrives, then a chunk fails to decode.
        const value = { source: "metadata" } as unknown as ServerLifecycleStreamEvent;
        const decodeDefect = decodeNumber("not a number").pipe(Effect.orDie);
        const subscriptions = yield* Queue.unbounded<{
          readonly session: "first" | "second";
          readonly at: number;
        }>();
        let secondSubscriptions = 0;
        const failingClient = (name: "first" | "second") =>
          ({
            [WS_METHODS.subscribeServerLifecycle]: () =>
              Stream.unwrap(
                Effect.gen(function* () {
                  yield* Queue.offer(subscriptions, {
                    session: name,
                    at: yield* Clock.currentTimeMillis,
                  });
                  if (name === "second" && ++secondSubscriptions > 2) return Stream.never;
                  return Stream.make(value).pipe(
                    Stream.concat(Stream.fromEffect(decodeDefect).pipe(Stream.drain)),
                  );
                }),
              ),
          }) as unknown as WsRpcProtocolClient;
        const { activeSession, retryCount, supervisor } = yield* makeHarness();

        yield* SubscriptionRef.set(activeSession, Option.some(session(failingClient("first"))));
        const subscriptionFiber = yield* subscribe(
          WS_METHODS.subscribeServerLifecycle,
          {},
          {
            onExpectedFailure: () => Effect.void,
            retryExpectedFailureAfter: "250 millis",
          },
        ).pipe(
          Stream.runDrain,
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );

        const expectedFirstSessionDelays = [250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
        const firstSessionDelays: number[] = [];
        let previous = yield* Queue.take(subscriptions);
        for (const delay of expectedFirstSessionDelays) {
          yield* TestClock.adjust(delay);
          const next = yield* Queue.take(subscriptions);
          firstSessionDelays.push(next.at - previous.at);
          previous = next;
        }

        // A replacement session starts a fresh backoff.
        yield* SubscriptionRef.set(activeSession, Option.some(session(failingClient("second"))));
        const replaced = yield* Queue.take(subscriptions);
        yield* TestClock.adjust(250);
        const retried = yield* Queue.take(subscriptions);
        yield* Fiber.interrupt(subscriptionFiber);

        expect(
          firstSessionDelays,
          "same-session decode retries reset to the base delay after every first value",
        ).toEqual(expectedFirstSessionDelays);
        expect([replaced.session, retried.session]).toEqual(["second", "second"]);
        expect(retried.at - replaced.at).toBe(250);
        expect(yield* Ref.get(retryCount)).toBe(0);
      }),
  );

  it.effect("surfaces domain subscription failures without reconnecting", () =>
    Effect.gen(function* () {
      const domainError = new Error("terminal subscription rejected");
      const client = {
        [WS_METHODS.subscribeTerminalMetadata]: () => Stream.fail(domainError),
      } as unknown as WsRpcProtocolClient;
      const { activeSession, retryCount, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const error = yield* subscribe(WS_METHODS.subscribeTerminalMetadata, {}).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.flip,
      );

      expect(error).toBe(domainError);
      expect(yield* Ref.get(retryCount)).toBe(0);
    }),
  );

  it.effect("keeps handled domain failures dormant until a replacement session arrives", () =>
    Effect.gen(function* () {
      const domainError = new Error("terminal subscription rejected");
      const subscriptions: string[] = [];
      const subscriptionChanges = yield* Queue.make<void>();
      const observedFailures: Error[] = [];
      const failureObserved = yield* Deferred.make<void>();
      const firstClient = {
        [WS_METHODS.subscribeTerminalMetadata]: () => {
          subscriptions.push("first");
          Queue.offerUnsafe(subscriptionChanges, undefined);
          return Stream.fail(domainError);
        },
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.subscribeTerminalMetadata]: () => {
          subscriptions.push("second");
          Queue.offerUnsafe(subscriptionChanges, undefined);
          return Stream.never;
        },
      } as unknown as WsRpcProtocolClient;
      const { activeSession, retryCount, supervisor } = yield* makeHarness();

      yield* SubscriptionRef.set(activeSession, Option.some(session(firstClient)));
      const subscriptionFiber = yield* subscribe(
        WS_METHODS.subscribeTerminalMetadata,
        {},
        {
          onExpectedFailure: (cause) =>
            Effect.sync(() => {
              observedFailures.push(Cause.squash(cause) as Error);
              Deferred.doneUnsafe(failureObserved, Effect.void);
            }),
        },
      ).pipe(
        Stream.runDrain,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* Deferred.await(failureObserved);

      expect(subscriptions).toEqual(["first"]);
      expect(observedFailures).toEqual([domainError]);

      yield* SubscriptionRef.set(activeSession, Option.some(session(secondClient)));
      while (subscriptions.length < 2) {
        yield* Queue.take(subscriptionChanges);
      }
      yield* Fiber.interrupt(subscriptionFiber);

      expect(subscriptions).toEqual(["first", "second"]);
      expect(yield* Ref.get(retryCount)).toBe(0);
    }),
  );

  it.effect.each(["input", "stream"] as const)(
    "reports %s subscription defects and resubscribes on the next session",
    (where) =>
      Effect.gen(function* () {
        const defect = new Error("subscription invariant failed");
        let expectedFailureCount = 0;
        let inputs = 0;
        let streams = 0;
        const observedDefects: unknown[] = [];
        const defectObserved = yield* Deferred.make<void>();
        const resubscribed = yield* Deferred.make<void>();
        const firstClient = {
          [WS_METHODS.subscribeTerminalMetadata]: () => {
            streams += 1;
            return where === "stream" ? Stream.die(defect) : Stream.never;
          },
        } as unknown as WsRpcProtocolClient;
        const secondClient = {
          [WS_METHODS.subscribeTerminalMetadata]: () => {
            Deferred.doneUnsafe(resubscribed, Effect.void);
            return Stream.never;
          },
        } as unknown as WsRpcProtocolClient;
        const { activeSession, supervisor } = yield* makeHarness();

        yield* SubscriptionRef.set(activeSession, Option.some(session(firstClient)));
        const subscriptionFiber = yield* subscribeDynamicWithSession(
          WS_METHODS.subscribeTerminalMetadata,
          () =>
            Effect.suspend(() => {
              inputs += 1;
              return where === "input" && inputs === 1 ? Effect.die(defect) : Effect.succeed({});
            }),
          {
            onDefect: (cause) =>
              Effect.sync(() => {
                observedDefects.push(Cause.squash(cause));
                Deferred.doneUnsafe(defectObserved, Effect.void);
              }),
            onExpectedFailure: () =>
              Effect.sync(() => {
                expectedFailureCount += 1;
              }),
            retryExpectedFailureAfter: "250 millis",
          },
        ).pipe(
          Stream.runDrain,
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );
        yield* Deferred.await(defectObserved);

        expect(inputs).toBe(1);
        expect(streams).toBe(where === "input" ? 0 : 1);
        expect(expectedFailureCount).toBe(0);
        expect(observedDefects).toEqual([defect]);

        // Let the defect settle before the next session arrives, as it does on a real device.
        yield* TestClock.adjust("1 second");
        expect(subscriptionFiber.pollUnsafe()).toBeUndefined();
        yield* SubscriptionRef.set(activeSession, Option.some(session(secondClient)));
        yield* Deferred.await(resubscribed);
        yield* Fiber.interrupt(subscriptionFiber);

        expect(inputs).toBe(2);
      }),
  );
});

type TestThreadStreamItem = OrchestrationV2ThreadStreamItem | Error;
type ThreadSubscriptionOptions = NonNullable<
  Parameters<typeof subscribeDynamic<typeof ORCHESTRATION_V2_WS_METHODS.subscribeThread>>[2]
>;

const synchronized: OrchestrationV2ThreadStreamItem = { kind: "synchronized" };

const threadCatchUpAdmission = {
  group: "test-thread-detail-catch-up",
  maxConcurrent: 3,
  appliesTo: (input: OrchestrationV2SubscribeThreadInput) => input.requestCompletionMarker === true,
  releaseWhen: (item: OrchestrationV2ThreadStreamItem) => item.kind === "synchronized",
};

function catchUpInput(threadId: ThreadId): OrchestrationV2SubscribeThreadInput {
  return { threadId, requestCompletionMarker: true };
}

function testThreadStream(queue: Queue.Queue<TestThreadStreamItem>) {
  return Stream.fromQueue(queue).pipe(
    Stream.mapEffect((item) => (item instanceof Error ? Effect.fail(item) : Effect.succeed(item))),
  );
}

const makeThreadQueues = (ids: ReadonlyArray<ThreadId>) =>
  Effect.forEach(ids, (id) =>
    Queue.unbounded<TestThreadStreamItem>().pipe(Effect.map((queue) => [id, queue] as const)),
  ).pipe(Effect.map((entries) => new Map(entries)));

function threadQueue(
  queues: ReadonlyMap<ThreadId, Queue.Queue<TestThreadStreamItem>>,
  threadId: ThreadId | undefined,
): Queue.Queue<TestThreadStreamItem> {
  const queue = threadId === undefined ? undefined : queues.get(threadId);
  if (queue === undefined) throw new Error(`Missing test queue for ${threadId ?? "unknown"}.`);
  return queue;
}

/** Records each subscription start, then streams that thread's queue. */
function startRecordingClient(
  starts: Queue.Queue<ThreadId>,
  queues: ReadonlyMap<ThreadId, Queue.Queue<TestThreadStreamItem>>,
): WsRpcProtocolClient {
  return {
    [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input: OrchestrationV2SubscribeThreadInput) =>
      Stream.fromEffect(Queue.offer(starts, input.threadId)).pipe(
        Stream.drain,
        Stream.concat(testThreadStream(threadQueue(queues, input.threadId))),
      ),
  } as unknown as WsRpcProtocolClient;
}

function subscribeThread(
  supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"],
  makeInput: () => Effect.Effect<OrchestrationV2SubscribeThreadInput>,
  options: ThreadSubscriptionOptions = { admission: threadCatchUpAdmission },
) {
  return subscribeDynamic(ORCHESTRATION_V2_WS_METHODS.subscribeThread, makeInput, options).pipe(
    Stream.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
  );
}

const offerAll = (
  queues: ReadonlyMap<ThreadId, Queue.Queue<TestThreadStreamItem>>,
  ids: ReadonlyArray<ThreadId>,
) =>
  Effect.forEach(ids, (id) => Queue.offer(threadQueue(queues, id), synchronized), {
    discard: true,
  });

const takeN = <A>(queue: Queue.Queue<A>, count: number) =>
  Effect.all(Array.from({ length: count }, () => Queue.take(queue)));

describe("thread catch-up admission", () => {
  it.effect("admits catch-ups in waves and keeps synchronized subscriptions live", () =>
    Effect.gen(function* () {
      const ids = Array.from({ length: 8 }, (_, index) => ThreadId.make(`thread-${index}`));
      const queues = yield* makeThreadQueues(ids);
      const starts = yield* Queue.unbounded<ThreadId>();
      const active = yield* Ref.make(0);
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (
          input: OrchestrationV2SubscribeThreadInput,
        ) =>
          Stream.unwrap(
            Effect.gen(function* () {
              yield* Ref.update(active, (count) => count + 1);
              yield* Queue.offer(starts, input.threadId);
              return testThreadStream(threadQueue(queues, input.threadId)).pipe(
                Stream.ensuring(Ref.update(active, (count) => count - 1)),
              );
            }),
          ),
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();
      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));

      const fibers = yield* Effect.forEach(ids, (threadId) =>
        subscribeThread(supervisor, () => Effect.succeed(catchUpInput(threadId))).pipe(
          Stream.runDrain,
          Effect.forkChild,
        ),
      );

      const waves: Array<ReadonlyArray<ThreadId>> = [];
      for (const size of [3, 3, 2]) {
        const wave = yield* takeN(starts, size);
        expect(Option.isNone(yield* Queue.poll(starts))).toBe(true);
        yield* offerAll(queues, wave);
        waves.push(wave);
      }
      expect(new Set(waves.flat())).toEqual(new Set(ids));
      expect(yield* Ref.get(active)).toBe(8);
      yield* Effect.forEach(fibers, Fiber.interrupt, { discard: true });
    }),
  );

  it.effect("does not gate subscriptions that request no completion marker", () =>
    Effect.gen(function* () {
      const ids = Array.from({ length: 4 }, (_, index) => ThreadId.make(`plain-${index}`));
      const queues = yield* makeThreadQueues(ids);
      const starts = yield* Queue.unbounded<ThreadId>();
      const { activeSession, supervisor } = yield* makeHarness();
      yield* SubscriptionRef.set(
        activeSession,
        Option.some(session(startRecordingClient(starts, queues))),
      );

      const fibers = yield* Effect.forEach(ids, (threadId) =>
        subscribeThread(supervisor, () => Effect.succeed({ threadId })).pipe(
          Stream.runDrain,
          Effect.forkChild,
        ),
      );

      expect(new Set(yield* takeN(starts, 4))).toEqual(new Set(ids));
      yield* Effect.forEach(fibers, Fiber.interrupt, { discard: true });
    }),
  );

  it.effect("releases catch-up permits after failure and interruption", () =>
    Effect.gen(function* () {
      const ids = Array.from({ length: 5 }, (_, index) => ThreadId.make(`release-${index}`));
      const queues = yield* makeThreadQueues(ids);
      const starts = yield* Queue.unbounded<ThreadId>();
      const { activeSession, supervisor } = yield* makeHarness();
      yield* SubscriptionRef.set(
        activeSession,
        Option.some(session(startRecordingClient(starts, queues))),
      );
      const fibers = yield* Effect.forEach(ids, (threadId) =>
        subscribeThread(supervisor, () => Effect.succeed(catchUpInput(threadId))).pipe(
          Stream.runDrain,
          Effect.exit,
          Effect.forkChild,
        ),
      );

      const firstWave = yield* takeN(starts, 3);
      expect(firstWave).toEqual(ids.slice(0, 3));
      yield* Queue.offer(threadQueue(queues, firstWave[0]), new Error("catch-up failed"));
      expect(yield* Queue.take(starts)).toBe(ids[3]);
      const interruptedFiber = fibers[1];
      if (interruptedFiber === undefined) return yield* Effect.die("Missing subscription fiber.");
      yield* Fiber.interrupt(interruptedFiber);
      expect(yield* Queue.take(starts)).toBe(ids[4]);
      yield* Effect.forEach(fibers, Fiber.interrupt, { discard: true });
    }),
  );

  it.effect("uses a fresh admission gate for a replacement session", () =>
    Effect.gen(function* () {
      const ids = Array.from({ length: 4 }, (_, index) => ThreadId.make(`session-${index}`));
      const firstStarts = yield* Queue.unbounded<ThreadId>();
      const secondStarts = yield* Queue.unbounded<ThreadId>();
      const makeClient = (starts: Queue.Queue<ThreadId>) =>
        ({
          [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (
            input: OrchestrationV2SubscribeThreadInput,
          ) =>
            Stream.fromEffect(Queue.offer(starts, input.threadId)).pipe(
              Stream.drain,
              Stream.concat(Stream.never),
            ),
        }) as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();
      yield* SubscriptionRef.set(activeSession, Option.some(session(makeClient(firstStarts))));
      const fibers = yield* Effect.forEach(ids, (threadId) =>
        subscribeThread(supervisor, () => Effect.succeed(catchUpInput(threadId))).pipe(
          Stream.runDrain,
          Effect.forkChild,
        ),
      );

      yield* takeN(firstStarts, 3);
      expect(Option.isNone(yield* Queue.poll(firstStarts))).toBe(true);
      yield* SubscriptionRef.set(activeSession, Option.some(session(makeClient(secondStarts))));
      expect(new Set(yield* takeN(secondStarts, 3)).size).toBe(3);
      expect(Option.isNone(yield* Queue.poll(secondStarts))).toBe(true);
      yield* Effect.forEach(fibers, Fiber.interrupt, { discard: true });
    }),
  );

  it.effect("rejects invalid and conflicting admission limits", () =>
    Effect.gen(function* () {
      const starts = yield* Queue.unbounded<ThreadId>();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (
          input: OrchestrationV2SubscribeThreadInput,
        ) =>
          Stream.fromEffect(Queue.offer(starts, input.threadId)).pipe(
            Stream.drain,
            Stream.concat(Stream.never),
          ),
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();
      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const failureMessage = (maxConcurrent: number, threadId: string) =>
        subscribeThread(supervisor, () => Effect.succeed(catchUpInput(ThreadId.make(threadId))), {
          admission: { ...threadCatchUpAdmission, maxConcurrent },
        }).pipe(
          Stream.runDrain,
          Effect.exit,
          Effect.map((exit) => (Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "succeeded")),
        );

      for (const maxConcurrent of [0, -1, 1.5, Number.POSITIVE_INFINITY]) {
        expect(yield* failureMessage(maxConcurrent, "invalid-limit")).toContain(
          "Subscription admission maxConcurrent must be a positive safe integer",
        );
      }
      expect(Option.isNone(yield* Queue.poll(starts))).toBe(true);

      const firstFiber = yield* subscribeThread(
        supervisor,
        () => Effect.succeed(catchUpInput(ThreadId.make("limit-one"))),
        { admission: { ...threadCatchUpAdmission, maxConcurrent: 1 } },
      ).pipe(Stream.runDrain, Effect.forkChild);
      yield* Queue.take(starts);
      expect(yield* failureMessage(2, "limit-two")).toContain(
        'group "test-thread-detail-catch-up" already uses maxConcurrent 1; received conflicting 2',
      );
      yield* Fiber.interrupt(firstFiber);
    }),
  );

  it.effect("releases admission before an expected-failure retry becomes live", () =>
    Effect.gen(function* () {
      const attemptCount = yield* Ref.make(0);
      const active = yield* Ref.make(0);
      const attempts = yield* Queue.unbounded<{
        readonly attempt: number;
        readonly events: Queue.Queue<TestThreadStreamItem>;
      }>();
      const failures = yield* Queue.unbounded<void>();
      const observed = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: () =>
          Stream.unwrap(
            Effect.gen(function* () {
              const attempt = yield* Ref.updateAndGet(attemptCount, (count) => count + 1);
              const events = yield* Queue.unbounded<TestThreadStreamItem>();
              yield* Ref.update(active, (count) => count + 1);
              yield* Queue.offer(attempts, { attempt, events });
              const stream =
                attempt === 1 ? Stream.fail(new Error("retry catch-up")) : testThreadStream(events);
              return stream.pipe(Stream.ensuring(Ref.update(active, (count) => count - 1)));
            }),
          ),
      } as unknown as WsRpcProtocolClient;
      const { activeSession, supervisor } = yield* makeHarness();
      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      const fiber = yield* subscribeThread(
        supervisor,
        () => Effect.succeed(catchUpInput(ThreadId.make("retry-live"))),
        {
          admission: { ...threadCatchUpAdmission, maxConcurrent: 1 },
          onExpectedFailure: () => Queue.offer(failures, undefined),
          retryExpectedFailureAfter: "100 millis",
        },
      ).pipe(
        Stream.runForEach((item) => Queue.offer(observed, item)),
        Effect.forkChild,
      );

      expect((yield* Queue.take(attempts)).attempt).toBe(1);
      yield* Queue.take(failures);
      expect(yield* Ref.get(active)).toBe(0);
      yield* TestClock.adjust("100 millis");
      const retry = yield* Queue.take(attempts);
      expect(retry.attempt).toBe(2);
      yield* Queue.offer(retry.events, synchronized);
      expect(yield* Queue.take(observed)).toEqual(synchronized);
      expect(yield* Ref.get(active)).toBe(1);
      yield* Fiber.interrupt(fiber);
    }),
  );

  it.effect("cancels a queued waiter without granting a ghost permit", () =>
    Effect.gen(function* () {
      const ids = Array.from({ length: 5 }, (_, index) => ThreadId.make(`cancel-${index}`));
      const queues = yield* makeThreadQueues(ids);
      const starts = yield* Queue.unbounded<ThreadId>();
      const attempts = yield* Queue.unbounded<ThreadId>();
      const { activeSession, supervisor } = yield* makeHarness();
      yield* SubscriptionRef.set(
        activeSession,
        Option.some(session(startRecordingClient(starts, queues))),
      );
      const fibers = yield* Effect.forEach(ids, (threadId) =>
        subscribeThread(supervisor, () =>
          Queue.offer(attempts, threadId).pipe(Effect.as(catchUpInput(threadId))),
        ).pipe(Stream.runDrain, Effect.forkChild),
      );
      const firstWave = yield* takeN(starts, 3);
      expect(firstWave).toEqual(ids.slice(0, 3));
      expect(yield* takeN(attempts, 5)).toEqual(ids);
      const fourthFiber = fibers[3];
      if (fourthFiber === undefined) return yield* Effect.die("Missing fourth waiter.");
      yield* Fiber.interrupt(fourthFiber);
      expect(Option.isNone(yield* Queue.poll(starts))).toBe(true);
      yield* Queue.offer(threadQueue(queues, firstWave[0]), synchronized);
      expect(yield* Queue.take(starts)).toBe(ids[4]);
      expect(Option.isNone(yield* Queue.poll(starts))).toBe(true);
      yield* Effect.forEach(fibers, Fiber.interrupt, { discard: true });
    }),
  );

  it.effect("releases exactly once when synchronization is duplicated", () =>
    Effect.gen(function* () {
      const ids = Array.from({ length: 3 }, (_, index) => ThreadId.make(`duplicate-${index}`));
      const queues = yield* makeThreadQueues(ids);
      const starts = yield* Queue.unbounded<ThreadId>();
      const consumed = yield* Queue.unbounded<{
        readonly threadId: ThreadId;
        readonly item: OrchestrationV2ThreadStreamItem;
      }>();
      const { activeSession, supervisor } = yield* makeHarness();
      yield* SubscriptionRef.set(
        activeSession,
        Option.some(session(startRecordingClient(starts, queues))),
      );
      const fibers = yield* Effect.forEach(ids, (threadId) =>
        subscribeThread(supervisor, () => Effect.succeed(catchUpInput(threadId)), {
          admission: { ...threadCatchUpAdmission, maxConcurrent: 1 },
        }).pipe(
          Stream.runForEach((item) => Queue.offer(consumed, { threadId, item })),
          Effect.forkChild,
        ),
      );

      expect(yield* Queue.take(starts)).toBe(ids[0]);
      yield* Queue.offer(threadQueue(queues, ids[0]), synchronized);
      yield* Queue.offer(threadQueue(queues, ids[0]), synchronized);
      expect(yield* Queue.take(starts)).toBe(ids[1]);
      expect(yield* takeN(consumed, 2)).toEqual([
        { threadId: ids[0], item: synchronized },
        { threadId: ids[0], item: synchronized },
      ]);
      expect(Option.isNone(yield* Queue.poll(starts))).toBe(true);
      yield* Queue.offer(threadQueue(queues, ids[1]), synchronized);
      expect(yield* Queue.take(starts)).toBe(ids[2]);
      yield* Effect.forEach(fibers, Fiber.interrupt, { discard: true });
    }),
  );
});

it.effect.each([true, false])(
  "refreshes branches using the connected server capability (%s)",
  (supported) =>
    Effect.gen(function* () {
      const { activeSession, supervisor } = yield* makeHarness();
      const inputs: unknown[] = [];
      const client = {
        [supported ? WS_METHODS.vcsRefreshBranch : WS_METHODS.vcsRefreshStatus]: (
          input: unknown,
        ) => {
          inputs.push(input);
          return Effect.void;
        },
      } as unknown as WsRpcProtocolClient;
      yield* SubscriptionRef.set(
        activeSession,
        Option.some({
          ...session(client),
          initialConfig: Effect.succeed({
            environment: { capabilities: supported ? { vcsBranchStatus: true } : {} },
          } as ServerConfig),
        }),
      );
      expect(
        yield* refreshVcsBranch({ cwd: "/repo" }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        ),
      ).toBeUndefined();
      expect(inputs).toEqual(supported ? [{ cwd: "/repo" }] : []);
    }),
);

it.effect("binds branch capability selection and execution to one session", () =>
  Effect.gen(function* () {
    const { activeSession, supervisor } = yield* makeHarness();
    const configRequested = yield* Deferred.make<void>();
    const config = yield* Deferred.make<ServerConfig>();
    const executed = yield* Deferred.make<void>();
    const original = {
      [WS_METHODS.vcsRefreshBranch]: () =>
        Deferred.succeed(executed, undefined).pipe(Effect.asVoid),
    } as unknown as WsRpcProtocolClient;
    const replacement = {
      [WS_METHODS.vcsRefreshStatus]: () => Effect.succeed({ refName: "replacement" }),
    } as unknown as WsRpcProtocolClient;
    yield* SubscriptionRef.set(
      activeSession,
      Option.some({
        ...session(original),
        initialConfig: Deferred.succeed(configRequested, undefined).pipe(
          Effect.andThen(Deferred.await(config)),
        ),
      }),
    );
    const refresh = yield* refreshVcsBranch({ cwd: "/repo" }).pipe(
      Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      Effect.forkChild,
    );
    yield* Deferred.await(configRequested);
    yield* SubscriptionRef.set(activeSession, Option.some(session(replacement)));
    yield* Deferred.succeed(config, {
      environment: { capabilities: { vcsBranchStatus: true } },
    } as ServerConfig);
    expect(yield* Fiber.join(refresh)).toBeUndefined();
    yield* Deferred.await(executed);
  }),
);

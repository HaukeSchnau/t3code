import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type FollowUpsSnapshot } from "@t3tools/contracts/followUps";
import { type HtmlRenderSubscriptionEvent } from "@t3tools/contracts/htmlRender";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ServerConfig } from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as FollowUps from "../followUps/FollowUps.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as HtmlRenderSources from "./HtmlRenderSources.ts";

const threadId = ThreadId.make("html-render-sources-thread");
const snapshot: FollowUpsSnapshot = { followUps: [], types: [], map: null, flow: [] };

const setup = Effect.fn(function* (watchFollowUps: "works" | "fails" = "works") {
  const followUpChanges = yield* Queue.unbounded<FollowUpsSnapshot>();
  const threadEvents = yield* Queue.unbounded<unknown>();
  const reads = yield* Ref.make(0);
  const layer = HtmlRenderSources.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(FollowUps.FollowUps)({
          // The store's stream starts with the snapshot at subscribe time.
          subscribe: () =>
            watchFollowUps === "fails"
              ? Stream.fail("the store is down" as never)
              : Stream.make(snapshot).pipe(Stream.concat(Stream.fromQueue(followUpChanges))),
        }),
        Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({
          eventLogId: "test",
          holdsCursor: () => true,
          latestApplicationSequence: Effect.succeed(7),
          streamApplicationEvents: () => Stream.fromQueue(threadEvents) as never,
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(UsageLimitSources.UsageLimitSources)({}),
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-html-render-sources-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("html-render-sources-environment")),
        }),
      ),
    ),
  );
  const sources = yield* HtmlRenderSources.HtmlRenderSources.pipe(Effect.provide(layer));
  const seen = yield* Queue.unbounded<HtmlRenderSubscriptionEvent>();
  const subscribe = (source: "follow_ups" | "threads", args: Record<string, unknown>) =>
    sources
      .follow(source, args, {
        threadId,
        readTool: (name, toolArgs) =>
          Ref.updateAndGet(reads, (count) => count + 1).pipe(
            Effect.map((read) => ({ name, args: toolArgs, read })),
          ),
      })
      .pipe(
        Stream.runForEach((event) => Queue.offer(seen, event)),
        Effect.forkScoped,
      );
  return { followUpChanges, threadEvents, seen, subscribe };
});

it.effect("reads a page's follow-ups when it subscribes and again when one changes", () =>
  Effect.gen(function* () {
    const { followUpChanges, seen, subscribe } = yield* setup();
    yield* subscribe("follow_ups", { status: ["open"] });
    expect(yield* Queue.take(seen)).toEqual({
      _tag: "Data",
      value: { name: "follow_ups", args: { status: ["open"] }, read: 1 },
    });

    yield* Queue.offer(followUpChanges, snapshot);
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(seen)).toEqual({
      _tag: "Data",
      value: { name: "follow_ups", args: { status: ["open"] }, read: 2 },
    });
  }),
);

it.effect("tells the page when it cannot watch a source", () =>
  Effect.gen(function* () {
    const { seen, subscribe } = yield* setup("fails");
    yield* subscribe("follow_ups", {});
    expect(yield* Queue.take(seen)).toMatchObject({ _tag: "Failed" });
  }),
);

it.effect("reads the thread list again when a thread changes, not on transcript updates", () =>
  Effect.gen(function* () {
    const { threadEvents, seen, subscribe } = yield* setup();
    const event = (type: string) => ({
      sequence: 8,
      commandId: null,
      event: { type, threadId, payload: { type: "assistant_message" } },
    });
    yield* subscribe("threads", { allProjects: true });
    expect(yield* Queue.take(seen)).toMatchObject({ value: { name: "t3_thread_list", read: 1 } });

    // Apart, so a read for the transcript update could not merge with the run's.
    yield* Queue.offer(threadEvents, event("message.updated"));
    yield* TestClock.adjust("1 second");
    // A background task that outlives its run settles without a run event.
    yield* Queue.offer(threadEvents, event("provider-thread.updated"));
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(seen)).toMatchObject({ value: { read: 2 } });
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.size(seen)).toBe(0);
  }),
);

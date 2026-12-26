import { PullRequestState } from "@t3tools/contracts/pullRequest";
import { ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  type HtmlRenderSource,
  type HtmlRenderSubscriptionEvent,
} from "@t3tools/contracts/htmlRender";
import {
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { turnItemCanChangeUserWait } from "@t3tools/shared/agentAwareness";
import { FOLLOW_UP_LINK_PROTOCOL } from "@t3tools/shared/followUpLinks";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Calder from "../calder/Calder.ts";
import { ServerConfig } from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as FollowUps from "../followUps/FollowUps.ts";
import { listThreadPullRequests } from "../mcp/toolkits/pullRequests/handlers.ts";
import { threadPullRequestKeyOf } from "../sourceControl/threadPullRequests.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";

/** What a source needs from the page's render. */
interface HtmlRenderSourceContext {
  /** The render's thread, which `pull_requests` reads unless the page names another. */
  readonly threadId: ThreadId;
  /** Runs a page tool that reads, as `t3.callTool` does; fails with the tool's error text. */
  readonly readTool: (
    name: string,
    args: Record<string, unknown>,
  ) => Effect.Effect<unknown, string>;
}

export class HtmlRenderSources extends Context.Service<
  HtmlRenderSources,
  {
    /** Reads now and again after each change; a failed read is an event, not the end. */
    readonly follow: (
      source: HtmlRenderSource,
      args: Record<string, unknown>,
      context: HtmlRenderSourceContext,
    ) => Stream.Stream<HtmlRenderSubscriptionEvent>;
  }
>()("t3/htmlRender/HtmlRenderSources") {}

// A burst of changes, such as a running turn's, reads once per gap.
const READ_GAP = Duration.seconds(1);
// Follow-ups kept by another environment change there, where this server cannot watch them.
const REMOTE_FOLLOW_UPS_POLL = Duration.seconds(30);
const RETRY = Duration.seconds(15);
const LOST = Symbol("lost");

const data = (value: unknown): HtmlRenderSubscriptionEvent => ({ _tag: "Data", value });
const failed = (message: string): HtmlRenderSubscriptionEvent => ({ _tag: "Failed", message });
const sameEvent = (left: HtmlRenderSubscriptionEvent, right: HtmlRenderSubscriptionEvent) =>
  JSON.stringify(left) === JSON.stringify(right);

/** A watch that fails says so once, then watches again after `RETRY`. */
const rewatch = (triggers: Stream.Stream<unknown, unknown>): Stream.Stream<unknown> =>
  triggers.pipe(
    Stream.catch((error) => Stream.make(LOST).pipe(Stream.concat(Stream.fail(error)))),
    Stream.retry(Schedule.spaced(RETRY)),
    Stream.catch(() => Stream.empty),
  );

/** Whether a follow-up call names its home, which may then be another environment. */
export const namesFollowUpHome = (args: Record<string, unknown>) =>
  args.environmentId !== undefined || JSON.stringify(args).includes(FOLLOW_UP_LINK_PROTOCOL);

/**
 * `triggers` emits once it watches and again on each change, so a change during the first read
 * still reads again.
 */
const follow = (
  triggers: Stream.Stream<unknown, unknown>,
  read: Effect.Effect<unknown, string>,
): Stream.Stream<HtmlRenderSubscriptionEvent> =>
  rewatch(triggers).pipe(
    Stream.buffer({ capacity: 1, strategy: "sliding" }),
    Stream.flatMap((trigger) =>
      trigger === LOST
        ? Stream.make(failed("T3 lost this source's changes and is watching again."))
        : Stream.fromEffect(
            read.pipe(
              Effect.map(data),
              Effect.catch((message) => Effect.succeed(failed(message))),
            ),
          ).pipe(Stream.concat(Stream.fromEffectDrain(Effect.sleep(READ_GAP)))),
    ),
    Stream.changesWith(sameEvent),
  );

const decodeArguments =
  <S extends Schema.Decoder<unknown>>(source: HtmlRenderSource, shape: string, schema: S) =>
  (args: Record<string, unknown>) =>
    Schema.decodeEffect(schema)(args).pipe(
      Effect.mapError((issue) => `${source} takes ${shape}: ${issue.message}`),
    );

const decodePullRequestArguments = decodeArguments(
  "pull_requests",
  "{ threadId?, states? }",
  Schema.Struct({
    threadId: Schema.optional(ThreadId),
    states: Schema.optional(Schema.Array(PullRequestState)),
  }),
);

const decodeCalderArguments = decodeArguments(
  "calder_runs",
  "{ project, pullRequest?, limit? }",
  Schema.Struct({
    project: TrimmedNonEmptyString,
    pullRequest: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
);

/** `list_thread_pull_requests`' answer, with what each pull request's last read said of its checks and reviews. */
function threadPullRequestsWithStatus(
  thread: Pick<OrchestrationV2ThreadShell, "pullRequests">,
  states?: ReadonlyArray<PullRequestState>,
) {
  const listed = listThreadPullRequests(thread, undefined, states);
  const snapshots = new Map(
    (thread.pullRequests ?? []).map((link) => [threadPullRequestKeyOf(link), link.snapshot]),
  );
  return {
    ...listed,
    pullRequests: listed.pullRequests.map((entry) => {
      const snapshot = snapshots.get(threadPullRequestKeyOf(entry));
      return {
        ...entry,
        checks: snapshot?.checksState ?? null,
        review: snapshot?.reviewDecision ?? null,
        mergeability: snapshot?.mergeability ?? null,
      };
    }),
  };
}

const PULL_REQUEST_EVENTS = new Set([
  "thread.pull-request-link-updated",
  "thread.pull-request-synced",
  "thread.deleted",
]);

/** Leaves out the transcript's own updates, which arrive many times a second while a turn runs. */
function changesThreadList({ event }: OrchestrationV2StoredEvent) {
  return (
    event.type.startsWith("thread.") ||
    event.type.startsWith("run") ||
    event.type === "runtime-request.updated" ||
    // Background tasks that outlive the run settle on the provider's thread.
    event.type === "provider-thread.updated" ||
    event.type === "subagent.updated" ||
    (event.type === "turn-item.updated" && turnItemCanChangeUserWait(event.payload))
  );
}

const make = Effect.gen(function* () {
  const followUps = yield* FollowUps.FollowUps;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const usageLimits = yield* UsageLimitSources.UsageLimitSources;
  const calder = yield* Calder.Calder;
  const config = yield* ServerConfig;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const followUpsHere = config.followUpHome === undefined || config.followUpHome === environmentId;

  // Takes the cursor before the first read, so an event committed during that read reads again.
  const threadEvents = (keep: (stored: OrchestrationV2StoredEvent) => boolean) =>
    Stream.unwrap(
      events.latestApplicationSequence.pipe(
        Effect.map((afterSequence) =>
          Stream.make(undefined).pipe(
            Stream.concat(
              events
                .streamApplicationEvents({ afterSequence })
                .pipe(Stream.filter((stored) => !("aggregateKind" in stored) && keep(stored))),
            ),
          ),
        ),
      ),
    );

  const pullRequests = (args: Record<string, unknown>, context: HtmlRenderSourceContext) =>
    Stream.unwrap(
      decodePullRequestArguments(args).pipe(
        Effect.map((input) => {
          const threadId = input.threadId ?? context.threadId;
          const read = threads.getThreadShell(threadId).pipe(
            Effect.mapError(() => `Could not read thread ${threadId}.`),
            Effect.flatMap((shell) =>
              shell === null || shell.deletedAt !== null
                ? Effect.fail(`Thread ${threadId} was not found.`)
                : Effect.succeed(threadPullRequestsWithStatus(shell, input.states)),
            ),
          );
          return follow(
            threadEvents(
              ({ event }) => event.threadId === threadId && PULL_REQUEST_EVENTS.has(event.type),
            ),
            read,
          );
        }),
        Effect.catch((message) => Effect.succeed(Stream.make(failed(message)))),
      ),
    );

  const usage = follow(
    Stream.merge(
      Stream.make(undefined),
      Stream.merge(providers.streamChanges, usageLimits.streamChanges),
    ),
    Effect.all({ providers: providers.getProviders, sources: usageLimits.current }).pipe(
      Effect.map((current) => ({
        providers: current.providers.flatMap((provider) =>
          provider.usageLimits === undefined
            ? []
            : [
                {
                  instanceId: provider.instanceId,
                  driver: provider.driver,
                  displayName: provider.displayName ?? null,
                  usageLimits: provider.usageLimits,
                },
              ],
        ),
        sources: current.sources,
      })),
    ),
  );

  const calderRuns = (args: Record<string, unknown>) =>
    Stream.unwrap(
      decodeCalderArguments(args).pipe(
        Effect.map((input) => {
          // Only a transient failure fails the attempt again, so only it is retried.
          return calder.followRuns(input).pipe(
            Stream.map(data),
            Stream.catch((error) => {
              const notice = Stream.make(failed(error.message));
              return error.transient ? notice.pipe(Stream.concat(Stream.fail(error))) : notice;
            }),
            Stream.retry(Schedule.spaced(RETRY)),
            Stream.catch(() => Stream.empty),
            Stream.changesWith(sameEvent),
          );
        }),
        Effect.catch((message) => Effect.succeed(Stream.make(failed(message)))),
      ),
    );

  return HtmlRenderSources.of({
    follow: (source, args, context) => {
      switch (source) {
        case "follow_ups":
          return follow(
            followUpsHere && !namesFollowUpHome(args)
              ? followUps.subscribe({})
              : Stream.tick(REMOTE_FOLLOW_UPS_POLL),
            context.readTool("follow_ups", args),
          );
        case "threads":
          return follow(threadEvents(changesThreadList), context.readTool("t3_thread_list", args));
        case "pull_requests":
          return pullRequests(args, context);
        case "usage_limits":
          return usage;
        case "calder_runs":
          return calderRuns(args);
      }
    },
  });
});

export const layer = Layer.effect(HtmlRenderSources, make).pipe(Layer.provide(Calder.layer));

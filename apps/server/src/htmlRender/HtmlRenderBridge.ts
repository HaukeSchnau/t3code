import {
  HtmlRenderRequestError,
  type HtmlRenderCallToolInput,
  type HtmlRenderCallToolResult,
  type HtmlRenderSetStateInput,
  type HtmlRenderState as HtmlRenderStateMap,
  type HtmlRenderStateInput,
  type HtmlRenderSubscribeInput,
  type HtmlRenderSubscriptionEvent,
} from "@t3tools/contracts/htmlRender";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HtmlRenderMarkSeenInput } from "@t3tools/contracts/htmlRenderPages";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import { attachmentBelongsToThread } from "../attachmentStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolDirectory from "../mcp/McpToolDirectory.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as HtmlRenderIndex from "./HtmlRenderIndex.ts";
import * as HtmlRenderSources from "./HtmlRenderSources.ts";
import * as HtmlRenderState from "./HtmlRenderState.ts";

/**
 * The T3 tools a page may call. Whether one needs the reader's confirmation comes from its
 * `Tool.Readonly` annotation, or from `PAGE_READ_CALLS` for action tools, not from this list.
 */
export const HTML_RENDER_PAGE_TOOLS: ReadonlySet<string> = new Set([
  "follow_ups",
  "follow_up_save",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_search",
  "t3_thread_configure",
  "t3_project_list",
  "t3_project_read",
  "t3_queue",
  "t3_worktree_list",
  "list_scheduled_tasks",
  "list_thread_pull_requests",
  "t3_environment_read",
  "t3_pending_request",
  "t3_thread_send",
  "t3_thread_launch",
  "t3_thread_update",
  "t3_thread_organize",
  "t3_thread_interrupt",
  "schedule_task",
  "run_scheduled_task_now",
]);

/** Calls of action tools that only read, so they run without the reader's confirmation. */
const PAGE_READ_CALLS: Readonly<Record<string, (args: Record<string, unknown>) => boolean>> = {
  t3_queue: (args) => args.action === "list" || args.action === "read",
  t3_pending_request: (args) => args.action === "list" || args.action === "read",
  t3_thread_configure: (args) => args.modelSelection === undefined,
};

/** Tools whose confirmation can let the render keep calling them without asking. */
const REMEMBERABLE_PAGE_TOOLS: ReadonlySet<string> = new Set(["follow_up_save"]);

const RATE_LIMIT_CALLS = 30;
const RATE_LIMIT_WINDOW_MS = 60_000;

// MCP clients negotiate these at initialize; an in-process call has no client to ask.
const PAGE_REQUEST_CONTEXT = McpSchema.McpRequestContext.of({
  clientId: -1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
});

export interface HtmlRenderViewer {
  readonly sessionId: string;
}

export class HtmlRenderBridge extends Context.Service<
  HtmlRenderBridge,
  {
    readonly getState: (
      input: HtmlRenderStateInput,
    ) => Effect.Effect<HtmlRenderStateMap, HtmlRenderRequestError>;
    readonly setState: (
      input: HtmlRenderSetStateInput,
    ) => Effect.Effect<void, HtmlRenderRequestError>;
    /** Marks a version seen in the page index and, for the front page, on its thread. */
    readonly markSeen: (
      input: HtmlRenderMarkSeenInput,
    ) => Effect.Effect<void, HtmlRenderRequestError>;
    /** Runs one allowed T3 tool for the signed-in viewer, scoped to the render's thread. */
    readonly callTool: (
      input: HtmlRenderCallToolInput,
      viewer: HtmlRenderViewer,
    ) => Effect.Effect<HtmlRenderCallToolResult, HtmlRenderRequestError>;
    /** The source's data now and after each change, while the page keeps the subscription. */
    readonly subscribe: (
      input: HtmlRenderSubscribeInput,
      viewer: HtmlRenderViewer,
    ) => Stream.Stream<HtmlRenderSubscriptionEvent, HtmlRenderRequestError>;
  }
>()("t3/htmlRender/HtmlRenderBridge") {}

const toolText = (content: ReadonlyArray<unknown>) =>
  content
    .flatMap((block) =>
      Predicate.isObject(block) && block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("\n");

const schemaProperties = (tool: McpToolDirectory.McpToolEntry["tool"]) => {
  const properties = (tool.inputSchema as { readonly properties?: unknown }).properties;
  return Predicate.isObject(properties) ? properties : {};
};

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const states = yield* HtmlRenderState.HtmlRenderState;
  const pages = yield* HtmlRenderIndex.HtmlRenderIndex;
  const sources = yield* HtmlRenderSources.HtmlRenderSources;
  const directory = yield* McpToolDirectory.McpToolDirectory;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const recentCalls = new Map<string, ReadonlyArray<number>>();

  const fail = (threadId: ThreadId, reason: HtmlRenderRequestError["reason"], cause?: unknown) =>
    new HtmlRenderRequestError({ threadId, reason, ...(cause === undefined ? {} : { cause }) });

  const ownedRender = Effect.fn("HtmlRenderBridge.ownedRender")(function* (input: {
    readonly threadId: ThreadId;
    readonly renderId: string;
  }) {
    const shell = yield* threads
      .getThreadShell(input.threadId)
      .pipe(Effect.mapError((cause) => fail(input.threadId, "request-failed", cause)));
    if (
      shell === null ||
      shell.deletedAt !== null ||
      !attachmentBelongsToThread(input.threadId, input.renderId)
    ) {
      return yield* fail(input.threadId, "render-not-found");
    }
    return shell;
  });

  const getState = Effect.fn("HtmlRenderBridge.getState")(function* (input: HtmlRenderStateInput) {
    yield* ownedRender(input);
    return yield* states
      .get(input)
      .pipe(Effect.mapError((cause) => fail(input.threadId, "request-failed", cause)));
  });

  const setState = Effect.fn("HtmlRenderBridge.setState")(function* (
    input: HtmlRenderSetStateInput,
  ) {
    yield* ownedRender(input);
    yield* states
      .set(input)
      .pipe(Effect.mapError((cause) => fail(input.threadId, "request-failed", cause)));
  });

  const markSeen = Effect.fn("HtmlRenderBridge.markSeen")(
    function* (input: HtmlRenderMarkSeenInput) {
      yield* pages.markSeen(input);
      const failed = (cause: unknown) => fail(input.threadId, "request-failed", cause);
      const shell = yield* threads.getThreadShell(input.threadId).pipe(Effect.mapError(failed));
      const page = shell?.frontPage;
      // Read from the thread, not from the index's answer: an index write that failed at publish, or
      // a crash between the two writes, would otherwise leave the front page new for good.
      if (page?.attachmentId !== input.attachmentId || page.seenAt !== null) return;
      yield* threads
        .dispatch({
          type: "thread.front-page.seen",
          commandId: CommandId.make(`front-page-seen:${input.attachmentId}`),
          threadId: input.threadId,
          attachmentId: input.attachmentId,
        })
        .pipe(Effect.mapError(failed));
    },
    // Clients hear of a version when the index has it, which is before the thread names it, and
    // mark it only once.
    (effect, input) => pages.withPage(input.renderId, effect),
  );

  const takeCall = Effect.fn("HtmlRenderBridge.takeCall")(function* (key: string) {
    const now = yield* Clock.currentTimeMillis;
    const recent = (recentCalls.get(key) ?? []).filter((at) => now - at < RATE_LIMIT_WINDOW_MS);
    if (recent.length >= RATE_LIMIT_CALLS) {
      recentCalls.set(key, recent);
      return false;
    }
    recentCalls.set(key, [...recent, now]);
    return true;
  });

  const pageTool = Effect.fn("HtmlRenderBridge.pageTool")(function* (
    threadId: ThreadId,
    name: string,
  ) {
    const entry = HTML_RENDER_PAGE_TOOLS.has(name)
      ? Option.getOrUndefined(yield* directory.find(name))
      : undefined;
    if (entry === undefined) return yield* fail(threadId, "tool-not-allowed");
    return entry;
  });

  /** Runs a tool as the page, a client caller limited to the thread's modes. */
  const runTool = Effect.fn("HtmlRenderBridge.runTool")(function* (
    entry: McpToolDirectory.McpToolEntry,
    shell: OrchestrationV2ThreadShell,
    viewer: HtmlRenderViewer,
    toolArgs: Record<string, unknown>,
  ) {
    // Tools that default to the calling thread would otherwise ask for one: a page has none.
    const properties = schemaProperties(entry.tool);
    const args = {
      ...("threadId" in properties ? { threadId: shell.id } : {}),
      ...("projectId" in properties ? { projectId: shell.projectId } : {}),
      ...toolArgs,
    };
    const invocation: McpInvocationContext.McpInvocationScope = {
      environmentId,
      capabilities: new Set(["orchestration", "worktree", "pull-requests"]),
      issuedAt: yield* Clock.currentTimeMillis,
      requestNamespace: `html-render:${viewer.sessionId}`,
      thread: undefined,
      client: {
        sessionId: viewer.sessionId,
        label: "HTML page",
        access: shell.runtimeMode,
        narrowedTo: { runtimeMode: shell.runtimeMode, interactionMode: shell.interactionMode },
      },
    };
    return yield* entry
      .handle(args)
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideService(McpSchema.McpRequestContext, PAGE_REQUEST_CONTEXT),
        Effect.result,
      );
  });

  /** The tool's structured result, or its text when it has none or failed. */
  const completed = Effect.fn("HtmlRenderBridge.completed")(function* (
    entry: McpToolDirectory.McpToolEntry,
    shell: OrchestrationV2ThreadShell,
    viewer: HtmlRenderViewer,
    toolArgs: Record<string, unknown>,
  ) {
    const outcome = yield* runTool(entry, shell, viewer, toolArgs);
    if (outcome._tag === "Failure") {
      return outcome.failure._tag === "InvalidParams"
        ? ({
            _tag: "Completed",
            isError: true,
            value: outcome.failure.message,
          } satisfies HtmlRenderCallToolResult)
        : yield* fail(shell.id, "request-failed", outcome.failure);
    }
    const result = outcome.success;
    if (Predicate.isTagged(result, "InputRequired")) {
      return yield* fail(shell.id, "request-failed");
    }
    return {
      _tag: "Completed",
      isError: result.isError === true,
      value:
        result.structuredContent !== undefined && result.isError !== true
          ? result.structuredContent
          : toolText(result.content),
    } satisfies HtmlRenderCallToolResult;
  });

  const callTool = Effect.fn("HtmlRenderBridge.callTool")(function* (
    input: HtmlRenderCallToolInput,
    viewer: HtmlRenderViewer,
  ) {
    const shell = yield* ownedRender(input);
    const entry = yield* pageTool(input.threadId, input.name);
    const readOnly = entry.readOnly || PAGE_READ_CALLS[input.name]?.(input.arguments) === true;
    const grant = { threadId: input.threadId, renderId: input.renderId, toolName: input.name };
    // The reader allowed saves to this environment's own home, not to any home a page names.
    const canRemember =
      REMEMBERABLE_PAGE_TOOLS.has(input.name) &&
      !HtmlRenderSources.namesFollowUpHome(input.arguments);
    const stateFailed = (cause: unknown) => fail(input.threadId, "request-failed", cause);
    if (!readOnly && input.confirmed !== true) {
      return {
        _tag: "ConfirmationRequired",
        title: entry.tool.title ?? entry.tool.annotations?.title ?? input.name,
        ...(canRemember
          ? {
              canRemember: true,
              remembered: yield* states.granted(grant).pipe(Effect.mapError(stateFailed)),
            }
          : {}),
      } satisfies HtmlRenderCallToolResult;
    }
    if (!(yield* takeCall(`${input.threadId}\u0000${input.renderId}`))) {
      return yield* fail(input.threadId, "rate-limited");
    }
    if (!readOnly && canRemember && input.remember === true) {
      yield* states.grant(grant).pipe(Effect.mapError(stateFailed));
    }
    return yield* completed(entry, shell, viewer, input.arguments);
  });

  const subscribe = (input: HtmlRenderSubscribeInput, viewer: HtmlRenderViewer) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const shell = yield* ownedRender(input);
        // Sources read only through read-only tools, so they need no confirmation, and their
        // reads, which changes pace, stay out of the page's rate limit.
        const readTool = (name: string, args: Record<string, unknown>) =>
          pageTool(input.threadId, name).pipe(
            Effect.filterOrFail(
              (entry) => entry.readOnly,
              () => fail(input.threadId, "tool-not-allowed"),
            ),
            Effect.flatMap((entry) => completed(entry, shell, viewer, args)),
            Effect.mapError((error) => error.message),
            Effect.flatMap((result) =>
              result.isError ? Effect.fail(String(result.value)) : Effect.succeed(result.value),
            ),
          );
        return sources.follow(input.source, input.arguments, {
          threadId: input.threadId,
          readTool,
        });
      }),
    );

  return HtmlRenderBridge.of({ getState, setState, markSeen, callTool, subscribe });
});

export const layer = Layer.effect(HtmlRenderBridge, make).pipe(
  Layer.provide(HtmlRenderState.layer),
);

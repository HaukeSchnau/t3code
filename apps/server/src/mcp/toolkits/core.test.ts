import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  GitRefName,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  ThreadAskId,
} from "@t3tools/contracts/baseSchemas";
import { ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpThreadReadResult } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { formatAssistantCitationHref } from "@t3tools/shared/assistantCitations";
import { htmlRenderFromToolItem, htmlRenderUpdateFromToolItem } from "@t3tools/shared/toolOutput";
import { type OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { HtmlRenderId } from "@t3tools/contracts/htmlRender";
import { askRepliesMessage } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as DateTime from "effect/DateTime";
import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import {
  makeRun,
  makeTurnItem,
  runEvent,
  threadCreatedEvent,
} from "../../../testkit/PersistenceFixtures.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerConfig from "../../config.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import {
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorProviderSelectionBusyError,
  OrchestratorThreadMovedError,
  type OrchestratorV2DispatchResult,
} from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as PreviewBrowser from "../../preview/PreviewBrowser.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import { dispatchFailure } from "../threadAccess.ts";
import * as ToolFailures from "../ToolFailures.ts";
import * as AttachmentHandlers from "./attachment/handlers.ts";
import { McpAttachmentInput } from "./attachment/input.ts";
import * as EnvironmentHandlers from "./environment/handlers.ts";
import * as HtmlRenderIndex from "../../htmlRender/HtmlRenderIndex.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";

const environmentId = EnvironmentId.make("mcp-core-environment");
const threadId = ThreadId.make("mcp-core-thread");
const fullAccessThreadId = ThreadId.make("mcp-core-full-access-thread");

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

const decodeMcpAttachmentInput = Schema.decodeUnknownEffect(McpAttachmentInput);
const decodeThreadReadResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadReadResult);

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "mcp-core-session",
  thread: {
    threadId,
    providerSessionId: "mcp-core-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};

const clientScope = (
  access: McpInvocationContext.McpClientCaller["access"],
  sessionId = "session-1",
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `client:${sessionId}`,
  thread: undefined,
  client: { sessionId, label: "Claude Code", access },
  issuedAt: 0,
  capabilities: new Set(["orchestration", "worktree", "pull-requests", "issues"]),
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-core", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-core", version: "1" },
  },
  getClient: Effect.die("unused"),
});

interface CoreSupportOptions {
  readonly adapterRegistry?: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2>;
  readonly prefix?: string;
  readonly seedThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly wrapThreads?: (
    real: ThreadManagement.ThreadManagementService["Service"],
  ) => Partial<ThreadManagement.ThreadManagementService["Service"]>;
  readonly wrapScheduledTasks?: (
    real: ScheduledTaskService.ScheduledTaskService["Service"],
  ) => Partial<ScheduledTaskService.ScheduledTaskService["Service"]>;
  readonly wrapThreadSearch?: (
    real: ThreadSearch.ThreadSearch["Service"],
  ) => Partial<ThreadSearch.ThreadSearch["Service"]>;
}

const seedThreadsLayer = (shells: ReadonlyArray<OrchestrationV2ThreadShell>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      if (shells.length === 0) return;
      const eventSink = yield* EventSink.EventSinkV2;
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = shells.flatMap((shell, index) => {
        const threadEvent = threadCreatedEvent(
          `seed:core:thread:${index}`,
          McpToolAccessTestkit.idleThreadProjection(shell).thread,
        );
        if (shell.activeRunId === null) return [threadEvent];
        const run = makeRun(shell.id, shell.activeRunId, shell.createdAt, {
          providerInstanceId: shell.providerInstanceId,
          modelSelection: shell.modelSelection,
          userMessageId: MessageId.make(`msg:core:${index}`),
          status: "running",
          startedAt: null,
        });
        return [threadEvent, runEvent(`seed:core:run:${index}`, "run.created", run)];
      });
      yield* eventSink.write({ events });
    }),
  );

const layerCoreSupport = (options: CoreSupportOptions = {}) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    ...(options.adapterRegistry ? { adapterRegistry: options.adapterRegistry } : {}),
    prefix: options.prefix ?? "t3-mcp-core-",
    name: "mcp-core",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
  });
  const layerSupport = seedThreadsLayer(options.seedThreads ?? []).pipe(
    Layer.provideMerge(layerBase),
  );
  const layerThreads =
    options.wrapThreads === undefined
      ? Layer.empty
      : Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (real) =>
            ThreadManagement.ThreadManagementService.of({
              ...real,
              ...options.wrapThreads!(real),
            }),
          ),
        ).pipe(Layer.provide(layerSupport));
  const layerScheduledTasks =
    options.wrapScheduledTasks === undefined
      ? Layer.empty
      : Layer.effect(
          ScheduledTaskService.ScheduledTaskService,
          Effect.map(ScheduledTaskService.ScheduledTaskService, (real) =>
            ScheduledTaskService.ScheduledTaskService.of({
              ...real,
              ...options.wrapScheduledTasks!(real),
            }),
          ),
        ).pipe(Layer.provide(layerSupport));
  const layerThreadSearch =
    options.wrapThreadSearch === undefined
      ? Layer.empty
      : Layer.effect(
          ThreadSearch.ThreadSearch,
          Effect.map(ThreadSearch.ThreadSearch, (real) =>
            ThreadSearch.ThreadSearch.of({
              ...real,
              ...options.wrapThreadSearch!(real),
            }),
          ),
        ).pipe(Layer.provide(layerSupport));

  return Layer.mergeAll(
    layerSupport,
    layerThreads,
    layerScheduledTasks,
    layerThreadSearch,
    DocumentText.layer.pipe(Layer.provide(layerSupport)),
    FetchHttpClient.layer,
  );
};

const layerThreadServer = (options: CoreSupportOptions = {}) =>
  McpHttpServer.layerThreadToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerCoreSupport(options)),
  );

const layerOrchestratorServer = (options: CoreSupportOptions = {}) =>
  McpHttpServer.layerOrchestratorToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerCoreSupport(options)),
  );

it.effect("checks capability through the production registration", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    expect(server.tools.some(({ tool }) => tool.name === "t3_thread_organize")).toBe(true);
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "pin" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          capabilities: new Set<never>(),
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(declaredFailure(result)).toMatchObject({ code: "capability_denied" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  }).pipe(
    Effect.provide(
      layerThreadServer({ seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)] }),
    ),
  ),
);

it.effect("searches every project unless the caller names one", () => {
  const requested: Array<ProjectId | undefined> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const search = (args: Record<string, unknown>) =>
      server.callTool({ name: "t3_thread_search", arguments: args }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.map((result) => result.structuredContent),
      );
    expect(yield* search({ query: "shared" })).toMatchObject({
      matches: [{ projectId: "project:any" }],
    });
    expect(yield* search({ query: "shared", projectId: "project:other" })).toMatchObject({
      matches: [{ projectId: "project:other" }],
    });
    expect(requested).toEqual([undefined, "project:other"]);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)],
        wrapThreadSearch: () => ({
          searchThreads: (input) =>
            Effect.sync(() => {
              requested.push(input.projectId);
              return {
                matches: [
                  {
                    threadId: ThreadId.make("searched-thread"),
                    projectId: input.projectId ?? ProjectId.make("project:any"),
                    title: "Shared work",
                    source: "user" as const,
                    snippet: "shared",
                  },
                ],
              };
            }),
        }),
      }),
    ),
  );
});

it("bounds public command rejections and redacts internal dispatch causes", () => {
  const command = { commandId: CommandId.make("mcp-core-command"), commandType: "thread.settle" };
  expect(
    dispatchFailure(new OrchestratorDispatchError({ ...command, cause: "🙂".repeat(1001) }))
      .message,
  ).toBe("🙂".repeat(1000));
  expect(
    dispatchFailure(
      new OrchestratorCommandRejectedError({ ...command, cause: "Run is not queued." }),
    ).message,
  ).toBe("Run is not queued.");
  const busy = new OrchestratorProviderSelectionBusyError({
    commandId: command.commandId,
    threadId,
  });
  expect(dispatchFailure(busy)).toMatchObject({ code: "invalid_request", message: busy.message });
  for (const state of ["departed", "departing"] as const) {
    const moved = new OrchestratorThreadMovedError({
      commandId: command.commandId,
      threadId,
      label: "MacBook Pro",
      state,
    });
    expect(dispatchFailure(moved)).toMatchObject({
      code: "thread_not_sendable",
      message: moved.message,
    });
  }
  for (const cause of [
    undefined,
    "",
    new Error("private-storage-path"),
    { message: "private-storage-path" },
  ]) {
    expect(dispatchFailure(new OrchestratorDispatchError({ ...command, cause }))).toMatchObject({
      code: "orchestration_error",
      message: "The operation could not be completed.",
    });
    expect(
      dispatchFailure(new OrchestratorCommandRejectedError({ ...command, cause })),
    ).toMatchObject({
      code: "orchestration_error",
      message: "The operation could not be completed.",
    });
  }
  expect(
    dispatchFailure(new OrchestratorProjectionError({ threadId, cause: "private-storage-path" })),
  ).toMatchObject({
    code: "orchestration_error",
    message: "The operation could not be completed.",
  });
});

interface HtmlToolkitRecord {
  readonly dispatched: Array<OrchestrationV2ServerCommand>;
  readonly indexed: Array<
    Parameters<HtmlRenderIndex.HtmlRenderIndex["Service"]["recordPublished"]>[0]
  >;
  /** How many versions the page index held when each command went out. */
  readonly indexedAtDispatch?: Array<number>;
  /** What the thread already waits on. */
  readonly openAsks?: OrchestrationV2ThreadShell["openAsks"];
  /** The orchestrator refuses each command. */
  readonly refuseDispatch?: boolean;
  /** Asks and index writes in the order they committed, by attachment id. */
  readonly log?: Array<string>;
  /** Each index write waits for the next gate here, while there is one. */
  readonly indexGates?: Array<Deferred.Deferred<void>>;
  /** Each ask command completes the next signal here, while there is one. */
  readonly asked?: Array<Deferred.Deferred<void>>;
  /** Completed when a writer waits for a page another writer holds. */
  readonly contended?: Deferred.Deferred<void>;
  /** Completed when an index write starts waiting for its gate. */
  readonly indexing?: Deferred.Deferred<void>;
}

/** The real page index, recording each write and pausing it while a test holds a gate. */
const layerRecordedHtmlRenderIndex = (record: HtmlToolkitRecord) =>
  Layer.effect(
    HtmlRenderIndex.HtmlRenderIndex,
    Effect.map(HtmlRenderIndex.HtmlRenderIndex, (real) => {
      const held = new Set<string>();
      return HtmlRenderIndex.HtmlRenderIndex.of({
        ...real,
        recordPublished: (input) =>
          Effect.gen(function* () {
            const gate = record.indexGates?.shift();
            if (gate !== undefined) {
              if (record.indexing !== undefined)
                yield* Deferred.succeed(record.indexing, undefined);
              yield* Deferred.await(gate);
            }
            yield* real.recordPublished(input);
            record.indexed.push(input);
            record.log?.push(`index:${input.attachmentId}`);
          }),
        withPage: (renderId, effect) =>
          Effect.suspend(() =>
            (held.has(renderId) && record.contended !== undefined
              ? Deferred.succeed(record.contended, undefined)
              : Effect.void
            ).pipe(
              Effect.andThen(
                real.withPage(
                  renderId,
                  Effect.sync(() => {
                    held.add(renderId);
                  }).pipe(
                    Effect.andThen(effect),
                    Effect.ensuring(
                      Effect.sync(() => {
                        held.delete(renderId);
                      }),
                    ),
                  ),
                ),
              ),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(HtmlRenderIndex.layer));

const makeLayerHtmlToolkit = (record: HtmlToolkitRecord = { dispatched: [], indexed: [] }) => {
  const layerSupport = layerCoreSupport({
    prefix: "t3-mcp-html-render-",
    seedThreads: [
      McpToolAccessTestkit.liveThreadShell(threadId, {
        runtimeMode: "approval-required",
        activeRunId: RunId.make("mcp-core-run"),
      }),
      McpToolAccessTestkit.liveThreadShell(fullAccessThreadId, {
        runtimeMode: "full-access",
        activeRunId: RunId.make("mcp-core-full-run"),
      }),
    ],
    // The page asks are recorded here rather than run through the orchestrator.
    wrapThreads: (real) => ({
      getThreadShell: (id) =>
        real.getThreadShell(id).pipe(
          Effect.map((stored) => {
            const shell =
              stored === null || record.openAsks === undefined
                ? stored
                : { ...stored, openAsks: record.openAsks };
            const published = record.dispatched.findLast(
              (command) =>
                command.type === "thread.ask.page-version" && command.headline !== undefined,
            );
            return shell === null || published?.type !== "thread.ask.page-version"
              ? shell
              : {
                  ...shell,
                  frontPage: {
                    renderId: published.renderId,
                    attachmentId: published.attachmentId,
                    title: published.title ?? "",
                    headline: published.headline ?? "",
                    changedAt: "2026-12-25T18:40:00.000Z",
                    seenAt: null,
                  },
                };
          }),
        ),
      dispatch: (command) =>
        record.refuseDispatch === true
          ? Effect.fail(
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: "refused",
              }),
            )
          : Effect.gen(function* () {
              record.dispatched.push(command);
              record.indexedAtDispatch?.push(record.indexed.length);
              if (command.type === "thread.ask.page-version") {
                record.log?.push(`ask:${command.attachmentId}`);
              }
              const signal = record.asked?.shift();
              if (signal !== undefined) yield* Deferred.succeed(signal, undefined);
              return {} as OrchestratorV2DispatchResult;
            }),
    }),
  });
  return McpHttpServer.layerHtmlToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provide(ThreadViewers.layer),
    Layer.provide(PreviewBrowser.layer),
    Layer.provide(layerRecordedHtmlRenderIndex(record).pipe(Layer.provide(layerSupport))),
    Layer.provide(layerSupport),
  );
};
const layerHtmlToolkit = makeLayerHtmlToolkit();

const callHtmlTool = (
  name: string,
  args: Record<string, unknown>,
  caller: McpInvocationContext.McpInvocationScope = scope,
) =>
  Effect.flatMap(McpServer.McpServer, (server) =>
    server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
        Effect.provideService(McpSchema.McpServerClient, client),
      ),
  );

it.effect("returns an HTML render reference that Codex and Claude tool rows both carry", () =>
  Effect.gen(function* () {
    const result = yield* callHtmlTool("html_render", {
      html: "<p>Revenue</p>",
      title: "Revenue",
      height: 240,
    });
    const reference = htmlRenderFromToolItem({
      toolName: "t3-code.html_render",
      output: result.structuredContent,
    });
    expect(reference).toMatchObject({ title: "Revenue", height: 240 });
    expect(
      htmlRenderFromToolItem({ toolName: "mcp__t3-code__html_render", output: result.content }),
    ).toEqual(reference);
    // Only a full-access thread may have the server read a file for it.
    const byPath = (name: string, caller: McpInvocationContext.McpInvocationScope, html?: string) =>
      callHtmlTool(
        name,
        {
          path: "/t3-missing-dir/revenue.html",
          ...(html === undefined ? {} : { html }),
          ...(name === "html_render" ? { title: "Revenue", height: 240 } : {}),
        },
        caller,
      ).pipe(
        // html_preview reports failures as plain text, html_render as a declared failure.
        Effect.map((result) => (result.isError ? JSON.stringify(result.content) : undefined)),
      );
    const fullAccess = { ...scope, thread: { ...scope.thread!, threadId: fullAccessThreadId } };
    for (const name of ["html_preview", "html_render"]) {
      expect(yield* byPath(name, scope), name).toContain("only full-access threads");
      expect(yield* byPath(name, fullAccess), name).toContain("does not exist");
      // A blank html beside a path is not a second page.
      expect(yield* byPath(name, fullAccess, " "), name).toContain("does not exist");
      expect(yield* byPath(name, fullAccess, "<p>Hi</p>"), name).toContain("exactly one of");
    }
    // Inlining a local image is a read the server does for the caller as well, however the
    // reference is spelled.
    const withLocalImage = (
      name: string,
      caller: McpInvocationContext.McpInvocationScope,
      html: string,
    ) =>
      callHtmlTool(
        name,
        { html, ...(name === "html_render" ? { title: "Revenue", height: 240 } : {}) },
        caller,
      ).pipe(Effect.map((result) => (result.isError ? JSON.stringify(result.content) : undefined)));
    const image = '<img src="/t3-missing-dir/private.png">';
    for (const name of ["html_preview", "html_render"]) {
      expect(yield* withLocalImage(name, scope, image), name).toContain(
        "Only full-access threads may pass a local image path",
      );
    }
    expect(yield* withLocalImage("html_render", fullAccess, image)).toContain(
      "could not be read: /t3-missing-dir/private.png",
    );
    // A path in the page's text is no image, so nobody's file is read for it.
    const text = '<p title="<head>">"/t3-missing-dir/private.png"</p>';
    for (const caller of [scope, fullAccess]) {
      expect(yield* withLocalImage("html_render", caller, text)).toBeUndefined();
    }
  }).pipe(Effect.provide(layerHtmlToolkit)),
);

it.effect("publishes a new version only of a page this thread showed", () =>
  Effect.gen(function* () {
    const first = yield* callHtmlTool("html_render", {
      html: "<p>v1</p>",
      title: "Quiz",
      height: 240,
    });
    const renderId = htmlRenderFromToolItem({
      toolName: "t3-code.html_render",
      output: first.structuredContent,
    })!.attachmentId;

    const updated = yield* callHtmlTool("html_render_update", { renderId, html: "<p>v2</p>" });
    const update = htmlRenderUpdateFromToolItem({
      toolName: "mcp__t3-code__html_render_update",
      output: updated.content,
    });
    expect(update?.renderId).toBe(renderId);
    expect(update?.attachmentId).not.toBe(renderId);
    // Clients keep the previous title and height when the update leaves them out.
    expect(update?.title).toBeUndefined();
    expect(update?.height).toBeUndefined();

    const foreign = yield* callHtmlTool("html_render_update", {
      renderId: renderId.replace(/^[^-]+/, "other"),
      html: "<p>v2</p>",
    });
    expect(declaredFailure(foreign)).toMatchObject({ code: "invalid_request" });
    // A later version is this thread's attachment too, but not a page.
    const ofVersion = yield* callHtmlTool("html_render_update", {
      renderId: update!.attachmentId,
      html: "<p>v3</p>",
    });
    expect(declaredFailure(ofVersion)).toMatchObject({ code: "invalid_request" });
  }).pipe(Effect.provide(layerHtmlToolkit)),
);

it.effect("indexes each version and keeps the title an update leaves out", () => {
  const record: HtmlToolkitRecord = { dispatched: [], indexed: [] };
  return Effect.gen(function* () {
    const first = yield* callHtmlTool("html_render", {
      html: "<p>v1</p>",
      title: "Quiz",
      height: 240,
    });
    const renderId = htmlRenderFromToolItem({
      toolName: "t3-code.html_render",
      output: first.structuredContent,
    })!.attachmentId;
    const second = yield* callHtmlTool("html_render_update", { renderId, html: "<p>v2</p>" });
    yield* callHtmlTool("html_render_update", { renderId, html: "<p>v3</p>", title: "Quiz 3" });
    const secondId = htmlRenderUpdateFromToolItem({
      toolName: "t3-code.html_render_update",
      output: second.structuredContent,
    })!.attachmentId;

    expect(record.indexed).toEqual([
      { threadId, attachmentId: renderId, renderId: undefined, title: "Quiz" },
      { threadId, attachmentId: secondId, renderId, title: undefined },
      { threadId, attachmentId: expect.any(String), renderId, title: "Quiz 3" },
    ]);
  }).pipe(Effect.provide(makeLayerHtmlToolkit(record)));
});

it.effect("publishes each page with a headline as the next version of the front page", () => {
  const record: HtmlToolkitRecord = { dispatched: [], indexed: [] };
  return Effect.gen(function* () {
    const show = (args: Record<string, unknown>) =>
      callHtmlTool("html_render", { html: "<p>x</p>", title: "Status", height: 240, ...args }).pipe(
        Effect.map((result) => ({
          toolName: "t3-code.html_render",
          output: result.structuredContent,
        })),
      );
    const first = yield* show({ headline: "Two changes wait\n for your yes." });
    const renderId = htmlRenderFromToolItem(first)!.attachmentId;
    const chart = yield* show({});
    const next = yield* show({ headline: "All done." });

    expect(htmlRenderFromToolItem(chart)?.attachmentId).not.toBe(renderId);
    // Clients join it to the page's row as they do an update.
    expect(htmlRenderFromToolItem(next)).toBeUndefined();
    const update = htmlRenderUpdateFromToolItem(next);
    expect(update).toMatchObject({ renderId, title: "Status" });
    expect(update?.attachmentId).not.toBe(renderId);
    expect(record.dispatched).toMatchObject([
      { renderId, attachmentId: renderId, headline: "Two changes wait for your yes." },
      { renderId: htmlRenderFromToolItem(chart)!.attachmentId },
      { renderId, attachmentId: update?.attachmentId, headline: "All done." },
    ]);
    // A provider that loses the result gets the version back, not a page of its own.
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    yield* sessions.takeHtmlRender(threadId, { html: "<p>x</p>", title: "Status", height: 240 });
    yield* sessions.takeHtmlRender(threadId, { html: "<p>x</p>", title: "Status", height: 240 });
    expect(
      yield* sessions.takeHtmlRender(threadId, { html: "<p>x</p>", title: "Status", height: 240 }),
    ).toMatchObject({ attachmentId: update?.attachmentId, renderId });
  }).pipe(Effect.provide(makeLayerHtmlToolkit(record)));
});

it.effect("keeps one front page when its first two versions are published at the same time", () => {
  const record: HtmlToolkitRecord = { dispatched: [], indexed: [] };
  return Effect.gen(function* () {
    const show = (headline: string) =>
      callHtmlTool("html_render", { html: "<p>x</p>", title: "Status", height: 240, headline });
    yield* Effect.all([show("Two changes wait."), show("One change waits.")], {
      concurrency: "unbounded",
    });
    const [first, second] = record.indexed;
    expect(first?.renderId).toBeUndefined();
    expect(second?.renderId).toBe(first?.attachmentId);
  }).pipe(Effect.provide(makeLayerHtmlToolkit(record)));
});

it.effect("tells the agent which of a page's live parts will show nothing", () =>
  Effect.gen(function* () {
    const message = (html: string) =>
      callHtmlTool("html_render", { html, title: "Status", height: 240 }).pipe(
        Effect.map((result) => String((result.structuredContent as { message: string }).message)),
      );
    const works = yield* message("<t3-status></t3-status><t3-decided>Merged it</t3-decided>");
    expect(works).not.toContain("show nothing");
    const broken = yield* message('<t3-ask id="ask-1"></t3-ask><t3-poll></t3-poll>');
    expect(broken).toContain('<t3-ask id="ask-1"> names no open ask');
    expect(broken).toContain("<t3-poll> does not exist");
  }).pipe(Effect.provide(layerHtmlToolkit)),
);

it.effect("raises no new ask beside a placed one, and keeps the ask the page already has", () => {
  const placed = '<t3-ask id="declared:folder"></t3-ask>';
  const record = {
    dispatched: [] as Array<OrchestrationV2ServerCommand>,
    indexed: [],
    openAsks: [
      {
        id: ThreadAskId.make("declared:folder"),
        source: { type: "turn_end", runId: RunId.make("mcp-core-run") },
        text: "Which folder?",
        raisedAt: "2026-12-25T18:40:00.000Z",
      },
    ] as NonNullable<OrchestrationV2ThreadShell["openAsks"]>[number][],
  } satisfies HtmlToolkitRecord;
  return Effect.gen(function* () {
    const update = (renderId: string, html: string, ask: string) =>
      callHtmlTool("html_render_update", { renderId, html, ask }).pipe(
        Effect.map((result) => String((result.structuredContent as { message: string }).message)),
      );
    const layouts = "Pick one of the 3 layouts";
    const first = yield* callHtmlTool("html_render", {
      html: "<form>three layouts</form>",
      title: "Status",
      height: 240,
      ask: layouts,
    });
    const renderId = htmlRenderFromToolItem({
      toolName: "t3-code.html_render",
      output: first.structuredContent,
    })!.attachmentId;
    record.openAsks.push({
      id: ThreadAskId.make("page:layouts"),
      source: { type: "page", renderId: HtmlRenderId.make(renderId) },
      text: layouts,
      raisedAt: "2026-12-25T18:41:00.000Z",
    });

    const kept = yield* update(renderId, `${placed}<form>three layouts</form>`, layouts);
    const dropped = yield* update(renderId, placed, "Pick a folder");
    const alone = yield* update(renderId, "<p>Which folder?</p>", "Pick a folder");
    expect(record.dispatched).toMatchObject([
      { ask: layouts },
      { ask: layouts },
      { ask: "" },
      { ask: "Pick a folder" },
    ]);
    const notice = "T3 did not raise `ask`";
    expect([kept, dropped, alone].map((message) => message.includes(notice))).toEqual([
      false,
      true,
      false,
    ]);
    expect(dropped).toContain("The question this page asked before is withdrawn.");
  }).pipe(Effect.provide(makeLayerHtmlToolkit(record)));
});

it.effect("lists each version before it records the version's ask", () => {
  const record: HtmlToolkitRecord = { dispatched: [], indexed: [], indexedAtDispatch: [] };
  return Effect.gen(function* () {
    const shown = yield* callHtmlTool("html_render", {
      html: "<p>Release</p>",
      title: "Release",
      height: 240,
      ask: "Approve the npm release?",
    });
    const renderId = htmlRenderFromToolItem({
      toolName: "t3-code.html_render",
      output: shown.structuredContent,
    })!.attachmentId;
    yield* callHtmlTool("html_render_update", { renderId, html: "<p>2</p>", ask: "" });
    // Readers pair a version only with the line its ask recorded, so a version listed before its
    // ask commits shows no decision until it does: each ask went out after its version's row.
    expect(record.indexedAtDispatch).toEqual([1, 2]);
    expect(record.indexed.map((page) => page.renderId)).toEqual([undefined, renderId]);
  }).pipe(Effect.provide(makeLayerHtmlToolkit(record)));
});

it.effect("records each version's ask as the tool call passed it, whatever the provider", () => {
  // OpenCode's code mode wraps the call in code, but the code calls this tool with the same
  // arguments, so the handler reads `ask` from the call itself.
  const record: HtmlToolkitRecord = { dispatched: [], indexed: [] };
  return Effect.gen(function* () {
    const shown = yield* callHtmlTool("html_render", {
      html: "<p>Layouts</p>",
      title: "Layouts",
      height: 240,
      ask: "  Pick one of\n3 layouts ",
    });
    const renderId = htmlRenderFromToolItem({
      toolName: "t3-code.html_render",
      output: shown.structuredContent,
    })!.attachmentId;
    yield* callHtmlTool("html_render_update", {
      renderId,
      html: "<p>2</p>",
      ask: "x".repeat(130),
    });
    // Leaving the ask out keeps it; a blank one withdraws it.
    yield* callHtmlTool("html_render_update", { renderId, html: "<p>3</p>" });
    yield* callHtmlTool("html_render_update", { renderId, html: "<p>4</p>", ask: " " });

    const run = { runId: RunId.make("mcp-core-run") };
    expect(record.dispatched).toEqual([
      expect.objectContaining({
        type: "thread.ask.page-version",
        threadId,
        renderId,
        attachmentId: renderId,
        ask: "Pick one of 3 layouts",
        ...run,
      }),
      expect.objectContaining({ renderId, ask: `${"x".repeat(119)}…`, ...run }),
      expect.not.objectContaining({ ask: expect.anything() }),
      expect.objectContaining({ renderId, ask: "" }),
    ]);
    expect(record.dispatched.map((command) => command.type)).toEqual(
      Array(4).fill("thread.ask.page-version"),
    );
  }).pipe(Effect.provide(makeLayerHtmlToolkit(record)));
});

it.effect("returns an error when a version's ask could not be recorded", () => {
  // The listed version shows no decision (readers pair only what its ask recorded); the agent
  // gets the error and publishes again, and no provider recovers the failed call's page.
  const record: HtmlToolkitRecord = { dispatched: [], indexed: [], refuseDispatch: true };
  return Effect.gen(function* () {
    const page = { html: "<p>Release</p>", title: "Release", height: 240 };
    const result = yield* callHtmlTool("html_render", { ...page, ask: "Approve the release?" });
    expect(result.isError).toBe(true);
    expect(
      htmlRenderFromToolItem({ toolName: "t3-code.html_render", output: result.content }),
    ).toBeUndefined();
    expect(record.indexed).toHaveLength(1);
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    expect(yield* sessions.takeHtmlRender(threadId, page)).toBeUndefined();
  }).pipe(Effect.provide(makeLayerHtmlToolkit(record)));
});

it.effect("commits each version's index row and ask in turn, under the page's lock", () => {
  // S55: one update's index write waits while another update of the same page arrives.
  const gate = Deferred.makeUnsafe<void>();
  const indexing = Deferred.makeUnsafe<void>();
  const askedC = Deferred.makeUnsafe<void>();
  const contended = Deferred.makeUnsafe<void>();
  const record: HtmlToolkitRecord = {
    dispatched: [],
    indexed: [],
    log: [],
    indexGates: [],
    asked: [],
    contended,
    indexing,
  };
  const versionOf = (result: { readonly structuredContent?: unknown }) =>
    htmlRenderUpdateFromToolItem({
      toolName: "t3-code.html_render_update",
      output: result.structuredContent,
    })!.attachmentId;
  return Effect.gen(function* () {
    const shown = yield* callHtmlTool("html_render", {
      html: "<p>A</p>",
      title: "Choices",
      height: 240,
      ask: "Pick A?",
    });
    const renderId = htmlRenderFromToolItem({
      toolName: "t3-code.html_render",
      output: shown.structuredContent,
    })!.attachmentId;
    record.log!.length = 0;
    record.indexGates!.push(gate);
    const first = yield* Effect.forkChild(
      callHtmlTool("html_render_update", { renderId, html: "<p>B</p>", ask: "Pick B?" }),
    );
    yield* Deferred.await(indexing);
    // B's ask waits behind its index write, so the next ask to go out is C's, or B's once B
    // finishes.
    record.asked!.push(askedC);
    const second = yield* Effect.forkChild(
      callHtmlTool("html_render_update", { renderId, html: "<p>C</p>", ask: "Pick C?" }),
    );
    // The second update either waits for the page or, unlocked, commits its version now.
    yield* Effect.race(Deferred.await(contended), Deferred.await(askedC));
    yield* Deferred.succeed(gate, undefined);
    const b = versionOf(yield* Fiber.join(first));
    const c = versionOf(yield* Fiber.join(second));

    expect(record.log).toEqual([`index:${b}`, `ask:${b}`, `index:${c}`, `ask:${c}`]);
  }).pipe(Effect.provide(makeLayerHtmlToolkit(record)));
});

it.effect("captures send_to_user results for providers that drop MCP outputs", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
    const draft = "### Status\n\nAll checks passed.";
    const result = yield* server
      .callTool({ name: "send_to_user", arguments: { message: draft } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).not.toBe(true);
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: draft })).toEqual(
      { sentMessage: draft },
    );
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: draft })).toBe(
      undefined,
    );

    const invalid = yield* server
      .callTool({ name: "send_to_user", arguments: { message: "" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.flip,
      );
    expect(invalid).toMatchObject({ _tag: "InvalidParams" });
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: "" })).toEqual({
      isError: true,
    });
  }).pipe(
    Effect.provide(
      McpHttpServer.layerMessageToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(McpProviderSessions.layer),
        Layer.provide(
          layerCoreSupport({ seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)] }),
        ),
      ),
    ),
  ),
);

it.effect("ask_and_continue raises, changes and withdraws asks while the turn goes on", () => {
  const childThreadId = ThreadId.make("mcp-core-child");
  const child = McpToolAccessTestkit.liveThreadShell(childThreadId, {
    activeRunId: RunId.make("mcp-core-child-run"),
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const ask = (args: Record<string, unknown>, caller = threadId) =>
      server.callTool({ name: "ask_and_continue", arguments: args }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          thread: { ...scope.thread!, threadId: caller },
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    const raised = (result: McpSchema.CallToolResult) =>
      result.structuredContent as {
        readonly askId: string;
        readonly openAsks: ReadonlyArray<{ readonly askId: string; readonly text: string }>;
      };
    const stored = Effect.map(threads.getThreadRecords(threadId, []), ({ thread }) => thread.asks);

    const release = raised(
      yield* ask({
        ask: "Approve the\n release?",
        header: "Release",
        background: "Two PRs wait for it. Nothing ships until you answer.",
        options: [
          { label: "Ship it", description: "It goes out now.", recommended: true },
          { label: "Hold it", description: "I ask again tomorrow." },
        ],
      }),
    );
    expect(release.openAsks).toEqual([{ askId: release.askId, text: "Approve the release?" }]);
    expect(yield* stored).toMatchObject([
      {
        id: release.askId,
        source: { type: "turn_end", runId: "run:mcp-test" },
        header: "Release",
        options: ["Ship it", "Hold it"],
        choices: [
          {
            id: expect.stringMatching(/^\d+$/),
            label: "Ship it",
            description: "It goes out now.",
            recommended: true,
          },
          { label: "Hold it", description: "I ask again tomorrow." },
        ],
        why: "Two PRs wait for it. Nothing ships until you answer.",
        status: "open",
      },
    ]);
    const offered = (yield* stored)![0]!.choices!;
    const context = { header: "Short name", background: "Nothing changes until you answer." };
    const token = raised(yield* ask({ ...context, ask: "Rotate the token?" }));
    expect(token.openAsks.map(({ text }) => text)).toEqual([
      "Approve the release?",
      "Rotate the token?",
    ]);
    expect(raised(yield* ask({ ...context, ask: "Approve the release?" }))).toEqual({
      askId: release.askId,
      openAsks: token.openAsks,
    });

    const changed = raised(
      yield* ask({
        ...context,
        ask: "Release on Monday?",
        askId: release.askId,
        options: [
          { label: "Never", description: "The release is off." },
          { label: "Ship it", description: "It goes out on Monday." },
        ],
      }),
    );
    // An id stands for one label, so an answer on its way can't become another option's.
    const [never, shipIt] = (yield* stored)!.find(({ id }) => id === release.askId)!.choices!;
    expect(shipIt?.id).toBe(offered[0]?.id);
    expect(offered.map(({ id }) => id)).not.toContain(never?.id);
    expect(changed.openAsks.map(({ text }) => text)).toEqual([
      "Rotate the token?",
      "Release on Monday?",
    ]);
    const withdrawn = raised(yield* ask({ ask: "", askId: release.askId }));
    expect(withdrawn.openAsks).toEqual([{ askId: token.askId, text: "Rotate the token?" }]);

    // The answer's run has yet to start, so the tool shows the answer until its message arrives.
    const dataExport = raised(yield* ask({ ...context, ask: "Export the data?" }));
    const invoice = raised(yield* ask({ ...context, ask: "Send the invoice?" }));
    const reply = askRepliesMessage([
      {
        ask: { id: ThreadAskId.make(dataExport.askId), text: "Export the data?" },
        text: "Yes, as CSV",
      },
      {
        ask: { id: ThreadAskId.make(invoice.askId), text: "Send the invoice?" },
        text: "On Friday",
      },
    ]);
    const eventSink = yield* EventSink.EventSinkV2;
    const [asking] = (yield* threads.getThreadRecords(threadId, ["runs"])).runs;
    yield* eventSink.write({
      events: [
        runEvent("ask-run-completed", "run.updated", {
          ...asking!,
          status: "completed",
          completedAt: yield* DateTime.now,
        }),
      ],
    });
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("answer-export"),
      threadId,
      messageId: MessageId.make("answer-export"),
      ...reply,
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    expect(yield* ask({ ...context, ask: "Rotate the token?" })).toMatchObject({
      structuredContent: {
        openAsks: [{ askId: token.askId }],
        answeredAsks: [
          { askId: dataExport.askId, text: "Export the data?", answer: "Yes, as CSV" },
          { askId: invoice.askId, text: "Send the invoice?", answer: "On Friday" },
        ],
      },
    });

    yield* threads.dispatch({
      type: "thread.ask.dismiss",
      commandId: CommandId.make("dismiss-token"),
      threadId,
      askId: ThreadAskId.make(token.askId),
    });
    yield* threads.dispatch({
      type: "thread.ask.raise",
      commandId: CommandId.make("raise-page-ask"),
      threadId,
      askId: ThreadAskId.make("page-ask"),
      source: { type: "page", renderId: "layouts" },
      text: "Pick a layout?",
    });
    // The user answered both in one message: the agent closes a page's ask like its own.
    yield* threads.dispatch({
      type: "thread.ask.raise",
      commandId: CommandId.make("raise-quiz-ask"),
      threadId,
      askId: ThreadAskId.make("quiz-ask"),
      source: { type: "page", renderId: "quiz" },
      text: "Fill in the quiz?",
    });
    const color = raised(yield* ask({ ...context, ask: "Which color?" }));
    const closed = raised(yield* ask({ answered: ["quiz-ask", color.askId] }));
    expect(closed).toMatchObject({ openAsks: [{ askId: "page-ask" }] });
    expect(closed.askId).toBeUndefined();
    const problems = yield* Effect.forEach(
      [
        ask({ ...context, ask: "Release today?", askId: release.askId }),
        ask({ ask: "", askId: token.askId }),
        ask({ ...context, ask: "Release today?", askId: "no-such-ask" }),
        ask({ ask: "" }),
        ask({ ask: "Release today?", header: "Release", background: " " }),
        ask({ ask: "", askId: "page-ask" }),
        ask({ ask: "", askId: color.askId }),
        ask({ answered: ["page-ask", "no-such-ask"] }),
        ask({ ...context, ask: "Release now?", askId: "page-ask", answered: ["page-ask"] }),
        ask({}),
        ask({ ...context, ask: "Approve the export?" }, childThreadId),
      ],
      (call) => Effect.map(call, (result) => declaredFailure(result)?.message),
    );
    expect(problems).toEqual([
      expect.stringContaining("withdrawn already"),
      expect.stringContaining("The user skipped that ask"),
      expect.stringContaining("no ask with that id"),
      expect.stringContaining("Say in `ask` what you need"),
      expect.stringContaining("Add `header`, a short name for the question, and `background`"),
      expect.stringContaining("only change or withdraw an ask it raised"),
      expect.stringContaining("You closed that ask as answered already"),
      expect.stringContaining("Nothing changed"),
      expect.stringContaining("either `answered` or changed"),
      expect.stringContaining("or `answered` with the ids"),
      expect.stringContaining("report to the parent thread"),
    ]);
    expect((yield* stored)?.map(({ status }) => status)).toEqual([
      "dismissed",
      "withdrawn",
      "answered",
      "answered",
      "open",
      "answered",
      "answered",
    ]);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerMessageToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(McpProviderSessions.layer),
        Layer.provideMerge(
          layerCoreSupport({
            // Only starting the answer's run reads it.
            adapterRegistry: ProviderAdapterRegistry.layerSingle({
              instanceId: ProviderInstanceId.make("codex"),
              driver: ProviderDriverKind.make("codex"),
              getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
              planSelectionTransition: () =>
                Effect.succeed({ type: "apply_on_next_turn" as const }),
              openSession: () => Effect.die("No provider process needed"),
            }),
            seedThreads: [
              McpToolAccessTestkit.liveThreadShell(threadId),
              {
                ...child,
                lineage: {
                  rootThreadId: threadId,
                  parentThreadId: threadId,
                  relationshipToParent: "subagent",
                },
              },
            ],
          }),
        ),
      ),
    ),
  );
});

it.effect("rejects an unknown organize target instead of archiving the calling thread", () => {
  const dispatched: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const outcome = yield* server
      .callTool({
        name: "t3_thread_organize",
        arguments: { action: "archive", threadIds: ["other-thread"] },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.result,
      );
    expect(dispatched).toEqual([]);
    expect(outcome).toMatchObject({
      _tag: "Failure",
      failure: { message: expect.stringContaining('Unknown argument "threadIds"') },
    });
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("snoozes a thread indefinitely when an agent gives no wake time", () => {
  const dispatched: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "snooze" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.content).toEqual([
      { type: "text", text: expect.not.stringContaining("snooze requires snoozedUntil") },
    ]);
    expect(dispatched).toMatchObject([
      { type: "thread.snooze", snoozedUntil: "9999-12-31T23:59:59.000Z" },
    ]);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("keeps unexpected handler defects private through the production registration", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "pin" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toEqual([
      { type: "text", text: "Tool execution failed due to an internal server error." },
    ]);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        wrapThreads: () => ({
          getThreadShell: () => Effect.die(new Error("private-storage-path")),
        }),
      }),
    ),
  ),
);

it("keeps MCP preference output allowlisted and Unicode-bounded", () => {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    privateCredential: "must-not-escape",
    sourceControlWritingStyle: {
      ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
      customInstructions: "🙂".repeat(4001),
    },
  };
  const result = EnvironmentHandlers.preferences(settings);
  expect(result).not.toHaveProperty("privateCredential");
  expect(result).not.toHaveProperty("providers");
  expect(result.sourceControlWritingStyle).toMatchObject({
    customInstructions: "🙂".repeat(4000),
    truncated: true,
  });
});

it.effect("resolves reused attachment references from stored metadata", () =>
  Effect.gen(function* () {
    const stored = ChatImageAttachment.make({
      type: "image",
      id: "owned-image",
      name: "original.png",
      mimeType: "image/png",
      sizeBytes: 12,
      source: {
        kind: "snap-shot",
        capturedAt: "2026-09-10T00:00:00.000Z",
        appName: "Terminal",
        windowTitle: "Test",
        accessibility: { format: "flat-text", text: "Stored context", truncated: false },
      },
    });
    const forged = yield* decodeMcpAttachmentInput({
      type: "image",
      id: stored.id,
      name: "changed.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 99,
    });
    const result = yield* AttachmentHandlers.resolveAttachmentReferences([forged], [stored]);
    expect(result).toEqual([stored]);
    const failure = yield* AttachmentHandlers.resolveAttachmentReferences(
      [{ ...forged, id: "other-image" }],
      [stored],
    ).pipe(Effect.flip);
    expect(failure.code).toBe("invalid_request");
  }),
);

it.effect(
  "a client caller targets any thread within its ceiling and cannot act as a thread",
  () => {
    const otherThreadId = ThreadId.make("other-project-thread");
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = (
        name: string,
        args: Record<string, unknown>,
        invocation: McpInvocationContext.McpInvocationScope,
      ) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

      const untargeted = yield* call("t3_thread_organize", { action: "pin" }, clientScope("auto"));
      expect(declaredFailure(untargeted)).toMatchObject({ code: "target_required" });

      const pinned = yield* call(
        "t3_thread_organize",
        { action: "pin", threadId: otherThreadId },
        clientScope("auto"),
      );
      expect(pinned.isError).toBe(false);
      expect(pinned.structuredContent).toMatchObject({ sequence: expect.any(Number) });

      const aboveCeiling = yield* call(
        "t3_thread_organize",
        { action: "pin", threadId: otherThreadId },
        clientScope("approval-required"),
      );
      expect(declaredFailure(aboveCeiling)).toMatchObject({
        code: "runtime_mode_escalation_denied",
      });

      const forked = yield* call(
        "t3_thread_transfer",
        { action: "fork", sourcePoint: { type: "latest_stable" } },
        clientScope("auto"),
      );
      expect(declaredFailure(forked)).toMatchObject({ code: "target_required" });
    }).pipe(
      Effect.provide(
        layerThreadServer({
          seedThreads: [
            {
              ...McpToolAccessTestkit.liveThreadShell(otherThreadId, { runtimeMode: "auto" }),
              projectId: ProjectId.make("other-project"),
            },
          ],
        }),
      ),
    );
  },
);

it.effect("a read-only client reads threads and is refused every write before it runs", () => {
  const otherThreadId = ThreadId.make("other-project-thread");
  const dispatched: Array<string> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            clientScope("read-only"),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    const configuration = yield* call("t3_thread_configure", {
      threadId: otherThreadId,
    });
    expect(configuration.isError).toBe(false);
    expect(configuration.structuredContent).toMatchObject({ runtimeMode: "auto" });

    const pinned = yield* call("t3_thread_organize", {
      action: "pin",
      threadId: otherThreadId,
    });
    expect(declaredFailure(pinned)).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);

    const configure = yield* call("t3_thread_configure", {
      threadId: otherThreadId,
      modelSelection: { instanceId: "codex", model: "gpt-5" },
    });
    expect(declaredFailure(configure)).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [
          {
            ...McpToolAccessTestkit.liveThreadShell(otherThreadId, { runtimeMode: "auto" }),
            projectId: ProjectId.make("other-project"),
          },
        ],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.type);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("only a full-access client may change a thread's own agent mode", () => {
  const agentThreadId = ThreadId.make("agent-thread");
  const picks: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const configure = (access: "approval-required" | "full-access", mode: string) =>
      server
        .callTool({
          name: "t3_thread_configure",
          arguments: {
            threadId: agentThreadId,
            modelSelection: {
              instanceId: "acp-agent",
              model: "default",
              options: [{ id: "_t3/session-mode", value: mode }],
            },
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope(access)),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    expect(declaredFailure(yield* configure("approval-required", "yolo"))).toMatchObject({
      code: "runtime_mode_escalation_denied",
    });
    expect(picks).toEqual([]);

    // The mode the thread already runs in can be sent again.
    expect((yield* configure("approval-required", "ask")).isError).toBe(false);
    expect((yield* configure("full-access", "yolo")).isError).toBe(false);
    expect(picks).toHaveLength(2);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [
          {
            ...McpToolAccessTestkit.liveThreadShell(agentThreadId, {
              runtimeMode: "approval-required",
              interactionMode: "default",
              activeRunId: null,
            }),
            projectId: ProjectId.make("project"),
            providerInstanceId: ProviderInstanceId.make("acp-agent"),
            modelSelection: {
              instanceId: ProviderInstanceId.make("acp-agent"),
              model: "default",
              options: [{ id: "_t3/session-mode", value: "ask" }],
            },
          },
        ],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            "modelSelection" in command
              ? Effect.sync(() => {
                  picks.push(command.modelSelection);
                  return { sequence: 7, storedEvents: [] };
                })
              : real.dispatch(command),
        }),
      }),
    ),
  );
});

it.effect("hides act-as-caller tools from a client caller", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const error = yield* server
      .callTool({
        name: "delegate_task",
        arguments: { task: "Review", mode: "async" },
      })
      .pipe(
        Effect.flip,
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(error.message).toContain("Tool 'delegate_task' not found");
  }).pipe(Effect.provide(layerOrchestratorServer())),
);

function scheduledTask(id: string, runtimeMode: "auto" | "full-access"): ScheduledTask {
  return {
    id: ScheduledTaskId.make(id),
    title: id,
    prompt: "Check the build",
    enabled: true,
    projectId: ProjectId.make("project-a"),
    threadId: null,
    sendMode: "queue",
    schedule: { type: "interval", everyMs: 3_600_000 },
    workspaceStrategy: {
      type: "worktree",
      baseRef: GitRefName.make("main"),
      startFromOrigin: true,
    },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode,
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    nextRunAt: null,
    lastRunStatus: "never",
    lastRunAt: null,
    lastRunError: null,
    runCount: 0,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
}

it.effect("a caller cannot rewrite a scheduled task that runs above its own modes", () => {
  const upserts: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const update = yield* call("schedule_task", {
      scheduledTaskId: "task-full-access",
      prompt: "Run something else",
    });
    expect(declaredFailure(update)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    const remove = yield* call("delete_scheduled_task", { scheduledTaskId: "task-full-access" });
    expect(declaredFailure(remove)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    const allowed = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      enabled: false,
    });
    expect(allowed.isError).toBe(false);
    const fresh = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      freshSession: true,
    });
    expect(fresh.structuredContent).toMatchObject({ freshSession: true });
    const steering = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      sendMode: "auto",
    });
    // Stored for when the task binds a thread; a new thread per run has no turn to steer.
    expect(upserts.at(-1)).toMatchObject({ sendMode: "auto" });
    expect(steering.structuredContent).toMatchObject({ sendMode: "queue" });
    const incomplete = yield* call("schedule_task", { prompt: "Run nightly" });
    expect(declaredFailure(incomplete)).toMatchObject({ code: "invalid_request" });
  }).pipe(
    Effect.provide(
      layerOrchestratorServer({
        wrapScheduledTasks: () => ({
          list: () =>
            Effect.succeed({
              tasks: [
                scheduledTask("task-full-access", "full-access"),
                scheduledTask("task-auto", "auto"),
              ],
            }),
          upsert: (input) =>
            Effect.sync(() => {
              upserts.push(input);
              const base = scheduledTask(input.id ?? "task-auto", "auto");
              return {
                task: {
                  ...base,
                  ...(input.title === undefined ? {} : { title: input.title }),
                  ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
                  ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
                  ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
                  ...(input.threadMode === undefined ? {} : { threadMode: input.threadMode }),
                  ...(input.sendMode === undefined ? {} : { sendMode: input.sendMode }),
                  ...(input.workspaceStrategy === undefined
                    ? {}
                    : { workspaceStrategy: input.workspaceStrategy }),
                  ...(input.modelSelection === undefined
                    ? {}
                    : { modelSelection: input.modelSelection }),
                  ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
                  ...(input.interactionMode === undefined
                    ? {}
                    : { interactionMode: input.interactionMode }),
                },
              };
            }),
        }),
      }),
    ),
  );
});

it.effect.each([
  { toolName: "t3_thread_interrupt", args: {} },
  { toolName: "t3_thread_force_stop", args: { runId: "run:active" } },
  { toolName: "t3_workflow_stop", args: { subagentId: "workflow-coordinator" } },
])(
  "a caller cannot use $toolName on a thread that runs above its own modes",
  ({ toolName, args }) => {
    const targetThreadId = ThreadId.make("full-access-thread");
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const result = yield* server
        .callTool({
          name: toolName,
          arguments: {
            threadId: targetThreadId,
            ...args,
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(declaredFailure(result)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    }).pipe(
      Effect.provide(
        layerOrchestratorServer({
          seedThreads: [
            {
              ...McpToolAccessTestkit.liveThreadShell(targetThreadId, {
                runtimeMode: "full-access",
                interactionMode: "default",
                activeRunId: null,
              }),
              projectId: ProjectId.make("project-a"),
            },
          ],
          wrapThreads: () => ({
            stopWorkflow: () => Effect.die("workflow stop must not dispatch above the ceiling"),
            interruptThread: () => Effect.die("interrupt must not dispatch above the ceiling"),
            forceStopThread: () => Effect.die("force stop must not dispatch above the ceiling"),
          }),
        }),
      ),
    );
  },
);

it.effect(
  "t3_background_wait marks work from a turn Claude started before T3 started its run and reports unmatched tasks as task_not_found",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const callWait = (taskIds: ReadonlyArray<string>) =>
        server.callTool({ name: "t3_background_wait", arguments: { taskIds } }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            capabilities: new Set<McpInvocationContext.McpCapability>([
              "orchestration",
              "background-wait",
            ]),
          }),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      const result = yield* callWait(["checks"]);
      expect(result.structuredContent).toEqual({ matched: ["checks"], unmatched: [] });
      const analytics: { code?: string } = {};
      const missing = yield* callWait(["missing"]).pipe(
        Effect.provideService(ToolFailures.ToolCallFailure, analytics),
      );
      expect(declaredFailure(missing)).toMatchObject({ code: "task_not_found" });
      expect(analytics.code).toBe("task_not_found");
      const finished = yield* callWait(["finished"]).pipe(
        Effect.provideService(ToolFailures.ToolCallFailure, analytics),
      );
      // The agent reads the same failure either way; only analytics tells the two apart.
      expect(declaredFailure(finished)).toEqual(declaredFailure(missing));
      expect(analytics.code).toBe("task_not_found_finished");
    }).pipe(
      Effect.provide(
        layerOrchestratorServer({
          seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
          wrapThreads: () => ({
            awaitBackgroundTasks: ({ threadId, taskIds }) =>
              taskIds.includes("checks")
                ? Effect.succeed({ matched: taskIds, unmatched: [] })
                : Effect.fail(
                    new ThreadManagement.ThreadManagementBackgroundWaitError({
                      threadId,
                      reason: "unmatched",
                      ...(taskIds.includes("finished")
                        ? { unmatchedKind: "finished" as const }
                        : {}),
                    }),
                  ),
          }),
        }),
      ),
    ),
);

it.effect("discovers workflow stop targets and requires orchestration capability", () => {
  const workflowThreadId = ThreadId.make("workflow-parent");
  const shell = McpToolAccessTestkit.liveThreadShell(workflowThreadId);
  const subagentId = NodeId.make("workflow-coordinator");
  const itemId = TurnItemId.make("workflow-coordinator-activity");
  const row: OrchestrationV2ProjectedTurnItem = {
    position: 0,
    visibility: "local",
    sourceThreadId: workflowThreadId,
    sourceItemId: itemId,
    item: makeTurnItem(workflowThreadId, itemId, shell.updatedAt, {
      type: "subagent",
      runId: shell.activeRunId,
      nodeId: subagentId,
      ordinal: 0,
      status: "running",
      title: "Workflow: checkout review",
      startedAt: shell.createdAt,
      subagentId,
      origin: "provider_native",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      childThreadId: ThreadId.make("workflow-child"),
      prompt: "Review checkout",
      result: null,
    }),
  };
  const stopped: Array<{ readonly threadId: ThreadId; readonly subagentId: string }> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const callerScope = clientScope("full-access");
    const read = yield* server
      .callTool({
        name: "t3_thread_read",
        arguments: { threadId: workflowThreadId, view: "activity" },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, callerScope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(read.isError).toBe(false);
    const result = yield* decodeThreadReadResult(read.structuredContent);
    expect(result.items[0]?.subagentId).toBe(subagentId);
    const call = (invocation: McpInvocationContext.McpInvocationScope) =>
      server
        .callTool({
          name: "t3_workflow_stop",
          arguments: { threadId: workflowThreadId, subagentId: result.items[0]?.subagentId },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const denied = yield* call({ ...callerScope, capabilities: new Set(["worktree"]) });
    expect(declaredFailure(denied)).toMatchObject({ code: "capability_denied" });
    expect(stopped).toEqual([]);
    const allowed = yield* call(callerScope);
    expect(allowed.isError).toBe(false);
    expect(stopped).toEqual([{ threadId: "workflow-parent", subagentId: "workflow-coordinator" }]);
  }).pipe(
    Effect.provide(
      layerOrchestratorServer({
        seedThreads: [shell],
        wrapThreads: () => ({
          getRunCount: () => Effect.succeed(1),
          getTimelinePage: () =>
            Effect.succeed({ items: [row], totalItems: 1, hasMore: false, hasEarlier: false }),
          stopWorkflow: (input) =>
            Effect.sync(() => {
              stopped.push(input);
            }),
        }),
      }),
    ),
  );
});

it.effect("only the caller that prepared a pending upload can discard it", () => {
  const otherThreadId = ThreadId.make("other-thread");
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (
      name: string,
      args: Record<string, unknown>,
      invocation: McpInvocationContext.McpInvocationScope,
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const prepared = yield* call(
      "t3_attachment_prepare_upload",
      { upload: { name: "shot.png", mimeType: "image/png", sizeBytes: 4 } },
      scope,
    );
    const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
    const otherThread = {
      ...scope,
      requestNamespace: "other-session",
      thread: { ...scope.thread!, threadId: otherThreadId },
    };

    const refused = yield* call("t3_attachment_discard", { attachmentId }, otherThread);
    expect(declaredFailure(refused)).toMatchObject({ code: "invalid_request" });

    yield* TestClock.adjust(24 * 60 * 60 * 1000 + 5 * 60_000);
    yield* call(
      "t3_attachment_prepare_upload",
      { upload: { name: "later.png", mimeType: "image/png", sizeBytes: 4 } },
      scope,
    );

    const discarded = yield* call(
      "t3_attachment_discard",
      { attachmentId },
      { ...scope, requestNamespace: "mcp-core-session-2" },
    );
    expect(discarded.isError).toBe(false);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(AssetSigner.layer),
        Layer.provide(
          layerCoreSupport({
            prefix: "t3-mcp-attachment-",
            seedThreads: [
              McpToolAccessTestkit.liveThreadShell(threadId, {
                activeRunId: RunId.make("run:mcp-core-attachment-1"),
              }),
              McpToolAccessTestkit.liveThreadShell(otherThreadId, {
                activeRunId: RunId.make("run:mcp-core-attachment-2"),
              }),
            ],
          }),
        ),
      ),
    ),
  );
});

it.effect("replays an attachment send after the client loses the reply", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const call = (
      name: string,
      args: Record<string, unknown>,
      invocation = clientScope("full-access"),
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const upload = { type: "image", name: "shot.png", mimeType: "image/png", sizeBytes: 4 };
    const prepared = yield* call("t3_attachment_prepare_upload", { upload });
    const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
    yield* fs.writeFile(path.join(config.attachmentsDir, `${attachmentId}.png`), new Uint8Array(4));
    const input = {
      threadId,
      clientRequestId: "lost-reply",
      message: "Check this",
      attachments: [{ ...upload, id: attachmentId }],
    };
    const send = (args: Record<string, unknown>, caller = clientScope("full-access")) =>
      call("t3_thread_send_attachments", args, caller);
    const [original, concurrent] = yield* Effect.all([send(input), send(input)], {
      concurrency: 2,
    });
    expect(original.isError).toBe(false);
    expect(concurrent.structuredContent).toEqual(original.structuredContent);
    expect((yield* call("t3_attachment_discard", { attachmentId })).isError).toBe(false);

    const retry = yield* send(input);
    expect(retry.structuredContent).toEqual(original.structuredContent);
    expect(declaredFailure(yield* send(input, clientScope("approval-required")))).toMatchObject({
      code: "runtime_mode_escalation_denied",
    });
    expect(declaredFailure(yield* send({ ...input, message: "Different" }))).toMatchObject({
      code: "invalid_request",
    });
    expect(
      declaredFailure(
        yield* send({
          ...input,
          attachments: [{ ...upload, id: attachmentId, name: "other.png" }],
        }),
      ),
    ).toMatchObject({ code: "invalid_request" });
    const records = yield* threads.getThreadRecords(threadId, ["messages", "runs"]);
    expect(records.messages).toHaveLength(1);
    expect(records.runs).toHaveLength(1);
    expect(retry.structuredContent).toMatchObject({
      threadId,
      messageId: records.messages[0]!.id,
      runId: records.runs[0]!.id,
    });
    expect(yield* fs.readDirectory(config.attachmentsDir)).toHaveLength(1);

    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* worker.drain();
    expect(turns).toHaveLength(1);
    expect(turns[0]!.turn).toMatchObject({
      runId: records.runs[0]!.id,
      message: {
        messageId: records.messages[0]!.id,
        attachments: records.messages[0]!.attachments,
      },
    });

    const fresh = {
      threadId,
      message: input.message,
      attachments: records.messages[0]!.attachments,
    };
    const other = clientScope("full-access", "other");
    expect((yield* send({ ...fresh, clientRequestId: input.clientRequestId }, other)).isError).toBe(
      false,
    );
    expect((yield* send({ ...fresh, clientRequestId: "next" })).isError).toBe(false);
    expect((yield* send(fresh)).isError).toBe(false);
    expect((yield* send(fresh)).isError).toBe(false);
    const after = yield* threads.getThreadRecords(threadId, ["messages"]);
    expect(after.messages.filter((message) => message.createdBy === "agent")).toHaveLength(5);

    // A send dispatch rejected replays that rejection on a retry with the same key.
    const quote = `[Assistant quote](${formatAssistantCitationHref({
      version: 1,
      environmentId,
      threadId,
      messageId: MessageId.make("mcp-core-quoted"),
      text: "quoted",
      start: 0,
      end: 6,
      prefix: "",
      suffix: "",
    })})`;
    const tooLongPrepared = yield* call("t3_attachment_prepare_upload", { upload });
    const tooLongId = (tooLongPrepared.structuredContent as { readonly attachmentId: string })
      .attachmentId;
    yield* fs.writeFile(path.join(config.attachmentsDir, `${tooLongId}.png`), new Uint8Array(4));
    const tooLong = {
      threadId,
      clientRequestId: "too-long",
      message: quote + "x".repeat(120_000 - quote.length),
      attachments: [{ ...upload, id: tooLongId }],
    };
    const rejected = declaredFailure(yield* send(tooLong));
    expect(rejected).toMatchObject({
      code: "orchestration_error",
      message: expect.stringContaining("after expanding quotes"),
    });
    expect(declaredFailure(yield* send(tooLong))).toEqual(rejected);
    expect((yield* call("t3_attachment_discard", { attachmentId: tooLongId })).isError).toBe(false);
    expect(declaredFailure(yield* send(tooLong))).toEqual(rejected);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(AssetSigner.layer),
        Layer.provideMerge(
          layerCoreSupport({
            seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
            adapterRegistry: ProviderAdapterRegistry.layerSingle(
              McpToolkitSupport.makeScriptedProviderAdapter({
                instanceId: ProviderInstanceId.make("codex"),
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5",
                cwd: process.cwd(),
                capabilities: CodexProviderCapabilities,
                turns,
              }),
            ),
          }),
        ),
      ),
    ),
  );
});

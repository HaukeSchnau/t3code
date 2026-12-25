import { CommandId, OrchestratorMcpFailure, type ThreadId } from "@t3tools/contracts";
import { htmlRenderAskText } from "@t3tools/shared/htmlRender";
import { htmlRenderPartProblems, htmlRenderPlacesAsk } from "@t3tools/shared/htmlRenderParts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import { attachmentBelongsToThread } from "../../../attachmentStore.ts";
import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as HtmlRenderIndex from "../../../htmlRender/HtmlRenderIndex.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { threadManagementFailure } from "../../OrchestratorMcpService.ts";
import { loadCaller } from "../../threadAccess.ts";
import { HtmlPreviewToolkit, HtmlRenderToolkit, type HtmlToolkit } from "./tools.ts";

const INVALID_PAGE_ERRORS = new Set([
  "HtmlRenderFileError",
  "HtmlRenderFileNotFoundError",
  "HtmlRenderFileTooLargeError",
  "HtmlRenderImagesNotFoundError",
  "HtmlRenderImageTooLargeError",
  "HtmlRenderPageTooLargeError",
  "HtmlRenderViewportHeightError",
]);

const toFailure = (error: { readonly _tag: string; readonly message: string }) =>
  new OrchestratorMcpFailure({
    code:
      error._tag === "HtmlRenderLocalImagesDeniedError"
        ? "capability_denied"
        : INVALID_PAGE_ERRORS.has(error._tag)
          ? "invalid_request"
          : "orchestration_error",
    message: error.message,
  });

const SHOWN_MESSAGE =
  "Shown to the reader above your reply. Don't mention or describe the page; reply with only what it doesn't already say.";

/** What the agent reads after a publish: also which of the page's live parts will show nothing. */
const shownMessage = Effect.fn("HtmlToolkit.shownMessage")(function* (
  threads: ThreadManagementService.ThreadManagementService["Service"],
  threadId: ThreadId,
  html: string,
) {
  const thread = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  const problems = thread === null ? [] : htmlRenderPartProblems(html, thread);
  return problems.length === 0
    ? SHOWN_MESSAGE
    : `${SHOWN_MESSAGE} But these parts of it show nothing, so fix them and publish again: ${problems.join(" ")}`;
});

// The server reads the file, and each local image the page names, for the caller, so only a thread
// that reads files without asking may pass a path or name a local image; a supervised thread
// passes the HTML and image data its provider already let it read.
const pageSource = Effect.fn("HtmlToolkit.pageSource")(function* (input: {
  readonly html?: string | undefined;
  readonly path?: string | undefined;
}) {
  const { limits } = yield* loadCaller();
  const localImages = limits.runtimeMode === "full-access";
  if (input.html !== undefined && input.path === undefined) {
    return { html: input.html, localImages };
  }
  if (input.path === undefined || input.html !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Pass exactly one of html or path.",
    });
  }
  if (!localImages) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Pass html instead of path: only full-access threads may pass a path.",
    });
  }
  return { path: input.path, localImages };
});

/** What a call says about the version it publishes. */
interface PublishedVersion {
  readonly threadId: ThreadId;
  /** Absent for a new page, whose first version is its render. */
  readonly renderId?: string | undefined;
  readonly ask: string | undefined;
  /** Makes the page the thread's front page. */
  readonly headline?: string | undefined;
  /** Whether the call named a title; a later version without one keeps the page's. */
  readonly titled: boolean;
}

/**
 * Records a version's ask: the line it asks, a withdrawal (""), or that it keeps the page's ask,
 * and with it what the version showed (`ThreadAsk.shown`) and the thread's front page, before the
 * tool returns the version. Its failure fails the publish, so the agent retries. A page that shows
 * another open ask of the thread asks nothing itself, or the same question would wait twice.
 */
const syncPageAsk = (
  threads: ThreadManagementService.ThreadManagementService["Service"],
  input: PublishedVersion,
) =>
  Effect.fn("HtmlToolkit.syncPageAsk")(function* (
    reference: { readonly attachmentId: string; readonly title: string },
    html: string,
  ) {
    const shell = yield* threads
      .getThreadShell(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    // The page's ask takes the place of the calling run's Done.
    const runId = shell?.activeRunId ?? undefined;
    const otherAsks = (shell?.openAsks ?? []).filter(({ source }) => source.type !== "page");
    const ask =
      input.ask !== undefined &&
      htmlRenderPlacesAsk(
        html,
        otherAsks.map(({ id }) => id),
      )
        ? ""
        : input.ask;
    yield* threads
      .dispatch({
        type: "thread.ask.page-version",
        commandId: CommandId.make(`html-render-ask:${reference.attachmentId}`),
        threadId: input.threadId,
        renderId: input.renderId ?? reference.attachmentId,
        attachmentId: reference.attachmentId,
        ...(ask === undefined ? {} : { ask: htmlRenderAskText(ask) }),
        ...(input.headline === undefined ? {} : { headline: input.headline }),
        ...(input.titled ? { title: reference.title } : {}),
        ...(runId === undefined ? {} : { runId }),
      })
      .pipe(Effect.mapError((cause) => new HtmlRender.HtmlRenderStoreError({ cause })));
  });

/**
 * What the publish commits once the version is stored, holding the page's lock: its index row,
 * then its ask (`syncPageAsk`). Readers pair a version only with what its ask recorded, so a
 * failure leaves a listed version with no decision and an error the agent retries.
 */
const commitVersion =
  (
    pages: HtmlRenderIndex.HtmlRenderIndex["Service"],
    threads: ThreadManagementService.ThreadManagementService["Service"],
    input: PublishedVersion,
  ) =>
  (reference: { readonly attachmentId: string; readonly title: string }, html: string) =>
    pages.withPage(
      input.renderId ?? reference.attachmentId,
      pages
        .recordPublished({
          threadId: input.threadId,
          attachmentId: reference.attachmentId,
          renderId: input.renderId,
          title: input.titled ? reference.title : undefined,
        })
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not index an HTML render.", {
              attachmentId: reference.attachmentId,
              cause,
            }),
          ),
          Effect.andThen(syncPageAsk(threads, input)(reference, html)),
        ),
    );

const handlers = {
  // Local-file access limits this host browser to T3-launched agents.
  html_preview: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const source = yield* pageSource(input);
      const { png, ...preview } = yield* htmlRender
        .preview({
          ...source,
          threadId: scope.thread?.threadId,
          width: input.width,
          appearance: input.appearance,
        })
        .pipe(Effect.mapError(toFailure));
      return {
        ...preview,
        screenshot: {
          mimeType: "image/png" as const,
          data: png,
          width: preview.width,
          height: preview.capturedHeight,
        },
      };
    }),
  ),
  html_render: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "html_render");
      const htmlRender = yield* HtmlRender.HtmlRender;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const pages = yield* HtmlRenderIndex.HtmlRenderIndex;
      const source = yield* pageSource(input);
      const headline = input.headline?.replace(/\s+/g, " ").trim() || undefined;
      const html = yield* Ref.make("");
      const publish = (renderId: string | undefined) => {
        const commit = commitVersion(pages, threads, {
          threadId: thread.threadId,
          renderId,
          ask: input.ask,
          headline,
          titled: true,
        });
        return htmlRender
          .publish({
            ...source,
            threadId: thread.threadId,
            renderId,
            title: input.title,
            height: input.height,
            beforeShown: (version, page) =>
              Ref.set(html, page).pipe(Effect.andThen(commit(version, page))),
          })
          .pipe(Effect.mapError(toFailure));
      };
      const reference = yield* headline === undefined
        ? publish(undefined)
        : // A thread has one front page, so another headline publishes that page's next version.
          pages.withFrontPage(
            thread.threadId,
            threads.getThreadShell(thread.threadId).pipe(
              Effect.mapError(threadManagementFailure),
              Effect.flatMap((shell) => publish(shell?.frontPage?.renderId)),
            ),
          );
      return {
        htmlRender: reference,
        message: yield* shownMessage(threads, thread.threadId, yield* Ref.get(html)),
      };
    }),
  ),
  html_render_update: McpToolAccess.actsAsCaller(({ renderId, title, height, ask, ...input }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(
        scope,
        "html_render_update",
      );
      const pages = yield* HtmlRenderIndex.HtmlRenderIndex;
      const shown =
        attachmentBelongsToThread(thread.threadId, renderId) &&
        (yield* pages
          .isPage({ threadId: thread.threadId, renderId })
          .pipe(Effect.mapError(toFailure)));
      if (!shown) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `${renderId} is not a page shown in this thread. Pass htmlRender.attachmentId from its html_render call.`,
        });
      }
      const htmlRender = yield* HtmlRender.HtmlRender;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const source = yield* pageSource(input);
      // A missing title or height keeps the previous version's, which clients know and the server does not look up.
      const html = yield* Ref.make("");
      const commit = commitVersion(pages, threads, {
        threadId: thread.threadId,
        renderId,
        ask,
        titled: Boolean(title?.trim()),
      });
      const version = yield* htmlRender
        .publish({
          ...source,
          threadId: thread.threadId,
          renderId,
          title: title ?? "",
          height: height ?? 0,
          beforeShown: (shown, page) =>
            Ref.set(html, page).pipe(Effect.andThen(commit(shown, page))),
        })
        .pipe(Effect.mapError(toFailure));
      return {
        htmlRenderUpdate: {
          renderId,
          attachmentId: version.attachmentId,
          ...(title === undefined ? {} : { title: version.title }),
          ...(height === undefined ? {} : { height: version.height }),
          ...(version.heights === undefined ? {} : { heights: version.heights }),
        },
        message: yield* shownMessage(threads, thread.threadId, yield* Ref.get(html)),
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof HtmlToolkit.tools>;

export const layerPreview = McpToolAccess.toLayer(HtmlPreviewToolkit, {
  html_preview: handlers.html_preview,
});

export const layerRender = McpToolAccess.toLayer(HtmlRenderToolkit, {
  html_render: handlers.html_render,
  html_render_update: handlers.html_render_update,
});

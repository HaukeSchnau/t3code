import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  clampHtmlRenderFitHeight,
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_FULLSCREEN_PARAM,
  HTML_RENDER_MAX_FIT_HEIGHT,
  HTML_RENDER_SELECTION_PARAM,
  htmlRenderFileName,
  htmlRenderFitHeight,
  type HtmlRenderReference,
  type HtmlRenderVersionEntry,
} from "@t3tools/shared/htmlRender";
import type { HtmlRenderState } from "@t3tools/contracts/htmlRender";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import {
  HTML_RENDER_SEEN_AFTER_MS,
  htmlRenderFrameInView,
} from "@t3tools/client-runtime/state/html-render";
import type { HtmlRenderPick } from "@t3tools/client-runtime/html-render";
import { T, useGT, Var } from "gt-react";
import { Maximize2Icon, ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { type ComponentProps, useEffect, useState } from "react";
import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { useOpenAssetUrlState } from "~/assets/openAssetUrl";
import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { readRenderHeights, rememberRenderHeight, renderHeightKey } from "./htmlRenderHeights";
import { HtmlRenderDialog } from "./HtmlRenderDialog";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import {
  htmlRenderEnvironment,
  htmlRenderStateStore,
  markHtmlRenderSeen,
} from "~/state/htmlRender";
import {
  type HtmlRenderOpenTarget,
  registerHtmlRenderFrame,
  registerHtmlRenderOpener,
} from "~/state/htmlRenderOpenRequest";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useEnvironmentQuery } from "~/state/query";
import { selectOnPage } from "~/state/pageSelections";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { HtmlRenderPageBridge } from "../files/useHtmlRenderHost";

const MIN_URL_LIFE_MS = 5 * 60_000;
const NO_STATE: HtmlRenderState = {};

function previewSrc(url: string, fullscreen: boolean) {
  const src = new URL(url, window.location.href);
  src.searchParams.set(HTML_RENDER_SELECTION_PARAM, "");
  if (fullscreen) src.searchParams.set(HTML_RENDER_FULLSCREEN_PARAM, "");
  return src.href;
}

/** The full-screen page. One that a dropped connection left unfinished loads again afterwards. */
function ExpandedHtmlRender(
  props: Omit<ComponentProps<typeof HtmlRenderDialog>, "onComplete"> & {
    readonly environmentId: EnvironmentId;
    readonly resource: AssetResource;
  },
) {
  const { environmentId, resource, ...dialog } = props;
  const { assetUrl, reconnects } = useOpenAssetUrlState(environmentId, resource);
  const [page, setPage] = useState({ src: props.src, reconnects });
  const [completeSrc, setCompleteSrc] = useState<string | null>(null);
  if (page.reconnects !== reconnects && page.src !== completeSrc && assetUrl._tag === "Success") {
    setPage({ src: previewSrc(assetUrl.url, true), reconnects });
  }
  return (
    <HtmlRenderDialog {...dialog} src={page.src} onComplete={() => setCompleteSrc(page.src)} />
  );
}

/**
 * One render and its versions. The reader follows the newest version until they page back;
 * then a newer one only marks itself. Saved state belongs to the render, so every version
 * opens with the latest.
 */
export function HtmlRenderFrame(props: {
  readonly onAskInSideChat?: ((text: string) => boolean) | undefined;
  readonly onCite?:
    | ((text: string, sourceAnchor?: AssistantCitationSourceAnchor) => boolean)
    | undefined;
  readonly environmentId: EnvironmentId;
  readonly htmlRender: HtmlRenderReference;
  readonly versions: ReadonlyArray<HtmlRenderVersionEntry>;
  readonly threadRef: ScopedThreadRef | undefined;
  readonly onFullscreenChange?: (fullscreen: boolean) => void;
  /** Loads behind the version on screen, whose saved state it must not write over. */
  readonly behind?: boolean | undefined;
  /** The page has drawn itself. `isLatest` says whether it opened with the latest save. */
  readonly onPageShown?: ((isLatest: () => boolean) => void) | undefined;
  /** The page can't load, with the way to try again, or null once it can. */
  readonly onUnavailable?: ((retry: (() => void) | null) => void) | undefined;
  /** Which asks the page's live parts show. */
  readonly onAsksShown?: ((askIds: ReadonlyArray<string>) => void) | undefined;
  /** `version` is the attachment id of the version the reader sent from. */
  readonly onSendMessage?:
    | ((text: string, context: OrchestrationMessageContext, version: string) => Promise<void>)
    | undefined;
}) {
  const gt = useGT();
  const renderId = props.htmlRender.attachmentId;
  const last = props.versions.length - 1;
  const [selected, setSelected] = useState<number | null>(null);
  const index = selected === null ? last : Math.min(selected, last);
  const shown = props.versions[index]?.htmlRender ?? props.htmlRender;
  const select = (next: number) => setSelected(next >= last ? null : next);
  // The thread's ask line and Pages list show one version from outside the frame.
  const showVersion = useStableCallback((attachmentId: string) => {
    const at = props.versions.findIndex(
      (version) => version.htmlRender.attachmentId === attachmentId,
    );
    if (at !== -1) select(at);
  });

  const { bridge, readState, stateReady, stateTarget } = useHtmlRenderPageBridge({
    environmentId: props.environmentId,
    threadRef: props.threadRef,
    renderId,
    title: shown.title,
    version: shown.attachmentId,
    behind: props.behind,
    onSendMessage: props.onSendMessage,
  });
  const frameEnvironmentId = stateTarget?.environmentId;
  const frameThreadId = stateTarget?.threadId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the frame with the controls that show one of its versions from outside it
  useEffect(() => {
    if (frameEnvironmentId === undefined || frameThreadId === undefined) return;
    return registerHtmlRenderFrame(
      { environmentId: frameEnvironmentId, threadId: frameThreadId, renderId },
      showVersion,
    );
  }, [frameEnvironmentId, frameThreadId, renderId, showVersion]);

  return (
    <div className="group/html-render relative">
      {stateReady ? (
        <HtmlRenderVersionFrame
          key={shown.attachmentId}
          environmentId={props.environmentId}
          htmlRender={shown}
          threadRef={props.threadRef}
          onAskInSideChat={props.onAskInSideChat}
          onCite={props.onCite}
          bridge={bridge}
          readState={readState}
          openTarget={stateTarget}
          onFullscreenChange={props.onFullscreenChange}
          onPageShown={props.onPageShown}
          onUnavailable={props.onUnavailable}
          onAsksShown={props.onAsksShown}
        />
      ) : (
        <div style={{ height: htmlRenderFitHeight(shown, HTML_RENDER_COLUMN_WIDTH) }} />
      )}
      {last > 0 ? (
        <div
          className={cn(
            "absolute end-10 top-2 flex items-center gap-1 transition-opacity duration-150 focus-within:opacity-100 group-hover/html-render:opacity-100 pointer-coarse:opacity-100",
            index < last ? "opacity-100" : "opacity-0",
          )}
        >
          <Button
            aria-label={gt`Previous version`}
            size="icon-xs"
            variant="floating"
            disabled={index === 0}
            onClick={() => select(index - 1)}
          >
            <ChevronLeftIcon className="size-3.5" />
          </Button>
          <span className="rounded-full surface-floating px-2 py-0.5 text-foreground text-meta tabular-nums">
            {index + 1} of {last + 1}
          </span>
          <SharedTooltipTrigger
            render={
              <Button
                aria-label={index < last ? gt`Next version, a newer one exists` : gt`Next version`}
                size="icon-xs"
                variant="floating"
                disabled={index === last}
                onClick={() => select(index + 1)}
              />
            }
            label={index < last ? gt`A newer version exists` : gt`Newest version`}
            side="bottom"
          >
            <ChevronRightIcon className="size-3.5" />
            {index < last ? (
              <span className="absolute -end-0.5 -top-0.5 size-2 rounded-full bg-primary" />
            ) : null}
          </SharedTooltipTrigger>
        </div>
      ) : null}
    </div>
  );
}

function HtmlRenderVersionFrame(props: {
  readonly onAskInSideChat?: ((text: string) => boolean) | undefined;
  readonly onCite?: ((text: string) => boolean) | undefined;
  readonly environmentId: EnvironmentId;
  readonly htmlRender: HtmlRenderReference;
  readonly threadRef: ScopedThreadRef | undefined;
  readonly bridge: HtmlRenderPageBridge | undefined;
  readonly readState: () => HtmlRenderState;
  /** The page's identity for full-screen requests made outside the frame. */
  readonly openTarget: HtmlRenderOpenTarget | undefined;
  readonly onFullscreenChange?: ((fullscreen: boolean) => void) | undefined;
  readonly onPageShown?: ((isLatest: () => boolean) => void) | undefined;
  readonly onUnavailable?: ((retry: (() => void) | null) => void) | undefined;
  readonly onAsksShown?: ((askIds: ReadonlyArray<string>) => void) | undefined;
}) {
  const gt = useGT();
  const { attachmentId, title } = props.htmlRender;
  const { openTarget } = props;
  // Stable, so the frame's callback ref keeps its observers across renders.
  const markSeen = useStableCallback(() => {
    if (openTarget !== undefined) markHtmlRenderSeen({ ...openTarget, attachmentId });
  });
  const [width, setWidth] = useState(HTML_RENDER_COLUMN_WIDTH);
  const [openedWith] = useState(props.readState);
  // The page reports its height once it has loaded; before that the reader sees nothing.
  const [pageShown, setPageShown] = useState(false);
  const observeBox = (box: HTMLDivElement) => {
    setWidth(box.clientWidth);
    const stopResize = observeResize(box, ([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
    const stopSeen = pageShown ? observeSeen(box, markSeen) : undefined;
    return () => {
      stopResize();
      stopSeen?.();
    };
  };
  const [contentHeight, setContentHeight] = useState<number>();
  const [remembered] = useState(readRenderHeights);
  const knownHeight =
    contentHeight ?? remembered.get(renderHeightKey(props.environmentId, attachmentId, width));
  const height = htmlRenderFitHeight(props.htmlRender, width, knownHeight);
  const fileName = htmlRenderFileName(title);
  const resource = {
    _tag: "attachment" as const,
    attachmentId,
    fileName,
    mimeType: "text/html",
    disposition: "inline" as const,
  };
  // The frame keeps the first URL it loads, so later mints do not reload the page.
  const [loaded, setLoaded] = useState<{ src: string; expiresAt: number } | null>(null);
  const assetUrl = useLongLivedAssetUrl(loaded === null ? props.environmentId : null, resource);
  if (loaded === null && assetUrl._tag === "Success") {
    setLoaded({ src: assetUrl.url, expiresAt: assetUrl.expiresAt });
  }
  const src = loaded?.src ?? null;
  const failed = loaded === null && assetUrl._tag === "Failure";
  const refresh = useAssetUrlRefresh(props.environmentId, resource);
  const reportUnavailable = useStableCallback(() =>
    props.onUnavailable?.(failed ? () => void refresh().catch(() => null) : null),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells whoever hides this version that it failed, which only its own address request knows
  useEffect(reportUnavailable, [failed, reportUnavailable]);
  const [expandedSrc, setExpandedSrc] = useState<string | null>(null);
  const openFullScreen = async () => {
    const url =
      loaded !== null && loaded.expiresAt - Date.now() > MIN_URL_LIFE_MS
        ? src
        : await refresh().catch(() => null);
    if (url !== null) {
      setExpandedSrc(previewSrc(url, true));
      markSeen();
    } else
      toastManager.add({
        type: "error",
        title: gt`Page unavailable`,
        description: gt`Reconnect to the environment and try again.`,
      });
  };
  const openFullScreenStable = useStableCallback(() => void openFullScreen());
  const openEnvironmentId = props.openTarget?.environmentId;
  const openThreadId = props.openTarget?.threadId;
  const openRenderId = props.openTarget?.renderId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this version with the thread's ask line, which opens it full screen from outside the frame
  useEffect(() => {
    if (openEnvironmentId === undefined || openThreadId === undefined) return;
    if (openRenderId === undefined) return;
    return registerHtmlRenderOpener(
      {
        environmentId: openEnvironmentId,
        threadId: openThreadId,
        renderId: openRenderId,
        attachmentId,
      },
      openFullScreenStable,
    );
  }, [openEnvironmentId, openThreadId, openRenderId, attachmentId, openFullScreenStable]);
  // The inline page reloads after full screen so it shows what was saved there.
  const [inlineLoad, setInlineLoad] = useState(0);
  const { onFullscreenChange } = props;
  // Tied to the viewer's lifetime: unmounting while expanded must still release
  // the timeline's follow pin, which a close handler alone never reaches.
  const expanded = expandedSrc !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the parent's fullscreen pin while expanded and releases it on collapse or unmount
  useEffect(() => {
    if (!expanded) return;
    onFullscreenChange?.(true);
    return () => onFullscreenChange?.(false);
  }, [expanded, onFullscreenChange]);

  return (
    <div ref={observeBox} className="relative" style={{ height }}>
      {src !== null ? (
        <>
          <HtmlRenderDocument
            key={inlineLoad}
            src={previewSrc(src, false)}
            title={title}
            threadRef={props.threadRef}
            onAskInSideChat={props.onAskInSideChat}
            onCite={props.onCite}
            className="block size-full"
            bridge={expanded ? undefined : props.bridge}
            state={props.readState()}
            containScroll
            onAsksShown={props.onAsksShown}
            awaitingHeight={knownHeight === undefined}
            onContentHeight={(displayHeight, measured) => {
              // A held page asks for more than it gets, so its height would reopen it taller.
              const held = displayHeight < clampHtmlRenderFitHeight(measured.height);
              // Older published pages only send a height.
              rememberRenderHeight(
                renderHeightKey(props.environmentId, attachmentId, measured.width ?? width),
                held ? HTML_RENDER_MAX_FIT_HEIGHT : measured.height,
              );
              setContentHeight(displayHeight);
              setPageShown(true);
              if (!pageShown) props.onPageShown?.(() => props.readState() === openedWith);
            }}
            onFullscreenChange={onFullscreenChange}
          />
          <div className="absolute end-2 top-2 flex gap-1 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/html-render:opacity-100 pointer-coarse:opacity-100">
            <SharedTooltipTrigger
              render={
                <Button
                  aria-label={gt`Open full screen`}
                  size="icon-xs"
                  variant="floating"
                  onClick={() => void openFullScreen()}
                />
              }
              label={
                <>
                  <T>Open full screen</T>
                </>
              }
              side="left"
            >
              <Maximize2Icon className="size-3.5" />
            </SharedTooltipTrigger>
          </div>
        </>
      ) : failed ? (
        <p className="flex size-full items-center justify-center text-muted-foreground text-meta">
          <T>
            Unable to load <Var>{title}</Var>
          </T>
        </p>
      ) : null}
      {expandedSrc !== null ? (
        <ExpandedHtmlRender
          environmentId={props.environmentId}
          resource={resource}
          src={expandedSrc}
          htmlRender={props.htmlRender}
          threadRef={props.threadRef}
          onAskInSideChat={props.onAskInSideChat}
          onCite={props.onCite}
          bridge={props.bridge}
          state={props.readState()}
          onClose={() => {
            setExpandedSrc(null);
            setInlineLoad((value) => value + 1);
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * Saved state and the `window.t3` bridge for one render, shared by its frame and a dialog opened
 * outside the timeline.
 */
export function useHtmlRenderPageBridge(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | undefined;
  readonly renderId: string;
  readonly title: string;
  /** The shown version's attachment id, which each send names. */
  readonly version: string;
  readonly behind?: boolean | undefined;
  readonly onSendMessage:
    | ((text: string, context: OrchestrationMessageContext, version: string) => Promise<void>)
    | undefined;
}) {
  const { environmentId, renderId } = props;
  const savedState = useEnvironmentQuery(
    props.threadRef === undefined
      ? null
      : htmlRenderEnvironment.stateQuery({
          environmentId,
          input: { threadId: props.threadRef.threadId, renderId },
        }),
  );
  // Versions opened later, and later visits, must see what this tab saved, not the state read
  // at mount. The store also sends a page's last save when its frame goes away.
  const threadId = props.threadRef?.threadId;
  const stateTarget = threadId === undefined ? undefined : { environmentId, threadId, renderId };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Counts mounted views; the last one to leave sends the page's latest save.
  useEffect(() => {
    if (threadId === undefined) return;
    return htmlRenderStateStore.view({ environmentId, threadId, renderId });
  }, [environmentId, threadId, renderId]);
  // An older server lacks the state RPC; its pages still open, without saved state.
  const stateReady =
    props.threadRef === undefined || savedState.isSuccess || savedState.error !== null;
  const readState = () =>
    (stateTarget === undefined ? undefined : htmlRenderStateStore.read(stateTarget)) ??
    savedState.data ??
    NO_STATE;
  const { onSendMessage, threadRef } = props;
  const select = (pick: HtmlRenderPick) => {
    if (threadRef === undefined) return;
    selectOnPage(threadRef, { renderId, attachmentId: props.version, title: props.title }, pick);
  };
  const bridge: HtmlRenderPageBridge | undefined =
    props.threadRef === undefined
      ? undefined
      : {
          environmentId,
          threadId: props.threadRef.threadId,
          renderId,
          version: props.version,
          title: props.title,
          onSendMessage:
            onSendMessage === undefined
              ? undefined
              : (message) => onSendMessage(message.text, message.context, props.version),
          onStateSaved: (state) => {
            if (stateTarget !== undefined && props.behind !== true) {
              htmlRenderStateStore.save(stateTarget, state);
            }
          },
          onPick: onSendMessage === undefined ? undefined : select,
        };
  return { bridge, readState, stateReady, stateTarget };
}

// Fine steps, so a tall frame's share of the screen is measured close to where it crosses half.
const SEEN_THRESHOLDS = Array.from({ length: 101 }, (_, step) => step / 100);

function observeSeen(box: HTMLElement, onSeen: () => void): () => void {
  const owner = box.ownerDocument;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inView = false;
  const update = () => {
    if (!inView || owner.visibilityState !== "visible") {
      clearTimeout(timer);
      timer = undefined;
      return;
    }
    timer ??= setTimeout(() => {
      timer = undefined;
      // No event tells this window that a page's frame has the focus again, so it looks once more.
      if (owner.hasFocus()) onSeen();
      else update();
    }, HTML_RENDER_SEEN_AFTER_MS);
  };
  const observer = new IntersectionObserver(
    (entries) => {
      // One callback can carry several queued entries for this frame. Replay them in order, so
      // a moment out of view between two in-view entries restarts the clock.
      for (const entry of entries) {
        const visible = entry.isIntersecting ? entry.intersectionRect.height : 0;
        const frame = entry.boundingClientRect.height;
        const screen = entry.rootBounds?.height ?? window.innerHeight;
        inView =
          visible > 0 &&
          htmlRenderFrameInView({
            percentVisible: frame > 0 ? (visible / frame) * 100 : 0,
            percentOfScroller: screen > 0 ? (visible / screen) * 100 : 0,
          });
        update();
      }
    },
    { threshold: SEEN_THRESHOLDS },
  );
  observer.observe(box);
  owner.addEventListener("visibilitychange", update);
  return () => {
    clearTimeout(timer);
    observer.disconnect();
    owner.removeEventListener("visibilitychange", update);
  };
}

import { ASSISTANT_CITATION_MAX_TEXT_LENGTH } from "@t3tools/contracts/assistantCitations";
import {
  HTML_RENDER_CITE_HEIGHT,
  htmlRenderCiteTop,
} from "@t3tools/client-runtime/html-render-citation";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { useNavigation } from "@react-navigation/native";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  HTML_RENDER_SELECTION_PARAM,
  readHtmlRenderSelection,
  htmlRenderFileName,
  htmlRenderFitHeight,
  htmlRenderThemeFragment,
  htmlRenderThemeMessage,
  readHtmlRenderImageRequest,
  type HtmlRenderReference,
  type HtmlRenderTheme,
  htmlRenderResult,
  readHtmlRenderContentHeight,
  readHtmlRenderFocus,
  readHtmlRenderLinkRequest,
  type HtmlRenderVersionEntry,
} from "@t3tools/shared/htmlRender";
import {
  HtmlRenderHostRefusal,
  makeHtmlRenderHost,
  type HtmlRenderHost,
} from "@t3tools/client-runtime/html-render";
import { followHtmlRenderSubscription } from "@t3tools/client-runtime/state/html-render";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type HtmlRenderState } from "@t3tools/contracts/htmlRender";
import { type OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { HtmlRenderPartsState, HtmlRenderPlacedParts } from "@t3tools/shared/htmlRenderParts";
import { T, useGT, getMessages, msg } from "gt-react-native";
import { useEffect, useRef, useState, useEffectEvent } from "react";
import {
  Dimensions,
  Platform,
  Pressable,
  View,
  type ColorValue,
  type ViewInstance,
} from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { useBarOverlap, useContentTopInset } from "../../components/ui/useBarInset";
import { SymbolView } from "../../components/ui/AppSymbol";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { mobileHtmlRenderTheme } from "../../lib/htmlRenderTheme";
import { useCutWebViewLoad } from "../../lib/useCutWebViewLoad";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { refreshAssetUrl, useAssetUrlState, useNewSession } from "../../state/assets";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { htmlRenderEnvironment, htmlRenderStateStore } from "../../state/htmlRender";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { triagePageSend } from "../needs-you/triageSession";
import { useMarkHtmlRenderSeenInView } from "../pages/useHtmlRenderSeen";
import { useStableCallback } from "../../lib/useStableCallback";
import { HtmlRenderParts, queuePageMessage, selectOnPage } from "./htmlRenderParts";
import { PageSelectionBar } from "./PageSelectionBar";
import { RefusedAnswers } from "./RefusedAnswers";
import * as Clipboard from "expo-clipboard";
import * as Predicate from "effect/Predicate";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

const ROW_BOTTOM_MARGIN = 8;
const ACTION_ROW_HEIGHT = 32;
const FULL_SCREEN_GUTTER = 16;
const NO_STATE: HtmlRenderState = {};

export function htmlRenderRowHeight(frameHeight: number) {
  return ACTION_ROW_HEIGHT + frameHeight + ROW_BOTTOM_MARGIN;
}

export function useHtmlRenderTheme() {
  const { themeId, themeAppearance, themeVariables, systemColorsActive } =
    useAppearancePreferences();
  return mobileHtmlRenderTheme({
    themeId,
    appearance: themeAppearance,
    variables: themeVariables,
    systemColors: systemColorsActive,
    platform: Platform.OS,
  });
}

// Android exposes `ReactNativeWebView` to every frame, so the page could post to React Native
// directly. The relay wraps what it forwards with a secret only it holds, and attests whether
// the reader is using the frame, which the sandboxed page cannot fake.
function relayDocument(src: string, secret: string) {
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<style>html,body{margin:0;height:100%;background:transparent}iframe{border:0;display:block;width:100%;height:100%}</style></head>
<body><iframe id="page" sandbox="allow-scripts allow-forms" allow="clipboard-write; fullscreen"></iframe>
<script>(function(){var frame=document.getElementById("page"),secret=${JSON.stringify(secret)},loads=0,live=true;
var send=function(m){var u=navigator.userActivation;window.ReactNativeWebView.postMessage(JSON.stringify({secret:secret,active:!!(u&&u.isActive)&&document.activeElement===frame,message:m}));};
frame.addEventListener("load",function(){loads+=1;if(loads>1&&live){live=false;send({t3:"navigated"});}});
window.addEventListener("message",function(e){if(live&&e.source===frame.contentWindow)send(e.data);});
window.__t3HtmlRenderReceive=function(m){live&&frame.contentWindow&&frame.contentWindow.postMessage(m,"*");};
frame.src=${JSON.stringify(src).replace(/</g, "\\u003c")};})();</script></body></html>`;
}

/** The server adds the script that reports selected text; none can be injected into the framed page. */
const selectablePageUrl = (uri: string) =>
  `${uri}${uri.includes("?") ? "&" : "?"}${HTML_RENDER_SELECTION_PARAM}=`;

const confirm = async (title: string, message: string, canRemember: boolean) => {
  const m = await getMessages();
  return new Promise<"allow" | "remember" | "decline">((resolve) => {
    Dialog.alert(
      title,
      message,
      [
        { text: m(msg("Cancel")), style: "cancel", onPress: () => resolve("decline") },
        ...(canRemember
          ? [{ text: m(msg("Always allow this page")), onPress: () => resolve("remember") }]
          : []),
        { text: m(msg("Allow")), onPress: () => resolve("allow") },
      ],
      // Android dismisses earlier alerts when showing another; a dismissed request is declined.
      { cancelable: true, onDismiss: () => resolve("decline") },
    );
  });
};

const commandFailure = (result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}) => {
  const error = squashAtomCommandFailure(result);
  return new HtmlRenderHostRefusal(
    error instanceof Error && error.message.trim() !== "" ? error.message : "Request failed.",
  );
};

type HtmlRenderSend = (message: {
  readonly text: string;
  readonly context: OrchestrationMessageContext;
}) => Promise<void>;

/** A render shown in a thread, which its page may send to, call tools for, and save state in. */
export interface HtmlRenderBridgeTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly renderId: string;
  /** The version shown, which each send names, so the server binds it to that version's ask. */
  readonly attachmentId: string;
  /** Loads behind the version on screen, whose saved state it must not write over. */
  readonly behind?: boolean | undefined;
  /** Replaces queueing the page's message in the thread's outbox. */
  readonly send?: HtmlRenderSend | undefined;
}

/** The render's saved state: this device's unsent or newer save, else a read when the view mounts. */
function useHtmlRenderSavedState(target: HtmlRenderBridgeTarget | undefined) {
  const environmentId = target?.environmentId;
  const threadId = target?.threadId;
  const renderId = target?.renderId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Counts mounted views; the last one to leave sends the page's latest save.
  useEffect(() => {
    if (environmentId === undefined || threadId === undefined || renderId === undefined) return;
    return htmlRenderStateStore.view({ environmentId, threadId, renderId });
  }, [environmentId, threadId, renderId]);
  const query = useEnvironmentQuery(
    target === undefined
      ? null
      : htmlRenderEnvironment.stateQuery({
          environmentId: target.environmentId,
          input: { threadId: target.threadId, renderId: target.renderId },
        }),
  );
  return {
    // An older server lacks the state RPC; its pages still open, without saved state.
    ready: target === undefined || query.isSuccess || query.error !== null,
    read: () =>
      (target === undefined ? undefined : htmlRenderStateStore.read(target)) ??
      query.data ??
      NO_STATE,
    save: (state: HtmlRenderState) => {
      if (target !== undefined && target.behind !== true) htmlRenderStateStore.save(target, state);
    },
  };
}

function imagePreviewSource(message: unknown): FilePreviewSource | null {
  const request = readHtmlRenderImageRequest(message);
  if (request === undefined) return null;
  const gallery = request.images.map((image) => ({
    kind: "image" as const,
    uri: image.src,
    name: image.name,
  }));
  const selected = gallery[request.index];
  return selected ? { ...selected, gallery } : null;
}

type HtmlRenderWebViewProps = {
  readonly uri: string;
  readonly title: string;
  readonly onCite?: ((text: string) => boolean) | undefined;
  readonly nested: boolean;
  readonly bridge?: HtmlRenderBridgeTarget | undefined;
  readonly onContentHeight?: ((height: number) => void) | undefined;
  readonly onFocusRect?:
    | ((rect: { readonly top: number; readonly bottom: number }) => void)
    | undefined;
  readonly onLoad?: () => void;
  readonly onLoadError?: () => void;
  /**
   * The page loaded and drew itself (true), or its document restarted or unmounted (false).
   * `isLatest` says whether what it opened with is still the latest save.
   */
  readonly onLoadedChange?: (loaded: boolean, isLatest?: () => boolean) => void;
  /** Which open asks the page shows. */
  readonly onAsksShown?: ((askIds: ReadonlyArray<string>) => void) | undefined;
};

/** A page and, when it belongs to a thread, the state it saved. */
export function HtmlRenderWebView(props: HtmlRenderWebViewProps) {
  const saved = useHtmlRenderSavedState(props.bridge);
  if (!saved.ready) {
    return (
      <View className="flex-1 items-center justify-center">
        <AppActivityIndicator />
      </View>
    );
  }
  return <HtmlRenderPage {...props} saved={saved} />;
}

function HtmlRenderPage(
  props: HtmlRenderWebViewProps & {
    readonly saved: ReturnType<typeof useHtmlRenderSavedState>;
  },
) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [selected, setSelected] = useState("");
  const barOverlap = useBarOverlap();
  const [citeTop, setCiteTop] = useState(8);
  const container = useRef<ViewInstance>(null);
  const theme = useHtmlRenderTheme();
  const openLink = useOpenPullRequest();
  const [initialTheme] = useState(theme);
  const [pageState, setPageState] = useState(props.saved.read);
  const topInset = useContentTopInset();
  const insets = useSafeAreaInsets();
  // Full screen, the frame shrinks above the keyboard so the page can scroll a field into view.
  const keyboardHeight = useKeyboardState((keyboard) => (props.nested ? 0 : keyboard.height));
  const [secret] = useState(uuidv4);
  const [generation, setGeneration] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const webView = useRef<WebView<object>>(null);
  const host = useRef<HtmlRenderHost | null>(null);
  const crashes = useRef(0);
  const shownTheme = useRef<HtmlRenderTheme | null>(null);
  const source = {
    html: relayDocument(
      selectablePageUrl(props.uri) + htmlRenderThemeFragment(initialTheme, pageState),
      secret,
    ),
  };
  const post = (message: unknown) =>
    webView.current?.injectJavaScript(
      `window.__t3HtmlRenderReceive&&window.__t3HtmlRenderReceive(${JSON.stringify(message)});true;`,
    );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- posts theme changes into the already loaded WebView
  useEffect(() => {
    if (shownTheme.current === null || shownTheme.current === theme) return;
    shownTheme.current = theme;
    webView.current?.injectJavaScript(
      `window.__t3HtmlRenderReceive&&window.__t3HtmlRenderReceive(${JSON.stringify(htmlRenderThemeMessage(theme))});true;`,
    );
  }, [theme]);

  const callTool = useAtomCommand(htmlRenderEnvironment.callTool, { reportFailure: false });
  const [placed, setPlaced] = useState<HtmlRenderPlacedParts | null>(null);
  const showParts = useStableCallback((state: HtmlRenderPartsState) =>
    host.current?.showParts(state),
  );
  const readLive = useEffectEvent(() => ({
    bridge: props.bridge,
    title: props.title,
    save: props.saved.save,
    callTool,
  }));
  const bridged = props.bridge !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Each page document gets one host; it answers until the document goes away.
  useEffect(() => {
    const live = () => {
      const current = readLive();
      if (current.bridge === undefined) throw new HtmlRenderHostRefusal("This page has no thread.");
      return { ...current, bridge: current.bridge };
    };
    const documentHost = makeHtmlRenderHost({
      post: (message) =>
        webView.current?.injectJavaScript(
          `window.__t3HtmlRenderReceive&&window.__t3HtmlRenderReceive(${JSON.stringify(message)});true;`,
        ),
      copy: (text) => Clipboard.setStringAsync(text).then(() => undefined),
      // Each page document gets its own host, so its render and title are fixed for the host's life.
      bridge: bridged
        ? {
            renderId: live().bridge.renderId,
            attachmentId: live().bridge.attachmentId,
            title: live().title,
            send: async (message) => {
              const { bridge } = live();
              await (bridge.send === undefined
                ? queuePageMessage(bridge, message)
                : bridge.send(message));
            },
            callTool: async (input) => {
              const current = live();
              const { environmentId, threadId, renderId } = current.bridge;
              const result = await current.callTool({
                environmentId,
                input: { threadId, renderId, ...input },
              });
              if (result._tag !== "Success") throw commandFailure(result);
              return result.value;
            },
            confirm: async ({ page, tool, arguments: args, canRemember }) =>
              confirm(
                (await getMessages())(msg`Allow ${{ page }} to run ${{ tool }}?`),
                JSON.stringify(args, null, 2),
                canRemember,
              ),
            subscribe: (request, listener) => {
              const { environmentId, threadId, renderId } = live().bridge;
              return followHtmlRenderSubscription(
                appAtomRegistry,
                htmlRenderEnvironment.subscription({
                  environmentId,
                  input: { threadId, renderId, ...request },
                }),
                listener,
              );
            },
            saveState: (state) => live().save(state),
            parts: {
              placed: setPlaced,
              pick: (pick) => {
                const { bridge, title } = live();
                const { renderId, attachmentId } = bridge;
                selectOnPage(bridge, { renderId, attachmentId, title }, pick);
              },
            },
          }
        : undefined,
    });
    host.current = documentHost;
    return () => {
      documentHost.dispose();
      // The next document says itself which parts it has.
      setPlaced(null);
      if (host.current === documentHost) host.current = null;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A restarted WebView is a new page document, which gets a host of its own.
  }, [bridged, generation]);

  const reportUnloaded = useEffectEvent(() => props.onLoadedChange?.(false));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a document that unmounts stops counting as loaded, so the same document mounted again waits for its own load
  useEffect(() => () => reportUnloaded(), []);

  const restart = () => {
    crashes.current += 1;
    if (crashes.current > 1) {
      props.onLoadError?.();
      return;
    }
    setSelected("");
    shownTheme.current = null;
    setLoaded(false);
    props.onLoadedChange?.(false);
    // The reloaded page starts from the latest save, not from what it opened with.
    setPageState(props.saved.read());
    setGeneration((value) => value + 1);
  };
  const cutLoad = useCutWebViewLoad(() => props.onLoadError?.());

  const receive = (event: WebViewMessageEvent) => {
    let envelope: unknown;
    try {
      envelope = JSON.parse(event.nativeEvent.data);
    } catch {
      return;
    }
    if (!Predicate.isObject(envelope) || envelope.secret !== secret) return;
    const message = envelope.message;
    const active = envelope.active === true;
    if (Predicate.isObject(message) && message.t3 === "navigated") {
      host.current?.dispose();
      props.onLoadError?.();
      return;
    }
    const height = readHtmlRenderContentHeight(message);
    if (height !== undefined) {
      if (!loaded) {
        setLoaded(true);
        props.onLoadedChange?.(true, () => props.saved.read() === pageState);
        props.onLoad?.();
        shownTheme.current = initialTheme;
        if (theme !== initialTheme) post(htmlRenderThemeMessage(theme));
      }
      props.onContentHeight?.(height);
      return;
    }
    const focus = readHtmlRenderFocus(message);
    if (focus !== undefined) {
      props.onFocusRect?.(focus);
      return;
    }
    const link = readHtmlRenderLinkRequest(message);
    if (link !== undefined) {
      // A page must not leave T3 on a timer; only a tap in it opens a link.
      if (active) void openLink(link.url);
      post(htmlRenderResult(link.id));
      return;
    }
    const image = imagePreviewSource(message);
    if (image !== null) {
      if (active) setPreview(image);
      return;
    }
    const selection = readHtmlRenderSelection(message);
    if (selection !== undefined) {
      setSelected(selection?.text ?? "");
      if (selection && props.nested) {
        container.current?.measureInWindow((_x, top, _width, frameHeight) =>
          setCiteTop(
            htmlRenderCiteTop({
              selection,
              frame: { top, height: frameHeight },
              screen: { top: 0, height: Dimensions.get("window").height },
            }),
          ),
        );
      }
      return;
    }
    host.current?.receive(message, { active });
  };

  return (
    <View
      ref={container}
      collapsable={false}
      style={
        props.nested
          ? { flex: 1 }
          : {
              flex: 1,
              paddingHorizontal: FULL_SCREEN_GUTTER,
              // The relay page never scrolls, so the page starts below the header itself.
              paddingTop: Platform.OS === "ios" ? topInset : 0,
              paddingBottom: Math.max(insets.bottom, keyboardHeight),
              backgroundColor: theme.variables["--background"],
            }
      }
    >
      <WebView<object>
        key={generation}
        ref={webView}
        source={source}
        accessibilityLabel={props.title}
        style={{ flex: 1, backgroundColor: "transparent" }}
        originWhitelist={["*"]}
        allowsInlineMediaPlayback
        contentInsetAdjustmentBehavior="never"
        bounces={!props.nested}
        // The frame fits the page in the feed; the page scrolls inside it when full screen.
        scrollEnabled={false}
        overScrollMode="never"
        setSupportMultipleWindows={false}
        // Android misreports nested frames as top-level; rely on the frame sandbox there.
        onShouldStartLoadWithRequest={(request) =>
          Platform.OS === "android" || request.isTopFrame === false || request.url === "about:blank"
        }
        onLoadStart={cutLoad.handleLoadStart}
        onLoadProgress={cutLoad.handleLoadProgress}
        onLoadEnd={cutLoad.handleLoadEnd}
        onMessage={receive}
        onError={props.onLoadError}
        onContentProcessDidTerminate={restart}
        onRenderProcessGone={restart}
      />
      {placed !== null && props.bridge !== undefined ? (
        <HtmlRenderParts
          threadRef={props.bridge}
          placed={placed}
          show={showParts}
          onAsksShown={props.onAsksShown}
        />
      ) : null}
      {props.nested || props.bridge === undefined ? null : (
        <>
          <RefusedAnswers threadRef={props.bridge} />
          <PageSelectionBar threadRef={props.bridge} />
        </>
      )}
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
      {props.onCite && selected ? (
        <Pressable
          accessibilityRole="button"
          className="absolute right-3 justify-center rounded-lg bg-card px-4 py-2"
          style={{
            top: props.nested ? citeTop : barOverlap + 8,
            minHeight: HTML_RENDER_CITE_HEIGHT,
          }}
          onPress={() => {
            if (selected.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH) {
              Dialog.alert(
                gt`Quote is too long`,
                gt`Select up to ${{ max: ASSISTANT_CITATION_MAX_TEXT_LENGTH.toLocaleString(locale) }} characters to cite.`,
              );
              return;
            }
            if (props.onCite?.(selected)) setSelected("");
          }}
        >
          <Text className="text-foreground">{gt({
            context: "verb, quote selected text",
          })`Cite`}</Text>
        </Pressable>
      ) : null}
      {loaded ? null : (
        <View pointerEvents="none" className="absolute inset-0 items-center justify-center">
          <AppActivityIndicator />
        </View>
      )}
    </View>
  );
}

/** Mounted only for a page that failed: a thread can show many that need not follow the connection. */
function NewSessionListener(props: {
  readonly environmentId: EnvironmentId;
  readonly onSession: () => void;
}) {
  useNewSession(props.environmentId, props.onSession);
  return null;
}

/**
 * One render and its versions in the feed. The feed owns which version shows and the page's
 * reported height, so the row it sizes matches the frame.
 */
export function ThreadHtmlRender(props: {
  readonly onCite?: ((text: string) => boolean) | undefined;
  /** The item a quote from the page cites, also from full screen. */
  readonly citeItemId?: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly render: HtmlRenderReference;
  readonly versions: ReadonlyArray<HtmlRenderVersionEntry>;
  /** Undefined follows the newest version. */
  readonly selected: number | undefined;
  readonly onSelect: (index: number | undefined) => void;
  readonly contentHeight: number | undefined;
  readonly onContentHeight: (attachmentId: string, height: number) => void;
  /** Where a field the reader focused sits in the frame. */
  readonly onFocusRect: (rect: { readonly top: number; readonly bottom: number }) => void;
  readonly frameWidth: number;
  readonly iconColor: ColorValue;
  /** Without the row of buttons above the page. */
  readonly bare?: boolean;
  /** Shown on a triage card: the page's sends, also full screen, wait their turn with the card's. */
  readonly triage?: boolean;
  readonly behind?: boolean;
  /** The page has drawn itself. `isLatest` says whether it opened with the latest save. */
  readonly onShown?: ((isLatest: () => boolean) => void) | undefined;
  /** The page can't load, with the way to try again, or null once it can. */
  readonly onUnavailable?: ((retry: (() => void) | null) => void) | undefined;
  readonly onAsksShown?: ((askIds: ReadonlyArray<string>) => void) | undefined;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const last = props.versions.length - 1;
  const index = props.selected === undefined ? last : Math.min(props.selected, last);
  const shown = props.versions[index]?.htmlRender ?? props.render;
  const { attachmentId, title } = shown;
  const height = htmlRenderFitHeight(shown, props.frameWidth, props.contentHeight);
  const fileName = htmlRenderFileName(title);
  const bridge = {
    environmentId: props.environmentId,
    threadId: props.threadId,
    renderId: props.render.attachmentId,
    attachmentId,
    behind: props.behind,
    send: props.triage
      ? triagePageSend({ environmentId: props.environmentId, threadId: props.threadId })
      : undefined,
  };
  const resource = {
    _tag: "attachment" as const,
    attachmentId,
    fileName,
    mimeType: "text/html",
    disposition: "inline" as const,
  };
  const asset = useAssetUrlState(props.environmentId, resource);
  const refresh = () => refreshAssetUrl(props.environmentId, resource).catch(() => null);
  // Signed URLs are re-minted periodically; following them would reload the page.
  const [loadedUri, setLoadedUri] = useState<{ attachmentId: string; uri: string } | null>(null);
  const uri = loadedUri?.attachmentId === attachmentId ? loadedUri.uri : null;
  if (uri === null && asset._tag === "Success") setLoadedUri({ attachmentId, uri: asset.url });
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // Only the mounted document's load counts toward being seen; a retry, a restart or a remount
  // (a version shown again) starts over.
  const documentKey = `${uri}:${attempt}`;
  const [loadedDocument, setLoadedDocument] = useState<string | null>(null);
  const retried = useRef(false);
  const handleLoadError = () => {
    setLoadedDocument(null);
    if (retried.current) {
      setFailed(true);
      return;
    }
    retried.current = true;
    void refresh().then((next) => {
      setFailed(next === null);
      if (next === null) return;
      if (next !== uri) setLoadedUri({ attachmentId, uri: next });
      else setAttempt((value) => value + 1);
    });
  };
  const reload = () => {
    retried.current = false;
    setFailed(false);
    if (uri === null)
      void refresh().then((next) => next !== null && setLoadedUri({ attachmentId, uri: next }));
  };
  const unavailable = failed || (uri === null && asset._tag === "Failure");
  const reportUnavailable = useEffectEvent((now: boolean) =>
    props.onUnavailable?.(now ? reload : null),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells whoever hides this version that it failed, which only its own load knows
  useEffect(() => reportUnavailable(unavailable), [unavailable]);
  const select = (next: number) => {
    retried.current = false;
    setFailed(false);
    props.onSelect(next >= last ? undefined : next);
  };
  useMarkHtmlRenderSeenInView(
    uri !== null && loadedDocument === documentKey && !failed ? bridge : null,
  );

  return (
    <View style={{ marginBottom: ROW_BOTTOM_MARGIN }}>
      {props.bare ? null : (
        <View
          style={{ height: ACTION_ROW_HEIGHT }}
          className="flex-row items-start justify-end gap-1"
        >
          {last > 0 ? (
            <View className="flex-row items-center gap-1">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Previous version`}
                disabled={index === 0}
                hitSlop={8}
                className="h-7 w-7 items-center justify-center rounded-full border border-border/60 bg-card/80"
                style={{ opacity: index === 0 ? 0.4 : 1 }}
                onPress={() => select(index - 1)}
              >
                <SymbolView
                  name="chevron.left"
                  size={12}
                  tintColor={props.iconColor}
                  type="monochrome"
                />
              </Pressable>
              <View className="rounded-full border border-border/60 bg-card/80 px-2 py-0.5">
                <Text className="text-xs text-foreground">
                  {gt`${{ current: index + 1 }} of ${{ total: last + 1 }}`}
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  index < last ? gt`Next version, a newer one exists` : gt`Next version`
                }
                disabled={index === last}
                hitSlop={8}
                className="h-7 w-7 items-center justify-center rounded-full border border-border/60 bg-card/80"
                style={{ opacity: index === last ? 0.4 : 1 }}
                onPress={() => select(index + 1)}
              >
                <SymbolView
                  name="chevron.right"
                  size={12}
                  tintColor={props.iconColor}
                  type="monochrome"
                />
                {index < last ? (
                  <View className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-primary" />
                ) : null}
              </Pressable>
            </View>
          ) : null}
          {uri !== null && !failed ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Open ${{ title }}`}
              hitSlop={8}
              className="h-7 w-7 items-center justify-center rounded-full border border-border/60 bg-card/80"
              onPress={() =>
                navigation.navigate("ThreadAttachment", {
                  environmentId: String(props.environmentId),
                  threadId: String(props.threadId),
                  attachmentId,
                  name: fileName,
                  mimeType: "text/html",
                  sizeBytes: "0",
                  htmlRender: "1",
                  renderId: props.render.attachmentId,
                  ...(props.triage ? { triage: "1" } : {}),
                  ...(props.citeItemId ? { citeItemId: props.citeItemId } : {}),
                })
              }
            >
              <SymbolView
                name="arrow.up.left.and.arrow.down.right"
                size={12}
                tintColor={props.iconColor}
                type="monochrome"
              />
            </Pressable>
          ) : null}
        </View>
      )}
      <View style={{ height }}>
        {uri !== null && !failed ? (
          <HtmlRenderWebView
            key={documentKey}
            uri={uri}
            title={title}
            onCite={props.onCite}
            nested
            bridge={bridge}
            onContentHeight={(contentHeight) => props.onContentHeight(attachmentId, contentHeight)}
            onFocusRect={props.onFocusRect}
            onLoadError={handleLoadError}
            onLoadedChange={(loaded, isLatest) => {
              setLoadedDocument(loaded ? documentKey : null);
              if (loaded && isLatest !== undefined) props.onShown?.(isLatest);
            }}
            onAsksShown={props.onAsksShown}
          />
        ) : unavailable ? (
          <>
            {failed ? (
              <NewSessionListener
                environmentId={props.environmentId}
                onSession={() => {
                  retried.current = false;
                  handleLoadError();
                }}
              />
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Reload ${{ title }}`}
              className="flex-1 items-center justify-center"
              onPress={reload}
            >
              <Text className="text-sm text-foreground-muted">
                <T>Page unavailable</T>
              </Text>
            </Pressable>
          </>
        ) : (
          <View className="flex-1 items-center justify-center">
            <AppActivityIndicator />
          </View>
        )}
      </View>
    </View>
  );
}

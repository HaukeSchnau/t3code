import {
  FRONT_PAGE_SETTLE_MS,
  frontPageIsNew,
  type ThreadView,
} from "@t3tools/client-runtime/state/front-page";
import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadFrontPage as FrontPage } from "@t3tools/contracts/threadFrontPage";
import { HTML_RENDER_MIN_HEIGHT } from "@t3tools/shared/htmlRender";
import { T, useGT } from "gt-react-native";
import { useRef, useState } from "react";
import {
  type ColorValue,
  Pressable,
  ScrollView,
  type ScrollViewInstance,
  TextInput,
  View,
} from "react-native";
import {
  KeyboardController,
  KeyboardEvents,
  useKeyboardState,
} from "react-native-keyboard-controller";
import Animated, { type SharedValue, useAnimatedStyle } from "react-native-reanimated";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useQuietVisibleTurnItemsValue } from "../../state/use-thread-detail";
import { HtmlRenderInViewContext } from "../pages/pagePresentation";
import { ThreadHtmlRender } from "./HtmlRenderWebView";
import { LinkRequestCard } from "./LinkRequestCard";
import { SecretRequestCard } from "./SecretRequestCard";

const VIEW_TAB_HIT_SLOP = { top: 6, bottom: 6 };
const TOP_GAP = 12;
const FOCUS_MARGIN = 16;
const KEYBOARD_WAIT_MS = 1_000;

/** Switches a thread between the page its agent keeps current and the conversation. */
export function ThreadViewSwitch(props: {
  readonly frontPage: FrontPage;
  readonly view: ThreadView;
  readonly onViewChange: (view: ThreadView) => void;
}) {
  const gt = useGT();
  const isNew = props.view !== "page" && frontPageIsNew(props.frontPage);
  const tab = (view: ThreadView, label: string) => (
    <Pressable
      accessibilityRole="tab"
      accessibilityLabel={
        view === "page" && isNew ? gt`Page, changed since you last looked` : undefined
      }
      accessibilityState={{ selected: props.view === view }}
      hitSlop={VIEW_TAB_HIT_SLOP}
      onPress={() => props.onViewChange(view)}
      className={cn(
        "h-8 flex-row items-center gap-1.5 rounded-full px-3 active:opacity-70",
        props.view === view && "bg-foreground/10",
      )}
    >
      <Text
        className={cn(
          "font-t3-medium text-xs",
          props.view === view ? "text-foreground" : "text-foreground-secondary",
        )}
        numberOfLines={1}
      >
        {label}
      </Text>
      {view === "page" && isNew ? <View className="size-1.5 rounded-full bg-primary" /> : null}
    </Pressable>
  );
  return (
    <View accessibilityRole="tablist" className="h-11 flex-row items-center px-1.5">
      {tab("page", gt({ context: "the page a thread's agent keeps current" })`Page`)}
      {tab("chat", gt({ context: "a thread's conversation" })`Chat`)}
    </View>
  );
}

const readerPlaces = new Map<string, number>();

/** The secrets and links the agent waits for. Tool calls leave them equal, so the page stays put. */
const selectPendingCards = (rows: ReadonlyArray<ThreadStructureVisibleTurnItem>) =>
  rows.filter(
    ({ item, visibility }) =>
      visibility === "local" &&
      ((item.type === "secret_request" && item.secretStatus === "pending") ||
        (item.type === "link_request" && item.linkStatus === "pending")),
  );

/**
 * The page a thread's agent keeps current, in place of the conversation. A new version loads behind
 * the one on screen and takes its place once drawn. What the agent stopped for stands above it:
 * approvals and questions keep their place at the composer, which stays below the page.
 */
export function ThreadFrontPage(props: {
  readonly threadRef: ScopedThreadRef;
  readonly frontPage: FrontPage;
  readonly usesAutomaticContentInsets: boolean;
  /** How far the bar lies over the top of the page. */
  readonly topInset: number;
  readonly bottomInset: SharedValue<number>;
  readonly horizontalPadding: number;
  readonly maxWidth: number | undefined;
  readonly iconColor: ColorValue;
  readonly onAsksShown: (askIds: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const { environmentId, threadId } = props.threadRef;
  const { frontPage } = props;
  const pendingCards = useQuietVisibleTurnItemsValue(props.threadRef, selectPendingCards);
  const [shown, setShown] = useState(frontPage);
  const [heights, setHeights] = useState<Readonly<Record<string, number>>>({});
  const [width, setWidth] = useState<number | null>(null);
  const [settled, setSettled] = useState<string | null>(null);
  const isNext = shown.attachmentId !== frontPage.attachmentId;
  if (isNext && settled === frontPage.attachmentId) setShown(frontPage);
  // Loads again after the reader changed the page on screen meanwhile: once behind it, then in its
  // place, since a page that saves all the time would otherwise never make way.
  const [reloads, setReloads] = useState<Readonly<Record<string, number>>>({});
  const reloadsOf = (version: string) => reloads[version] ?? 0;
  const takeOver = (version: string, isLatest: () => boolean) =>
    setTimeout(() => {
      const count = reloadsOf(version);
      if (!isLatest()) setReloads((current) => ({ ...current, [version]: count + 1 }));
      if (isLatest() || count > 0) setSettled(version);
    }, FRONT_PAGE_SETTLE_MS);
  const [failure, setFailure] = useState<{ version: string; retry: () => void } | null>(null);
  const failed = isNext && failure?.version === frontPage.attachmentId ? failure : null;
  const followFailure = (version: string) => (retry: (() => void) | null) =>
    setFailure(retry === null ? null : { version, retry });
  const scroller = useRef<ScrollViewInstance>(null);
  // Until the first scroll event, the page rests below the bar.
  const scrolled = useRef({
    offset: props.usesAutomaticContentInsets ? -props.topInset : 0,
    height: 0,
  });
  const pageTop = useRef(0);
  const endSpace = useAnimatedStyle(() => ({ height: props.bottomInset.value }));
  const threadKey = scopedThreadKey(environmentId, threadId);
  const movedByReader = useRef(false);
  const keyboardHeight = useKeyboardState((keyboard) => keyboard.height);

  const revealField = (rect: { readonly top: number; readonly bottom: number }) => {
    const reveal = () => {
      // A page that focuses a field itself must not scroll while the composer has the keyboard.
      if (TextInput.State.currentlyFocusedInput() !== null) return;
      const { offset, height } = scrolled.current;
      const top = pageTop.current + rect.top - FOCUS_MARGIN;
      const bottom = pageTop.current + rect.bottom + FOCUS_MARGIN;
      const visibleTop = offset + props.topInset;
      const visibleBottom =
        offset + height - props.bottomInset.get() - KeyboardController.state().height;
      const by =
        bottom > visibleBottom
          ? Math.min(bottom - visibleBottom, top - visibleTop)
          : Math.min(0, top - visibleTop);
      if (by !== 0) scroller.current?.scrollTo({ y: offset + by, animated: true });
    };
    if (KeyboardController.isVisible()) {
      // A tap from the composer into the page blurs the composer on a path that may land later.
      requestAnimationFrame(reveal);
      return;
    }
    // The page reports the focus before the keyboard opens; a focus that opens none times out.
    const opened = KeyboardEvents.addListener("keyboardDidShow", () => {
      opened.remove();
      reveal();
    });
    setTimeout(() => opened.remove(), KEYBOARD_WAIT_MS);
  };

  return (
    <ScrollView
      ref={scroller}
      className="flex-1"
      contentInsetAdjustmentBehavior={props.usesAutomaticContentInsets ? "automatic" : "never"}
      keyboardDismissMode="interactive"
      keyboardShouldPersistTaps="handled"
      // Android otherwise moves the page's top to the screen's top on the first tap in it.
      scrollsChildToFocus={false}
      scrollEventThrottle={32}
      onLayout={({ nativeEvent }) => {
        scrolled.current = { ...scrolled.current, height: nativeEvent.layout.height };
      }}
      onScrollBeginDrag={() => {
        movedByReader.current = true;
      }}
      onContentSizeChange={() => {
        const place = readerPlaces.get(threadKey);
        if (place === undefined || movedByReader.current) return;
        scroller.current?.scrollTo({ y: place, animated: false });
      }}
      onScroll={({ nativeEvent }) => {
        if (movedByReader.current) readerPlaces.set(threadKey, nativeEvent.contentOffset.y);
        scrolled.current = {
          offset: nativeEvent.contentOffset.y,
          height: nativeEvent.layoutMeasurement.height,
        };
      }}
      contentContainerStyle={{
        paddingTop: TOP_GAP + (props.usesAutomaticContentInsets ? 0 : props.topInset),
        paddingBottom: keyboardHeight,
        paddingHorizontal: props.horizontalPadding,
      }}
    >
      <View
        className="w-full self-center"
        style={{ maxWidth: props.maxWidth }}
        onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
      >
        {pendingCards.map((projectedItem) => {
          const { item } = projectedItem;
          const card = { environmentId, iconColor: props.iconColor };
          if (item.type === "secret_request" && item.secretStatus === "pending") {
            return (
              <SecretRequestCard
                key={item.id}
                {...card}
                projectedItem={{ ...projectedItem, item }}
              />
            );
          }
          return item.type === "link_request" && item.linkStatus === "pending" ? (
            <LinkRequestCard key={item.id} {...card} projectedItem={{ ...projectedItem, item }} />
          ) : null;
        })}
        {failed === null ? null : (
          <View className="mb-3 flex-row items-center gap-3" accessibilityLiveRegion="polite">
            <Text className="shrink text-sm text-foreground-secondary">
              <T>The newest version of this page could not load.</T>
            </Text>
            <Button
              label={gt({ context: "verb" })`Retry`}
              tone="secondary"
              size="compact"
              onPress={failed.retry}
            />
          </View>
        )}
        <View
          onLayout={({ nativeEvent }) => {
            pageTop.current = nativeEvent.layout.y;
          }}
        >
          {width === null
            ? null
            : (isNext ? [shown, frontPage] : [frontPage]).map((version) => {
                const waits = isNext && version === frontPage;
                const render = {
                  attachmentId: version.attachmentId,
                  title: version.title,
                  height: HTML_RENDER_MIN_HEIGHT,
                };
                return (
                  <View
                    key={`${version.attachmentId}:${reloadsOf(version.attachmentId)}`}
                    pointerEvents={waits ? "none" : "auto"}
                    aria-hidden={waits}
                    className={cn(waits && "absolute inset-x-0 top-0 opacity-0")}
                  >
                    <HtmlRenderInViewContext value={!waits}>
                      <ThreadHtmlRender
                        bare
                        environmentId={environmentId}
                        threadId={threadId}
                        render={{ ...render, attachmentId: version.renderId }}
                        versions={[{ itemId: version.attachmentId, htmlRender: render }]}
                        selected={undefined}
                        onSelect={() => undefined}
                        contentHeight={heights[version.attachmentId]}
                        onContentHeight={(attachmentId, height) =>
                          setHeights((current) => ({ ...current, [attachmentId]: height }))
                        }
                        onFocusRect={revealField}
                        behind={waits}
                        onShown={
                          waits ? (isLatest) => takeOver(version.attachmentId, isLatest) : undefined
                        }
                        onUnavailable={waits ? followFailure(version.attachmentId) : undefined}
                        onAsksShown={waits ? undefined : props.onAsksShown}
                        frameWidth={width}
                        iconColor={props.iconColor}
                      />
                    </HtmlRenderInViewContext>
                  </View>
                );
              })}
        </View>
      </View>
      <Animated.View style={endSpace} />
    </ScrollView>
  );
}

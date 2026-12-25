import {
  FRONT_PAGE_SETTLE_MS,
  frontPageIsNew,
  type ThreadView,
} from "@t3tools/client-runtime/state/front-page";
import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef, ThreadFrontPage as FrontPage } from "@t3tools/contracts";
import { HTML_RENDER_MIN_HEIGHT } from "@t3tools/shared/htmlRender";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import {
  type ColorValue,
  Platform,
  ScrollView,
  type ScrollViewInstance,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import {
  KeyboardController,
  KeyboardEvents,
  useKeyboardState,
} from "react-native-keyboard-controller";

import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { cn } from "../../lib/cn";
import { HtmlRenderInViewContext } from "../pages/pagePresentation";
import { ThreadHtmlRender } from "./HtmlRenderWebView";
import { LinkRequestCard } from "./LinkRequestCard";
import { SecretRequestCard } from "./SecretRequestCard";

/** What the iOS title gives up for the switch. Its sums already leave slack for the bar's buttons. */
export const VIEW_SWITCH_WIDTH = 108;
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
  const { fontScale } = useWindowDimensions();
  const isNew = props.view !== "page" && frontPageIsNew(props.frontPage);
  return (
    // Android's labels are wider and grow with the system's text size; UIKit's keep theirs.
    <View style={{ width: Platform.OS === "ios" ? 112 : 128 * Math.max(1, fontScale) }}>
      <SegmentedControl
        size="compact"
        role="tab"
        selected={props.view}
        onSelect={props.onViewChange}
        options={[
          {
            value: "page",
            label: gt({ context: "the page a thread's agent keeps current" })`Page`,
            ...(isNew
              ? { accessibilityLabel: gt`Page, changed since you last looked`, badge: true }
              : {}),
          },
          { value: "chat", label: gt({ context: "a thread's conversation" })`Chat` },
        ]}
      />
    </View>
  );
}

/**
 * The page a thread's agent keeps current, in place of the conversation. A new version loads behind
 * the one on screen and takes its place once drawn. What the agent stopped for stands above it:
 * approvals and questions keep their place at the composer, which stays below the page.
 */
export function ThreadFrontPage(props: {
  readonly threadRef: ScopedThreadRef;
  readonly frontPage: FrontPage;
  readonly items: ReadonlyArray<ThreadStructureVisibleTurnItem>;
  readonly usesAutomaticContentInsets: boolean;
  /** How far the bar lies over the top of the page. */
  readonly topInset: number;
  /** Room for the composer, which lies over the end of the page. */
  readonly bottomInset: number;
  readonly horizontalPadding: number;
  readonly maxWidth: number | undefined;
  readonly iconColor: ColorValue;
  readonly onAsksShown: (askIds: ReadonlyArray<string>) => void;
}) {
  const { environmentId, threadId } = props.threadRef;
  const { frontPage } = props;
  const [shown, setShown] = useState(frontPage);
  const [heights, setHeights] = useState<Readonly<Record<string, number>>>({});
  const [width, setWidth] = useState<number | null>(null);
  const [settled, setSettled] = useState<string | null>(null);
  const isNext = shown.attachmentId !== frontPage.attachmentId;
  if (isNext && settled === frontPage.attachmentId) setShown(frontPage);
  const scroller = useRef<ScrollViewInstance>(null);
  // Until the first scroll event, the page rests below the bar.
  const scrolled = useRef({
    offset: props.usesAutomaticContentInsets ? -props.topInset : 0,
    height: 0,
  });
  const pageTop = useRef(0);
  const keyboardHeight = useKeyboardState((keyboard) => keyboard.height);

  const revealField = (rect: { readonly top: number; readonly bottom: number }) => {
    const reveal = () => {
      // A page that focuses a field itself must not scroll while the composer has the keyboard.
      if (TextInput.State.currentlyFocusedInput() !== null) return;
      const { offset, height } = scrolled.current;
      const top = pageTop.current + rect.top - FOCUS_MARGIN;
      const bottom = pageTop.current + rect.bottom + FOCUS_MARGIN;
      const visibleTop = offset + props.topInset;
      const visibleBottom = offset + height - props.bottomInset - KeyboardController.state().height;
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
      onScroll={({ nativeEvent }) => {
        scrolled.current = {
          offset: nativeEvent.contentOffset.y,
          height: nativeEvent.layoutMeasurement.height,
        };
      }}
      contentContainerStyle={{
        paddingTop: TOP_GAP + (props.usesAutomaticContentInsets ? 0 : props.topInset),
        paddingBottom: props.bottomInset + keyboardHeight,
        paddingHorizontal: props.horizontalPadding,
      }}
    >
      <View
        className="w-full self-center"
        style={{ maxWidth: props.maxWidth }}
        onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
      >
        {props.items.map((projectedItem) => {
          const { item, visibility } = projectedItem;
          if (visibility !== "local") return null;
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
                    key={version.attachmentId}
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
                        onShown={
                          waits
                            ? () =>
                                setTimeout(setSettled, FRONT_PAGE_SETTLE_MS, version.attachmentId)
                            : undefined
                        }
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
    </ScrollView>
  );
}

import { EnvironmentId, type ThreadFrontPage, ThreadId } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ThreadView } from "@t3tools/client-runtime/state/front-page";
import type { ReactNode } from "react";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

type RelayMessage = (event: { nativeEvent: { data: string } }) => void;

const harness = vi.hoisted(() => ({
  openedLinks: [] as string[],
  html: "",
  onMessage: null as RelayMessage | null,
  preview: null as unknown,
  live: true,
}));

type Children = { children?: ReactNode };

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  ScrollView: () => null,
  TextInput: {},
  View: ({ children, className }: Children & { className?: string }) => (
    <div className={className}>{children}</div>
  ),
  Pressable: (
    props: Children & {
      accessibilityLabel?: string;
      accessibilityState?: { selected?: boolean };
      onPress?: () => void;
    },
  ) => (
    <button
      aria-label={props.accessibilityLabel}
      aria-pressed={props.accessibilityState?.selected}
      onClick={props.onPress}
    >
      {props.children}
    </button>
  ),
}));
vi.mock("react-native-reanimated", () => ({ default: { View: () => null } }));
vi.mock("./LinkRequestCard", () => ({ LinkRequestCard: () => null }));
vi.mock("./SecretRequestCard", () => ({ SecretRequestCard: () => null }));
vi.mock("../../state/shell", () => ({
  useEnvironmentShellReadiness: () => ({ synced: harness.live }),
}));
vi.mock("react-native-webview", () => ({
  WebView: (props: { source: { html: string }; onMessage: RelayMessage }) => {
    harness.html = props.source.html;
    harness.onMessage = props.onMessage;
    return null;
  },
}));
vi.mock("../../components/ui/FilePreviewModal", () => ({
  FilePreviewModal: (props: { source: unknown }) => {
    harness.preview = props.source;
    return null;
  },
}));
vi.mock("react-native-keyboard-controller", () => ({
  useKeyboardState: (select: (state: { height: number }) => number) => select({ height: 0 }),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/useBarInset", () => ({ useContentTopInset: () => 0 }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: Children) => <span>{children}</span>,
}));
vi.mock("../../lib/htmlRenderTheme", () => ({
  mobileHtmlRenderTheme: () => ({ variables: {} }),
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({}),
}));
vi.mock("../../state/assets", () => ({
  useAssetUrlState: () => ({ _tag: "Initial" }),
  useRefreshAssetUrl: () => async () => null,
}));
vi.mock("../../state/htmlRender", () => ({
  htmlRenderEnvironment: { callTool: {}, stateQuery: () => null },
  htmlRenderStateStore: { view: () => () => {}, read: () => undefined, save: () => {} },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ isSuccess: false, error: null, data: undefined }),
}));
vi.mock("./htmlRenderParts", () => ({
  HtmlRenderParts: () => null,
  queuePageMessage: vi.fn(),
  selectOnPage: vi.fn(),
}));
vi.mock("./PageSelectionBar", () => ({ PageSelectionBar: () => null }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../needs-you/triageSession", () => ({ triagePageSend: vi.fn() }));
vi.mock("../pages/useHtmlRenderSeen", () => ({ useMarkHtmlRenderSeenInView: () => {} }));
vi.mock("../../native/useOpenPullRequest", () => ({
  useOpenPullRequest: () => async (url: string) => {
    harness.openedLinks.push(url);
    return true;
  },
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));

import { HtmlRenderWebView } from "./HtmlRenderWebView";
import { ThreadViewSwitch } from "./ThreadFrontPage";
import { useThreadView } from "./useThreadView";

it("opens a page's link the way the thread's own links open, only from a tap in the page", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(<HtmlRenderWebView uri="https://assets.test/render.html" title="Links" nested />),
  );
  const secret = JSON.parse(/secret=("[^"]+")/.exec(harness.html)![1]!) as string;
  const relay = (envelope: { secret: string; active: boolean }, url: string) =>
    act(async () =>
      harness.onMessage?.({
        nativeEvent: {
          data: JSON.stringify({
            ...envelope,
            message: { jsonrpc: "2.0", id: 1, method: "ui/open-link", params: { url } },
          }),
        },
      }),
    );

  await relay({ secret, active: false }, "https://example.test/timer");
  await relay({ secret: "forged", active: true }, "https://example.test/forged");
  const issueUrl = "https://github.com/pingdotgg/t3code/issues/41939";
  await relay({ secret, active: true }, issueUrl);

  expect(harness.openedLinks).toEqual([issueUrl]);
  await act(async () => root.unmount());
});

it("opens a tapped render image in the image viewer with the page's other images", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <HtmlRenderWebView uri="https://assets.test/render.html" title="Gallery" nested={false} />,
    ),
  );
  const secret = JSON.parse(/secret=("[^"]+")/.exec(harness.html)![1]!) as string;
  const images = [
    { src: "data:image/png;base64,AAAA", name: "settings.png" },
    { src: "https://assets.test/profile.png", name: "profile.png" },
  ];
  const relay = (envelope: { secret: string; active: boolean }) =>
    act(async () =>
      harness.onMessage?.({
        nativeEvent: {
          data: JSON.stringify({
            ...envelope,
            message: {
              jsonrpc: "2.0",
              method: "t3/notifications/open-image",
              params: { src: images[1]!.src, name: images[1]!.name, images, index: 1 },
            },
          }),
        },
      }),
    );

  await relay({ secret, active: false });
  await relay({ secret: "forged", active: true });
  expect(harness.preview).toBeNull();
  await relay({ secret, active: true });

  const gallery = images.map((image) => ({ kind: "image", uri: image.src, name: image.name }));
  expect(harness.preview).toEqual({ ...gallery[1], gallery });
  await act(async () => root.unmount());
});

const frontPage = (seenAt: string | null) =>
  ({ attachmentId: "status-1", seenAt }) as ThreadFrontPage;
const NEW = frontPage(null);
const SEEN = frontPage("2026-12-25T21:00:00.000Z");

it("marks a page the user has not seen on the switch, except while it shows", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  const container = document.createElement("div");
  const root = createRoot(container);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  const onViewChange = vi.fn();
  const show = (page: ThreadFrontPage, view: ThreadView) => {
    act(() =>
      root.render(<ThreadViewSwitch frontPage={page} view={view} onViewChange={onViewChange} />),
    );
    return [...container.querySelectorAll("button")].map((tab) => ({
      name: tab.getAttribute("aria-label") ?? tab.textContent,
      selected: tab.getAttribute("aria-pressed") === "true",
      dot: tab.querySelector(".rounded-full") !== null,
    }));
  };
  const page = { name: "Page", selected: false, dot: false };
  const chat = { name: "Chat", selected: false, dot: false };
  expect(show(NEW, "chat")).toEqual([
    { ...page, name: "Page, changed since you last looked", dot: true },
    { ...chat, selected: true },
  ]);
  expect(show(SEEN, "chat")).toEqual([page, { ...chat, selected: true }]);
  expect(show(NEW, "page")).toEqual([{ ...page, selected: true }, chat]);
  act(() => container.querySelectorAll("button")[1]!.click());
  expect(onViewChange).toHaveBeenCalledExactlyOnceWith("chat");
});

it("shows a thread's new page until find, and lets a send move only its own thread", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  const root = createRoot(document.createElement("div"));
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  let current!: ReturnType<typeof useThreadView>;
  function Probe(props: { readonly id: string; readonly findOpen: boolean }) {
    const view = useThreadView(
      {
        environmentId: EnvironmentId.make("env"),
        id: ThreadId.make(props.id),
        frontPage: NEW,
      } as EnvironmentThreadShell,
      props.findOpen,
    );
    useLayoutEffect(() => {
      current = view;
    });
    return null;
  }
  const show = (id: string, findOpen = false) => {
    act(() => root.render(<Probe id={id} findOpen={findOpen} />));
    return current.view;
  };
  expect(show("a")).toBe("page");
  expect([show("a", true), show("a")]).toEqual(["chat", "chat"]);
  const sentFromA = current.showView;
  expect(show("b")).toBe("page");
  act(() => sentFromA("chat"));
  expect(current.view).toBe("page");
  act(() => current.showView("chat"));
  expect(current.view).toBe("chat");
});

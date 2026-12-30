import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { type ThreadPopout, useThreadPopoutStore } from "../threadPopoutStore";
import { revealThreadTerminal } from "./revealThreadTerminal";

const threadRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("settled-thread"));

beforeEach(() => {
  useTerminalUiStateStore.setState({
    terminalUiStateByThreadKey: {},
    suppressedTerminalIdsByThreadKey: {},
  });
  useRightPanelStore.setState({ byThreadKey: {} });
  useThreadPopoutStore.setState({ popouts: [] });
});

// Unit files share one store, so a fake pop-out left here breaks a later file.
afterEach(() => useThreadPopoutStore.setState({ popouts: [] }));

const popOut = () => {
  const popout = { key: scopedThreadKey(threadRef), threadRef, window: {} } as ThreadPopout;
  useThreadPopoutStore.setState({ popouts: [popout] });
};

const panelState = () =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef);
const drawerState = () =>
  selectThreadTerminalUiState(
    useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
    threadRef,
  );

it("reopens the existing panel and selects a running terminal in its split", () => {
  const panels = useRightPanelStore.getState();
  panels.openTerminal(threadRef, "terminal-1");
  const surfaceId = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    threadRef,
  ).activeSurfaceId!;
  panels.splitTerminal(threadRef, surfaceId, "setup-install");
  panels.activateTerminal(threadRef, surfaceId, "terminal-1");
  panels.close(threadRef);

  revealThreadTerminal(threadRef, "setup-install", { sheetLayout: false });
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef),
  ).toMatchObject({
    isOpen: true,
    activeSurfaceId: surfaceId,
    surfaces: [
      {
        terminalIds: ["terminal-1", "setup-install"],
        activeTerminalId: "setup-install",
      },
    ],
  });
  expect(
    selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      threadRef,
    ).terminalIds,
  ).toEqual([]);
});

it("restores a maximized panel that hides the drawer terminal it reveals", () => {
  const panels = useRightPanelStore.getState();
  panels.open(threadRef, "diff");
  panels.setMaximized(threadRef, true);
  popOut();

  revealThreadTerminal(threadRef, "drawer-terminal", { sheetLayout: false });

  expect(panelState()).toMatchObject({ isOpen: true, activeSurfaceId: "diff" });
  expect(panelState().maximized).toBeUndefined();
  expect(drawerState()).toMatchObject({ terminalOpen: true, activeTerminalId: "drawer-terminal" });
});

it("keeps the panel maximized when the terminal it reveals is in the panel", () => {
  const panels = useRightPanelStore.getState();
  panels.openTerminal(threadRef, "panel-terminal");
  panels.setMaximized(threadRef, true);

  revealThreadTerminal(threadRef, "panel-terminal", { sheetLayout: true });

  expect(panelState()).toMatchObject({ isOpen: true, maximized: true });
  expect(drawerState().terminalIds).toEqual([]);
});

it("closes a sheet panel that covers the drawer terminal it reveals", () => {
  useRightPanelStore.getState().open(threadRef, "diff");
  popOut();

  revealThreadTerminal(threadRef, "drawer-terminal", { sheetLayout: true });

  expect(panelState().isOpen).toBe(false);
  expect(drawerState()).toMatchObject({ terminalOpen: true, activeTerminalId: "drawer-terminal" });
});

it("keeps the thread's tabs open in the main window, which has no drawer", () => {
  useRightPanelStore.getState().open(threadRef, "diff");
  const stored = panelState();

  revealThreadTerminal(threadRef, "new-terminal", { sheetLayout: true });

  expect(panelState()).toBe(stored);
});

it("leaves alone a panel that the thread's own window does not draw", () => {
  const panels = useRightPanelStore.getState();
  panels.openThread(threadRef, ThreadId.make("side-chat"));
  panels.setMaximized(threadRef, true);
  const stored = panelState();
  popOut();

  revealThreadTerminal(threadRef, "drawer-terminal", { sheetLayout: true });

  expect(panelState()).toBe(stored);
  expect(drawerState()).toMatchObject({ terminalOpen: true, activeTerminalId: "drawer-terminal" });
});

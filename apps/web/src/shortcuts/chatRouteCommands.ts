import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { AnyRouter } from "@tanstack/react-router";
import { msg, mSource, type M } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { isPreviewAvailableFor } from "../browser/previewRuntime";
import { isCommandPaletteOpen, openCommandPalette } from "../commandPaletteBus";
import { useComposerDraftStore } from "../composerDraftStore";
import { dispatchPreviewAction, type PreviewAction } from "../components/preview/previewActionBus";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { worldLensKeyOf } from "../components/sidebar/SidebarWorlds.logic";
import {
  resolveScopedNewThreadProjectRef,
  shouldCreateNewThreadInCurrentProject,
} from "../components/Sidebar.logic";
import { isBrowserSurfaceFocused, isPanelFindAvailable } from "../lib/previewFocus";
import {
  createNewThreadHandler,
  readLastUsedProjectKey,
  resolveDefaultProjectRef,
} from "../hooks/useHandleNewThread";
import { createScratchProjectActions } from "../hooks/useScratchProject";
import { getClientSettings } from "../hooks/useSettings";
import { startNewThreadFromContext } from "../lib/chatThreadActions";
import { moveOpenDraftToProject } from "../lib/moveDraftToProject";
import { readNewThreadProjectRef } from "../lib/newThreadProject";
import { readNewThreadTarget, readNextWorldProject } from "../lib/newThreadWorlds";
import {
  pickableProjectGroups,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { isRightPanelOpen, selectActiveRightPanel, useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  buildSidebarProjectSnapshots,
  resolveSidebarProjectScopeKeys,
} from "../sidebarProjectGrouping";
import { readProjects, readThreadShell } from "../state/entities";
import { defaultProjectFallbackReadyAtom } from "../state/projects";
import { readPagePanelRef } from "../state/pagePanel";
import { environmentPresentations } from "../state/presentation";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { readEnvironmentScope } from "../state/session";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import { type CommandHandler, type CommandHandlers, registerCommands } from "./dispatcher";

import {
  closeLayoutTabByUser,
  closeLayoutTabsByUser,
  focusAdjacentLayoutTab,
  openLayoutNewTab,
  toggleFocusedLayoutFill,
  toggleFocusedSidePaneFill,
} from "../layout/layoutActions";
import { readSelectedLayoutTabIds } from "../layout/paneTabSelection";
import { useLayoutStore } from "../layout/layoutStore";
import { layoutRoutePage } from "../layout/pageNavigation";
import { selectFocusedPane, selectFocusedTab } from "../layout/layoutModel";
import { isModalDialogOpen } from "../lib/modalDialog";

const CHAT_ROUTE_ID = "/_chat";

/**
 * New-thread and preview commands, live while a chat route is showing and no
 * modal page (Settings, Usage) covers it. Everything is read at event time, so
 * the scope is registered once instead of re-registering on every store change.
 */
export function installChatRouteCommands(router: AnyRouter, m: M = mSource): () => void {
  const handleNewThread = createNewThreadHandler(router);
  const scratch = createScratchProjectActions({
    environments: () =>
      [...appAtomRegistry.get(environmentPresentations.presentationsAtom)].map(
        ([environmentId, presentation]) => ({ ...presentation, environmentId }),
      ),
    primaryEnvironmentId: () => appAtomRegistry.get(primaryEnvironmentIdAtom),
    registry: appAtomRegistry,
    handleNewThread,
  });

  const readRouteTarget = () => resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const readRouteThreadRef = () => {
    const target = readRouteTarget();
    return target?.kind === "server" ? target.threadRef : null;
  };
  const readRouteEnvironmentId = () => {
    const target = readRouteTarget();
    if (!target) return null;
    return target.kind === "server"
      ? target.threadRef.environmentId
      : (useComposerDraftStore.getState().getDraftSession(target.draftId)?.environmentId ?? null);
  };
  const readPreviewOpen = () => {
    const threadRef = readRouteThreadRef();
    // Store-only on purpose: the URL-aware arbitration lives in ChatView's
    // preview toggle, which the action bus reaches.
    return threadRef
      ? selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, threadRef) === "preview"
      : false;
  };
  const readThreadContext = () => {
    const lastUsedProjectKey = readLastUsedProjectKey();
    const focused = selectFocusedTab(useLayoutStore.getState().layout)?.content;
    const target =
      focused?.kind === "chat"
        ? focused.target
        : focused?.kind === "launcher"
          ? focused.context
          : focused?.kind === "surface"
            ? { kind: "server" as const, threadRef: focused.threadRef }
            : readRouteTarget();
    const shown =
      layoutShowing() && (focused === undefined || focused.kind === "chat") ? target : null;
    const drafts = useComposerDraftStore.getState();
    const activeThread = target?.kind === "server" ? readThreadShell(target.threadRef) : null;
    const activeDraftThread = target
      ? target.kind === "server"
        ? drafts.getDraftThread(target.threadRef)
        : drafts.getDraftSession(target.draftId)
      : null;
    return {
      openDraftId: shown?.kind === "draft" ? shown.draftId : null,
      activeDraftThread,
      activeThread: activeThread ?? undefined,
      environmentId:
        target?.kind === "server"
          ? target.threadRef.environmentId
          : (activeDraftThread?.environmentId ?? null),
      defaultProjectRef: resolveDefaultProjectRef(
        readProjects(),
        useUiStateStore.getState().projectOrder,
        lastUsedProjectKey,
        appAtomRegistry.get(defaultProjectFallbackReadyAtom(lastUsedProjectKey)),
        selectProjectGroupingSettings(getClientSettings()),
      ),
      handleNewThread: (ref: ScopedProjectRef) => handleNewThread(readNewThreadProjectRef(ref)),
    };
  };
  // Grouped like the sidebar, so the shortcut and the New thread button agree.
  const readProjectGroups = (excludedEnvironmentIds: ReadonlySet<EnvironmentId>) =>
    buildSidebarProjectSnapshots(
      {
        projects: readProjects(),
        excludedEnvironmentIds,
        groupScratchProjects: true,
        settings: selectProjectGroupingSettings(getClientSettings()),
        primaryEnvironmentId: appAtomRegistry.get(primaryEnvironmentIdAtom),
        resolveEnvironmentLabel: () => null,
      },
      m,
    );
  const canOperatePreview = (environmentId: EnvironmentId) =>
    readEnvironmentScope(environmentId, AuthPreviewOperateScope);

  const claim = (event: KeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };

  const startNewLocal: CommandHandler = (event) => {
    claim(event);
    // With no current or open project, such as when every project is archived, pick one.
    void startNewThreadFromContext(readThreadContext()).then((started) => {
      if (!started) openCommandPalette({ open: "new-thread-in" });
    });
  };

  const previewCommand =
    (action: PreviewAction): CommandHandler =>
    (event) => {
      claim(event);
      const environmentId = readRouteEnvironmentId();
      if (environmentId && canOperatePreview(environmentId)) dispatchPreviewAction(action);
    };

  const browserCommands: CommandHandlers = {
    "preview.refresh": previewCommand("refresh"),
    "preview.focusUrl": previewCommand("focus-url"),
    "preview.zoomIn": previewCommand("zoom-in"),
    "preview.zoomOut": previewCommand("zoom-out"),
    "preview.resetZoom": previewCommand("reset-zoom"),
  };

  const layoutShowing = () =>
    readRouteTarget() !== null ||
    layoutRoutePage(router.state.location) !== null ||
    (router.state.location.pathname === "/" && readProjects().length > 0);
  const layoutCommand =
    (action: () => void, allowRepeat = false): CommandHandler =>
    (event) => {
      if (!layoutShowing()) return false;
      claim(event);
      if (!event.repeat || allowRepeat) action();
    };
  const unregisterCommands = registerCommands(
    {
      ...browserCommands,
      "chat.newLocal": startNewLocal,
      "tab.new": layoutCommand(() => openLayoutNewTab()),
      "tab.next": layoutCommand(() => focusAdjacentLayoutTab(1), true),
      "tab.previous": layoutCommand(() => focusAdjacentLayoutTab(-1), true),
      "layout.splitRight": layoutCommand(() => openLayoutNewTab("new-column")),
      "layout.splitDown": layoutCommand(() => openLayoutNewTab("split-down")),
      "layout.fill": layoutCommand(toggleFocusedLayoutFill),
      "rightPanel.toggleMaximized": (event) => {
        if (!layoutShowing() || (!event.repeat && !toggleFocusedSidePaneFill())) return false;
        claim(event);
      },
      "tab.close": (event) => {
        if (router.state.location.search.pane !== 1 || event.repeat) return false;
        const layout = useLayoutStore.getState().layout;
        const focusedPane = selectFocusedPane(layout);
        const selected = focusedPane ? readSelectedLayoutTabIds(focusedPane.id) : [];
        if (selected.length >= 2) {
          claim(event);
          closeLayoutTabsByUser(selected);
          return;
        }
        const focused = selectFocusedTab(layout);
        if (!focused) return false;
        claim(event);
        closeLayoutTabByUser(focused.id);
      },
      "chat.newWithoutProject": (event) => {
        const context = readThreadContext();
        const environmentId = scratch.scratchEnvironmentId(context.environmentId);
        if (environmentId === null) {
          const reason = scratch.scratchUnavailableReason(
            context.environmentId ?? appAtomRegistry.get(primaryEnvironmentIdAtom),
          );
          if (reason === null) return;
          claim(event);
          toastManager.add(
            stackedThreadToast({
              type: "info",
              title: m(msg("Can't start a thread without a project")),
              description: reason,
            }),
          );
          return;
        }
        claim(event);
        void scratch.startScratchThread(environmentId);
      },
      // Without worlds, like main: several open projects ask which one. The thread then replaces the
      // focused tab; cmd+T is the shortcut that adds a tab.
      "chat.new": (event) => {
        const { activeThread, activeDraftThread, openDraftId } = readThreadContext();
        const nextProject = openDraftId === null ? null : readNextWorldProject(openDraftId);
        if (openDraftId !== null && nextProject !== null) {
          claim(event);
          if (!event.repeat) {
            void moveOpenDraftToProject(openDraftId, nextProject, handleNewThread);
          }
          return;
        }
        const { sidebarExcludedEnvironmentIds, sidebarProjectScopeKeys } =
          useUiStateStore.getState();
        const excludedEnvironmentIds = new Set(sidebarExcludedEnvironmentIds);
        const groups = readProjectGroups(excludedEnvironmentIds);
        const settings = getClientSettings();
        const scopeKeys = resolveSidebarProjectScopeKeys({
          groups,
          keys: sidebarProjectScopeKeys,
          settings: selectProjectGroupingSettings(settings),
        });
        const visibleGroups = pickableProjectGroups(groups);
        const hasEnvironmentFilter = excludedEnvironmentIds.size > 0;
        const scopedProjectRef = resolveScopedNewThreadProjectRef({
          shiftKey: false,
          scopedProjectGroups:
            hasEnvironmentFilter && visibleGroups.length === 1
              ? visibleGroups
              : settings.boringSidebarEnabled
                ? []
                : visibleGroups.filter((group) => scopeKeys.includes(group.projectKey)),
          viewed: activeThread ?? activeDraftThread,
        });
        const target = readNewThreadTarget({
          worldLensKey: settings.boringSidebarEnabled
            ? null
            : worldLensKeyOf(sidebarProjectScopeKeys),
          project: scopedProjectRef,
        });
        if (target !== null) {
          claim(event);
          if (target === "pick") openCommandPalette({ open: "new-thread-in" });
          else void handleNewThread(readNewThreadProjectRef(target));
          return;
        }
        if (
          !shouldCreateNewThreadInCurrentProject(
            hasEnvironmentFilter,
            visibleGroups.length,
            groups.length,
          )
        ) {
          claim(event);
          openCommandPalette({ open: "new-thread-in" });
          return;
        }
        startNewLocal(event);
      },
      "preview.toggle": (event) => {
        claim(event);
        if (event.repeat) return;
        const threadRef = readRouteThreadRef();
        if (!threadRef || (!canOperatePreview(threadRef.environmentId) && !readPreviewOpen())) {
          return;
        }
        if (!isPreviewAvailableFor(threadRef.environmentId)) {
          toastManager.add(
            stackedThreadToast({
              type: "info",
              title: m(msg("Preview is desktop-only")),
              description: m(msg("Open T3 Code in the desktop app to use the in-app preview.")),
            }),
          );
          return;
        }
        dispatchPreviewAction("toggle-panel");
      },
      "preview.find": (event) => {
        claim(event);
        dispatchPreviewAction("find");
      },
    },
    {
      when: () =>
        router.state.matches.some((match) => match.routeId === CHAT_ROUTE_ID) &&
        !router.state.matches.some((match) => isAppModalPage(match.pathname)) &&
        !isCommandPaletteOpen() &&
        !isModalDialogOpen(),
      available: (command) => {
        if (command in browserCommands) return isBrowserSurfaceFocused();
        if (command !== "preview.find") return true;
        if (!isPanelFindAvailable()) return false;
        const environmentId = readRouteEnvironmentId();
        return environmentId !== null && canOperatePreview(environmentId);
      },
      context: () => {
        const threadRef = readRouteThreadRef();
        return {
          terminalOpen: threadRef
            ? selectThreadTerminalUiState(
                useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
                threadRef,
              ).terminalOpen
            : false,
          rightPanelOpen: isRightPanelOpen(
            threadRef ?? readPagePanelRef(router.state.location.pathname),
          ),
          previewOpen: readPreviewOpen(),
          draftThreadRoute: readRouteTarget()?.kind === "draft",
        };
      },
      onKeyDown: (event) => {
        if (event.key !== "Escape") return false;
        const selection = useThreadSelectionStore.getState();
        if (selection.selectedThreadKeys.size === 0) return false;
        event.preventDefault();
        selection.clearSelection();
      },
    },
  );
  return unregisterCommands;
}

import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { contextMenuSourceOf } from "~/contextMenuSource";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  resolveProjectDisplayTitle,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages } from "gt-react";
import { scratchProjectDefaultLabel } from "@t3tools/client-runtime/state/scratch-project-title";
import { type OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { type ThreadMove } from "@t3tools/contracts/capsules";
import { type ThreadPlacement } from "@t3tools/contracts/placement";
import { type ThreadFrontPage } from "@t3tools/contracts/threadFrontPage";
import type { ThreadView } from "@t3tools/client-runtime/state/front-page";
import type { ThreadOrigin } from "@t3tools/client-runtime/thread-origin";
import {
  memo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  Fragment,
} from "react";
import { flushSync } from "react-dom";
import { isTrailingDoubleClick } from "../Sidebar.logic";
import { toastManager } from "../ui/toast";
import { useThreadActionMenu } from "~/hooks/useThreadActionMenu";
import { readLocalApi } from "~/localApi";
import { useProjects, useQuietThreadShell } from "../../state/entities";
import { useProjectIconFallbacks } from "../../state/projects";
import { threadEnvironment } from "../../state/threads";
import { canShareWithGuestAtom } from "./guestShareAvailability";
import { shortcutLabelForCommand } from "../../keybindings";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { useAtomValue } from "@effect/atom-react";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { ProjectFavicon } from "../ProjectFavicon";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { useClientSettings } from "../../hooks/useSettings";
import { GuestShareIndicator } from "./GuestShareControls";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ThreadPagesControl } from "./ThreadPagesControl";
import { ThreadMoveChip } from "./ThreadMoveChip";
import { ThreadPlacementChip } from "./ThreadPlacementChip";
import { Separator } from "../ui/separator";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { beginLayoutContentDrag, beginLayoutTabDrag } from "../../layout/layoutDrag";
import { THREAD_TERMINAL_SURFACE_ID } from "../../layout/layoutModel";
import {
  PANE_GHOST_TAB_TITLE_CLASS,
  PANE_TAB_CLASS,
  PANE_TAB_TITLE_CLASS,
  PaneNotch,
  PaneTabButton,
} from "../PaneNotch";
import { ContentButton } from "../ui/button";
import { ThreadViewSwitch } from "./ThreadFrontPage";
import { useLayoutPane } from "../../layout/layoutPaneContext";
import { handlePaneTabClick, useIsLayoutTabSelected } from "../../layout/paneTabSelection";
import {
  LAYOUT_TAB_ICON_CLASS,
  LAYOUT_TAB_SLOT_CLASS,
  LayoutPaneTab,
  LayoutNewTabButton,
  LayoutPaneTabStrip,
  LayoutTabCloseButton,
  ParentThreadLinkLabel,
  buildLayoutTabMenuItems,
  closeLayoutTabOnMiddleClick,
  ghostTabTooltip,
  finishLayoutTabRename,
  isLayoutTabMenuId,
  runLayoutTabMenuAction,
  useLayoutPaneSiblingTabs,
  useLayoutTabGhostOf,
  useLayoutTabGhostShown,
  useLayoutTabRenameRequested,
} from "../../layout/PaneTabs";
import { useLayoutStore } from "../../layout/layoutStore";
import { GitForkIcon, SquarePenIcon, SquareTerminal } from "lucide-react";

interface ChatHeaderProps {
  activeThreadEnvironmentId: EnvironmentId;
  activeThreadId: ThreadId;
  activeThreadTitle: string;
  activeThreadPlacement?: ThreadPlacement | null | undefined;
  /** A move to another host or a shelve (patches/capsules.md). */
  activeThreadMove?: ThreadMove | null | undefined;
  isServerThread: boolean;
  /** The page the thread's agent keeps current, and which of page and conversation shows. */
  frontPage?: ThreadFrontPage | null | undefined;
  view?: ThreadView | undefined;
  onViewChange?: ((view: ThreadView) => void) | undefined;
  activeProject: EnvironmentProject | null;
  /** Where the thread came from: its parent, the thread it was forked from or that launched it. */
  originTitle: string | null;
  /** How it came from there, for the link's tooltip and accessible name. */
  originDescription: string | null;
  onOpenOrigin: () => void;
  originKind?: ThreadOrigin["kind"] | null | undefined;
  /** The thread the link opens; unset for a workflow run. */
  originRef?: ScopedThreadRef | null | undefined;
  rightPanelOpen: boolean;
  /**
   * Room the header's floating controls take at its end, in px, so the notch's
   * tabs truncate before they run under them. Unset keeps the default room.
   */
  trailingInset?: number | null | undefined;
  onOpenProjectSettings?: (() => void) | undefined;
  onFindInThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
  /** Scrolls to a page; false when the loaded timeline does not hold it. */
  onRevealPage?: ((renderId: string, attachmentId: string) => boolean) | undefined;
  onSendPageMessage?:
    | ((text: string, context: OrchestrationMessageContext) => Promise<void>)
    | undefined;
  /** The chat's terminal pane while hidden (cmd+J): its notch offers it back. */
  hiddenTerminal?: HiddenTerminalChip | null | undefined;
  onNewSideChat?: (() => void) | undefined;
}

export interface HiddenTerminalChip {
  readonly shortcutLabel: string | null;
  readonly running: boolean;
  readonly onShow: () => void;
}

function resolveRenameCommit(input: {
  readonly title: string;
  readonly originalTitle: string;
}): { action: "commit"; title: string } | { action: "reject-empty" } | { action: "noop" } {
  const trimmed = input.title.trim();
  if (trimmed.length === 0) return { action: "reject-empty" };
  if (trimmed === input.originalTitle) return { action: "noop" };
  return { action: "commit", title: trimmed };
}

export const ChatHeader = memo(function ChatHeader({
  activeThreadEnvironmentId,
  activeThreadId,
  activeThreadTitle,
  activeThreadPlacement,
  activeThreadMove,
  isServerThread,
  frontPage,
  view,
  onViewChange,
  activeProject,
  originTitle,
  originDescription,
  onOpenOrigin,
  originKind,
  originRef,
  rightPanelOpen,
  trailingInset,
  onOpenProjectSettings,
  onFindInThread,
  onRevealPage,
  onSendPageMessage,
  hiddenTerminal,
  onNewSideChat,
}: ChatHeaderProps) {
  const gt = useGT();
  const messages = useMessages();
  const { tabId: layoutTabId, paneId: layoutPaneId } = useLayoutPane();
  const layoutTabSelected = useIsLayoutTabSelected(layoutPaneId, layoutTabId);
  // Drag the tab out of its notch to split (pen T5Hy0Q).
  const handleTabPointerDown = (event: React.PointerEvent) => {
    if (layoutTabId !== null) beginLayoutTabDrag(event, layoutTabId);
  };
  const siblingTabs = useLayoutPaneSiblingTabs();
  const ghostShown = useLayoutTabGhostShown(layoutTabId);
  const ghostOf = useLayoutTabGhostOf(ghostShown ? layoutTabId : null);
  const ghostParent = useQuietThreadShell(ghostOf);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const layoutMenuItems = () =>
    layoutTabId === null
      ? []
      : buildLayoutTabMenuItems(
          useLayoutStore.getState().layout,
          layoutTabId,
          keybindings,
          messages,
        );
  const runLayoutMenuAction = (id: string) => {
    if (layoutTabId !== null && isLayoutTabMenuId(id)) runLayoutTabMenuAction(id, layoutTabId);
  };
  const projects = useProjects();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const iconFallbacks = useProjectIconFallbacks(activeProject, projectGroupingSettings);
  const activeProjectName = activeProject
    ? (scratchProjectDefaultLabel(activeProject, messages) ??
      resolveProjectDisplayTitle(activeProject, projects, projectGroupingSettings))
    : undefined;
  const activeProjectCwd = activeProject?.workspaceRoot ?? null;
  const activeThreadRef = scopeThreadRef(activeThreadEnvironmentId, activeThreadId);
  const canOperateThread = useEnvironmentScope(
    activeThreadEnvironmentId,
    AuthOrchestrationOperateScope,
  );
  const canShareWithGuest = useAtomValue(canShareWithGuestAtom(activeThreadEnvironmentId));
  const canShareOriginWithGuest = useAtomValue(
    canShareWithGuestAtom(originRef?.environmentId ?? activeThreadEnvironmentId),
  );
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const [renaming, setRenaming] = useState<{
    threadId: ThreadId;
    environmentId: EnvironmentId;
    title: string;
  } | null>(null);
  if (
    renaming !== null &&
    (renaming.threadId !== activeThreadId ||
      renaming.environmentId !== activeThreadEnvironmentId ||
      !canOperateThread)
  ) {
    setRenaming(null);
  }
  const renameRequested = useLayoutTabRenameRequested(layoutTabId);
  if (renaming === null && renameRequested && canOperateThread && isServerThread) {
    setRenaming({
      environmentId: activeThreadEnvironmentId,
      threadId: activeThreadId,
      title: activeThreadTitle,
    });
  }
  const renamingTitle =
    canOperateThread &&
    renaming?.threadId === activeThreadId &&
    renaming.environmentId === activeThreadEnvironmentId
      ? renaming.title
      : null;
  const stopRenaming = () => {
    setRenaming(null);
    finishLayoutTabRename(layoutTabId);
  };
  const renameCommittedRef = useRef(false);
  const titleButtonRef = useRef<HTMLButtonElement>(null);
  const startRename = () => {
    if (
      !isServerThread ||
      !readEnvironmentScope(activeThreadEnvironmentId, AuthOrchestrationOperateScope)
    )
      return;
    renameCommittedRef.current = false;
    setRenaming({
      environmentId: activeThreadEnvironmentId,
      threadId: activeThreadId,
      title: activeThreadTitle,
    });
  };
  const closeRename = () => {
    flushSync(() => stopRenaming());
    titleButtonRef.current?.focus({ preventScroll: true });
  };
  const commitRename = (title: string) => {
    stopRenaming();
    if (!readEnvironmentScope(activeThreadEnvironmentId, AuthOrchestrationOperateScope)) return;
    const resolution = resolveRenameCommit({
      title,
      originalTitle: renamingTitle ?? activeThreadTitle,
    });
    if (resolution.action === "reject-empty") {
      toastManager.add({ type: "warning", title: gt`Thread title cannot be empty` });
      return;
    }
    if (resolution.action === "noop") return;
    void updateThreadMetadata({
      environmentId: activeThreadEnvironmentId,
      input: { threadId: activeThreadId, title: resolution.title },
    }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Failed to rename thread`,
          description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
        });
      }
    });
  };
  const { openMenu, closeMenu } = useThreadActionMenu({
    threadRef: isServerThread ? activeThreadRef : null,
    projectCwd: activeProjectCwd,
    onStartRename: startRename,
    onFind: onFindInThread,
    canShareWithGuest,
    leadingItems: layoutMenuItems,
    onLeadingAction: runLayoutMenuAction,
    onNewSideChat,
    shortcutLabel: (command) => shortcutLabelForCommand(keybindings, command),
  });
  const { openMenu: openOriginMenu } = useThreadActionMenu({
    threadRef: originRef ?? null,
    projectCwd: null,
    canShareWithGuest: canShareOriginWithGuest,
  });
  const handleOriginContextMenu = (event: ReactMouseEvent) => {
    // The header's own handler opens the current thread's menu.
    event.stopPropagation();
    if (originRef == null) return;
    event.preventDefault();
    openOriginMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
  };
  const openMenuFromTitle = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (isTrailingDoubleClick(event.detail)) return;
    const rect = event.currentTarget.getBoundingClientRect();
    openMenu({ x: rect.left, y: rect.bottom + 4 }, contextMenuSourceOf(event));
  };
  // A native menu takes the second click, so only the in-page menu lets a double-click reach here.
  const handleTitleDoubleClick = (event: ReactMouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if ((event.target as HTMLElement).closest("[data-thread-title-chevron]") !== null) return;
    closeMenu();
    // A ghost tab is kept first; the next double-click renames.
    if (ghostShown && layoutTabId !== null) {
      useLayoutStore.getState().keepTab(layoutTabId);
      return;
    }
    startRename();
  };
  const handleHeaderContextMenu = (event: ReactMouseEvent) => {
    if (renamingTitle !== null) return;
    if (!isServerThread) {
      const layoutItems = layoutMenuItems();
      if (onOpenProjectSettings === undefined && layoutItems.length === 0) return;
      event.preventDefault();
      const api = readLocalApi();
      if (!api) return;
      void api.contextMenu
        .show<string>(
          [
            ...layoutItems,
            ...(onOpenProjectSettings
              ? [
                  {
                    id: "project-settings",
                    label: gt`Project settings`,
                    icon: "settings",
                    separatorBefore: layoutItems.length > 0,
                  },
                ]
              : []),
          ],
          { x: event.clientX, y: event.clientY },
          contextMenuSourceOf(event),
        )
        .then((action) => {
          if (action === "project-settings") onOpenProjectSettings?.();
          else if (action !== null) runLayoutMenuAction(action);
        });
      return;
    }
    event.preventDefault();
    openMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
  };
  const handleTabAuxClick = (event: ReactMouseEvent) => {
    if (layoutTabId === null) return;
    closeLayoutTabOnMiddleClick(event, layoutTabId);
  };
  const handleRenameKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      renameCommittedRef.current = true;
      commitRename(event.currentTarget.value);
      closeRename();
    } else if (event.key === "Escape") {
      event.preventDefault();
      renameCommittedRef.current = true;
      closeRename();
    }
  };
  const isSubagent = originKind === "subagent";
  const tabIcon =
    ghostOf || isSubagent ? (
      <GitForkIcon aria-hidden className="size-3.5 shrink-0" />
    ) : isServerThread ? (
      activeProject ? (
        <ProjectFavicon
          project={activeProject}
          fallbackProjects={iconFallbacks}
          className="size-3.5"
        />
      ) : null
    ) : (
      <SquarePenIcon aria-hidden className="size-3.5 shrink-0 text-foreground" />
    );
  // The project name left the header with the breadcrumb; the tab's tooltip
  // keeps it, in the breadcrumb's old order.
  const plainTooltip = activeProjectName
    ? `${activeProjectName} / ${activeThreadTitle}`
    : activeThreadTitle;
  const tabTooltip = ghostShown
    ? ghostTabTooltip(ghostOf ? activeThreadTitle : plainTooltip, ghostParent?.title, messages)
    : plainTooltip;
  // The origin's own tab, when it leads this one in the strip, replaces the link to it.
  const originTabId =
    originRef == null
      ? null
      : (siblingTabs.before.find(
          (tab) =>
            tab.content.kind === "chat" &&
            tab.content.target.kind === "server" &&
            tab.content.target.threadRef.environmentId === originRef.environmentId &&
            tab.content.target.threadRef.threadId === originRef.threadId,
        )?.id ?? null);
  return (
    <div
      className={cn(
        "flex min-w-0 flex-1 items-center self-stretch",
        trailingInset == null && (rightPanelOpen ? "pr-10" : "pr-24"),
      )}
      style={trailingInset == null ? undefined : { paddingInlineEnd: trailingInset }}
      onContextMenu={handleHeaderContextMenu}
    >
      <PaneNotch>
        <LayoutPaneTabStrip>
          {siblingTabs.before.map((tab) =>
            isSubagent && tab.id === originTabId ? (
              <Fragment key={tab.id}>
                <LayoutPaneTab tab={tab} parentLink />
                <ParentThreadLinkSeparator />
              </Fragment>
            ) : (
              <LayoutPaneTab key={tab.id} tab={tab} />
            ),
          )}
          {originTitle !== null && originTabId === null ? (
            <>
              <ThreadOriginLink
                title={originTitle}
                description={originDescription ?? originTitle}
                threadRef={originRef ?? null}
                onOpen={onOpenOrigin}
                onContextMenu={handleOriginContextMenu}
              />
              <ParentThreadLinkSeparator />
            </>
          ) : null}
          {renamingTitle !== null ? (
            <div
              className={cn(
                PANE_TAB_CLASS,
                "max-w-full shrink-0 inset-ring inset-ring-ring/50 focus-within:inset-ring-ring",
              )}
            >
              {tabIcon}
              <input
                autoFocus
                dir="auto"
                aria-label={gt`Thread title`}
                className="min-w-24 max-w-full bg-transparent outline-none [field-sizing:content]"
                defaultValue={renamingTitle}
                onBlur={(event) => {
                  if (renameCommittedRef.current) return;
                  // Leaving by the origin link abandons an unfinished title; every other blur saves it.
                  if (
                    event.relatedTarget instanceof HTMLElement &&
                    event.relatedTarget.closest("[data-abandons-rename]")
                  ) {
                    stopRenaming();
                    return;
                  }
                  commitRename(event.currentTarget.value);
                }}
                onFocus={(event) => {
                  renameCommittedRef.current = false;
                  event.currentTarget.select();
                }}
                onKeyDown={handleRenameKeyDown}
              />
            </div>
          ) : (
            <span className={LAYOUT_TAB_SLOT_CLASS}>
              <SharedTooltipTrigger
                render={
                  isServerThread ? (
                    <PaneTabButton
                      ref={titleButtonRef}
                      data-layout-pane-tab={layoutTabId ?? undefined}
                      data-selected-tab={layoutTabSelected ? "" : undefined}
                      type="button"
                      aria-pressed={true}
                      aria-label={gt`Thread actions for ${{ title: activeThreadTitle }}`}
                      aria-haspopup="menu"
                      onClick={(event) => {
                        if (
                          layoutTabId !== null &&
                          handlePaneTabClick(event, layoutTabId, { active: true })
                        ) {
                          return;
                        }
                        openMenuFromTitle(event);
                      }}
                      onAuxClick={handleTabAuxClick}
                      onPointerDown={handleTabPointerDown}
                      onDoubleClick={canOperateThread ? handleTitleDoubleClick : undefined}
                    />
                  ) : (
                    <div
                      className={PANE_TAB_CLASS}
                      data-layout-pane-tab={layoutTabId ?? undefined}
                      data-selected-tab={layoutTabSelected ? "" : undefined}
                      onClick={(event) => {
                        if (layoutTabId !== null) {
                          handlePaneTabClick(event, layoutTabId, { active: true });
                        }
                      }}
                      onAuxClick={handleTabAuxClick}
                      onPointerDown={handleTabPointerDown}
                    />
                  )
                }
                label={<div dir={textDirection(activeThreadTitle)}>{tabTooltip}</div>}
                side="bottom"
                className="whitespace-pre-line"
              >
                <span className={LAYOUT_TAB_ICON_CLASS}>{tabIcon}</span>
                <h2
                  className={cn(
                    "min-w-0",
                    PANE_TAB_TITLE_CLASS,
                    ghostShown && PANE_GHOST_TAB_TITLE_CLASS,
                  )}
                  dir={textDirection(activeThreadTitle)}
                >
                  {activeThreadTitle}
                </h2>
              </SharedTooltipTrigger>
              {layoutTabId !== null ? (
                <LayoutTabCloseButton tabId={layoutTabId} title={activeThreadTitle} />
              ) : null}
            </span>
          )}
          {siblingTabs.after.map((tab) => (
            <LayoutPaneTab key={tab.id} tab={tab} />
          ))}
          {hiddenTerminal ? (
            // The hidden terminal keeps a tab like any other pane tab.
            <span className={LAYOUT_TAB_SLOT_CLASS}>
              <SharedTooltipTrigger
                render={
                  <button
                    type="button"
                    data-hidden-terminal-chip=""
                    className={cn(
                      PANE_TAB_CLASS,
                      "cursor-pointer text-left text-muted-foreground hover:surface-ghost-hover hover:text-foreground",
                    )}
                    onClick={hiddenTerminal.onShow}
                    onPointerDown={(event) =>
                      beginLayoutContentDrag(event, {
                        kind: "surface",
                        threadRef: scopeThreadRef(activeThreadEnvironmentId, activeThreadId),
                        surface: { id: THREAD_TERMINAL_SURFACE_ID, kind: "thread-terminal" },
                      })
                    }
                  />
                }
                label={
                  <>
                    {hiddenTerminal.shortcutLabel
                      ? gt`Show the terminal (${{ shortcut: hiddenTerminal.shortcutLabel }})`
                      : gt`Show the terminal`}
                    <br />
                    {activeThreadTitle}
                    <br />
                    {hiddenTerminal.running ? gt`Process running` : gt`Idle`}
                  </>
                }
                side="bottom"
              >
                <SquareTerminal
                  aria-hidden
                  className={cn(
                    "size-3.5 shrink-0",
                    hiddenTerminal.running && "text-success-foreground",
                  )}
                />
                <span className="min-w-0 truncate">
                  <T>Terminal</T>
                </span>
              </SharedTooltipTrigger>
            </span>
          ) : null}
        </LayoutPaneTabStrip>
        {layoutTabId !== null ? <LayoutNewTabButton tabId={layoutTabId} /> : null}
        {renamingTitle === null && activeThreadPlacement ? (
          <ThreadPlacementChip placement={activeThreadPlacement} />
        ) : null}
        {renamingTitle === null && activeThreadMove ? (
          <ThreadMoveChip move={activeThreadMove} />
        ) : null}
      </PaneNotch>
      {frontPage != null && onViewChange !== undefined ? (
        <ThreadViewSwitch frontPage={frontPage} view={view} onViewChange={onViewChange} />
      ) : null}
      {isServerThread && onRevealPage !== undefined ? (
        <ThreadPagesControl
          // A page left open must not outlive its thread, or it would send to the next one.
          key={scopedThreadKey(activeThreadRef)}
          threadRef={activeThreadRef}
          onRevealPage={onRevealPage}
          onSendMessage={onSendPageMessage}
        />
      ) : null}
      {isServerThread ? <GuestShareIndicator threadRef={activeThreadRef} /> : null}
    </div>
  );
});

/** Sets the parent's back link apart from the child tabs after it. */
function ParentThreadLinkSeparator() {
  return <Separator orientation="vertical" className="mx-0.5 h-4" />;
}

/** The way back to the thread or run this one came from when that has no tab in this pane. */
function ThreadOriginLink({
  title,
  description,
  threadRef,
  onOpen,
  onContextMenu,
}: {
  readonly title: string;
  readonly description: string;
  readonly threadRef: ScopedThreadRef | null;
  readonly onOpen: () => void;
  readonly onContextMenu: (event: ReactMouseEvent) => void;
}) {
  return (
    <span className={LAYOUT_TAB_SLOT_CLASS}>
      <Tooltip>
        <TooltipTrigger
          render={
            <ContentButton
              variant="tab"
              type="button"
              aria-label={description}
              data-abandons-rename
              onClick={onOpen}
              onContextMenu={onContextMenu}
              onPointerDown={(event) => {
                if (threadRef !== null)
                  beginLayoutContentDrag(event, { kind: "thread", threadRef });
              }}
            />
          }
        >
          <ParentThreadLinkLabel title={title} />
        </TooltipTrigger>
        <TooltipPopup side="bottom">
          <span dir="auto">{description}</span>
        </TooltipPopup>
      </Tooltip>
    </span>
  );
}

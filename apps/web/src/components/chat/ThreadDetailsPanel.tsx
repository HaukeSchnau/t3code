import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { ProjectScript } from "@t3tools/contracts/project";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { VcsDriverKind } from "@t3tools/contracts/vcs";
import type { ComposerThreadTarget, DraftId } from "../../composerDraftStore";
import { useT3ProjectFileState } from "../../hooks/useT3ProjectFileScripts";
import { type EnvMode, type EnvironmentOption } from "../BranchToolbar.logic";
import { BranchToolbar, type BranchToolbarHandle } from "../BranchToolbar";
import GitActionsControl from "../GitActionsControl";
import ProjectScriptsControl, { type ProjectScriptActionResult } from "../ProjectScriptsControl";
import { T } from "gt-react";
import {
  useState,
  type ComponentProps,
  type ReactNode,
  useImperativeHandle,
  useRef,
  type Ref,
} from "react";
import { ThreadDetailsCard } from "./ThreadDetailsCard";
import { OpenInPicker } from "./OpenInPicker";
import { ThreadDetailsMachineLoad } from "./ThreadDetailsMachineLoad";
import { ThreadAutomationsPanel } from "./ThreadAutomationsPanel";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";
import { ThreadRepositorySections } from "./ThreadRepositorySections";
import { ThreadServersPanel } from "./ThreadServersPanel";
import {
  ThreadDetailsContext,
  ThreadDetailsUsage,
  type ThreadDetailsUsageInput,
} from "./ThreadDetailsUsage";
import { ThreadDetailsTasks } from "./ThreadDetailsTasks";
import type { TaskListPlan } from "../../session-logic";
import { ThreadDetailsItemsMenuItems } from "./ThreadDetailsItemsMenu";
import {
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  type ThreadDetailsBlockId,
} from "./threadDetailsItems";
import { ThreadDetailsBlocks } from "./ThreadDetailsBlocks";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { useClientSettings } from "../../hooks/useSettings";
import { useProject } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { ThreadDetailsThreadIssueRows } from "./ThreadDetailsIssueRows";
import { ThreadDetailsThreadPrRows } from "./ThreadDetailsPrRows";
import { shortcutLabelForCommand } from "../../keybindings";
import { SlidersHorizontalIcon } from "lucide-react";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { Menu, MenuPopup, MenuItemLabel } from "../ui/menu";
import { JjStackControl } from "../JjStackControl";
import { TaskWorldPicker } from "./TaskWorldPicker";
import { ThreadWorldPanel } from "./ThreadWorldPanel";
import { vcsEnvironment } from "../../state/vcs";
import {
  selectActiveRightPanelSurface,
  selectThreadPanelOpen,
  useRightPanelStore,
} from "../../rightPanelStore";
import { joinTaskWorld } from "../../lib/joinTaskWorld";
import { requestWorkspaceFocus } from "../../lib/workspaceFocus";
import { flushSync } from "react-dom";

export interface ThreadDetailsPanelHandle {
  openBranch: (presentation: "inline" | "popover") => void;
}

interface ThreadDetailsPanelProps extends Pick<
  ComponentProps<typeof ThreadDetailsCard>,
  "anchor" | "handle"
> {
  ref?: Ref<ThreadDetailsPanelHandle>;
  forceNewWorktree?: boolean;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  projectId: ProjectId;
  worktreePath: string | null;
  isServerThread: boolean;
  draftId?: DraftId;
  composerDraftTarget: ComposerThreadTarget;
  activeProjectName: string | undefined;
  activeProjectScripts: ReadonlyArray<ProjectScript> | undefined;
  preferredScriptId: string | null;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  showOpenInPicker: boolean;
  openInShortcutEnabled: boolean;
  gitCwd: string | null;
  workspaceMutationId: string | null;
  isGitRepo: boolean;
  vcsKind?: VcsDriverKind | undefined;
  /** Whether the panel's git control listens for the commit and push shortcut; see onGitShortcutHostChange. */
  gitShortcutListening?: boolean;
  onGitShortcutHostChange?: (hosting: boolean) => void;
  /** False when no worktree can come from this folder, so it offers no workspace modes. */
  offersWorkspaceModes: boolean;
  envLocked: boolean;
  machineLocked?: boolean;
  availableEnvironments: readonly EnvironmentOption[];
  autoEnvironmentLabel?: string | undefined;
  onAutoEnvironment?: (() => void) | undefined;
  onEnvironmentChange?: (environmentId: EnvironmentId) => void;
  onEnvModeChange: (mode: EnvMode) => void;
  envMode: EnvMode;
  activeThreadBranchOverride?: string | null;
  onActiveThreadBranchOverrideChange?: (branch: string | null) => void;
  startFromOrigin: boolean;
  onStartFromOriginChange: (startFromOrigin: boolean) => void;
  onCheckoutPullRequestRequest?: (reference: string) => void;
  onComposerFocusRequest: () => void;
  onOpenChanges?: () => void;
  onRunProjectScript: (script: ProjectScript) => void;
  onAddProjectScript: ComponentProps<typeof ProjectScriptsControl>["onAddScript"];
  onUpdateProjectScript: ComponentProps<typeof ProjectScriptsControl>["onUpdateScript"];
  onDeleteProjectScript: (scriptId: string) => Promise<ProjectScriptActionResult>;
  usage: ThreadDetailsUsageInput;
  onCompactContext?: () => void;
  compactUnavailableReason?: string | null;
  taskList: TaskListPlan | null;
}

const scratchWorkspaceRootAtomFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): string | null | undefined => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    return config == null ? undefined : (config.scratchWorkspaceRoot ?? null);
  }).pipe(Atom.withLabel(`web-scratch-workspace-root:${environmentId}`)),
);

const worldsAtomFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => get(serverEnvironment.configValueAtom(environmentId))?.settings.worlds).pipe(
    Atom.withLabel(`web-worlds:${environmentId}`),
  ),
);

export function ThreadDetailsPanel({ ref, ...props }: ThreadDetailsPanelProps) {
  const visible = useClientSettings(resolveThreadDetailsVisibility);
  const companionFileActive = useRightPanelStore((state) => {
    if (!props.openInShortcutEnabled) return false;
    const surface = selectActiveRightPanelSurface(state.byThreadKey, {
      environmentId: props.environmentId,
      threadId: props.threadId,
    });
    return surface?.kind === "file" && surface.attachment === undefined;
  });
  const openInShortcutEnabled = props.openInShortcutEnabled && !companionFileActive;
  const branchToolbarRef = useRef<BranchToolbarHandle>(null);
  const focusBranchOnOpen = useRef(false);
  const focusBranch = () => {
    if (props.isGitRepo) branchToolbarRef.current?.focusBranchPicker();
    else requestWorkspaceFocus({ area: "details" });
  };
  useImperativeHandle(ref, () => ({
    openBranch: (presentation) => {
      focusBranchOnOpen.current =
        presentation === "popover" &&
        !selectThreadPanelOpen(
          useRightPanelStore.getState().threadPanelVisibilityByThreadKey,
          { environmentId: props.environmentId, threadId: props.threadId },
          presentation,
        );
      flushSync(() => {
        useRightPanelStore
          .getState()
          .setThreadPanelOpen(
            { environmentId: props.environmentId, threadId: props.threadId },
            presentation,
            true,
          );
      });
      focusBranch();
    },
  }));
  const order = useClientSettings(resolveThreadDetailsOrder);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);
  const [menuEverOpened, setMenuEverOpened] = useState(false);
  if (menuPosition !== null && !menuEverOpened) setMenuEverOpened(true);
  // The menu has no trigger, so closing it would focus the card's first control (a block grip).
  const focusBeforePress = useRef<Element | null>(null);
  const menuReturnFocus = useRef<HTMLElement | null>(null);
  const t3File = useT3ProjectFileState(
    props.environmentId,
    props.activeProjectScripts && visible.scripts ? props.gitCwd : null,
  );
  const activeThreadRef = { environmentId: props.environmentId, threadId: props.threadId };
  const project = useProject(scopeProjectRef(props.environmentId, props.projectId));
  // A world and its thread worlds are no repository; their repos show in the World section.
  const worldStatus = useEnvironmentQuery(
    props.gitCwd === null
      ? null
      : vcsEnvironment.status({ environmentId: props.environmentId, input: { cwd: props.gitCwd } }),
  ).data?.world;
  const inWorld = project?.world != null || worldStatus !== undefined;
  const scratchWorkspaceRoot = useAtomValue(scratchWorkspaceRootAtomFamily(props.environmentId));
  const worlds = useAtomValue(worldsAtomFamily(props.environmentId));
  const tracksFolders = (project?.trackedFolders?.length ?? 0) > 0;
  // A worktree thread reaches tracked repositories only through its own task folder.
  const taskFolderQuery = useEnvironmentQuery(
    // Asked whatever the project tracks now: a thread keeps its task folder when that changes.
    props.isServerThread && props.worktreePath !== null
      ? filesystemEnvironment.taskFolder({
          environmentId: props.environmentId,
          input: { worktreePath: props.worktreePath },
        })
      : null,
  );
  const taskFolder = taskFolderQuery.data?.taskFolder ?? null;
  // A task folder's plain project directory can sit inside someone else's repository.
  const folderIsRepo = props.isGitRepo && taskFolder?.projectIsWorktree !== false;
  // A No project thread's folder sits inside the shared scratch root, so it must never get git.
  // Until the config and project load, a No project thread looks like any other folder.
  const offersGit =
    props.gitCwd !== null &&
    scratchWorkspaceRoot !== undefined &&
    project !== null &&
    !isScratchProject(project, scratchWorkspaceRoot);
  // The branch picker owns PR state and portals its rows into the git group.
  const [prRowsContainer, setPrRowsContainer] = useState<HTMLDivElement | null>(null);
  // Until its new worktree exists, `gitCwd` is the project's checkout, whose changes it won't get.
  const awaitsNewWorktree =
    props.offersWorkspaceModes &&
    (props.forceNewWorktree || (props.envMode === "worktree" && props.worktreePath === null));
  const showChanges = visible.changes && !awaitsNewWorktree;
  const branchToolbarProps = {
    showGitControls: folderIsRepo,
    environmentId: props.environmentId,
    threadId: props.threadId,
    projectId: props.projectId,
    worktreePath: props.worktreePath,
    isServerThread: props.isServerThread,
    ...(props.draftId ? { draftId: props.draftId } : {}),
    onEnvModeChange: props.onEnvModeChange,
    startFromOrigin: props.startFromOrigin,
    onStartFromOriginChange: props.onStartFromOriginChange,
    envMode: props.envMode,
    ...(props.activeThreadBranchOverride !== undefined
      ? { activeThreadBranchOverride: props.activeThreadBranchOverride }
      : {}),
    ...(props.onActiveThreadBranchOverrideChange
      ? { onActiveThreadBranchOverrideChange: props.onActiveThreadBranchOverrideChange }
      : {}),
    envLocked: props.envLocked,
    machineLocked: props.machineLocked ?? props.envLocked,
    forceNewWorktree: props.forceNewWorktree ?? false,
    onComposerFocusRequest: props.onComposerFocusRequest,
    composerTarget: props.composerDraftTarget,
    ...(props.onCheckoutPullRequestRequest
      ? { onCheckoutPullRequestRequest: props.onCheckoutPullRequestRequest }
      : {}),
  };

  const show = {
    environment: visible.environment,
    workspace: visible.workspace,
    openIn: visible.openIn && props.showOpenInPicker,
    scripts: visible.scripts && props.activeProjectScripts !== undefined,
    branch: offersGit && folderIsRepo && visible.branch,
    // Without a branch selector, linked pull requests still need somewhere to show.
    pullRequests: !(offersGit && folderIsRepo) && visible.branch,
    // A plain folder that tracks repositories is not asked to become one itself.
    git:
      !inWorld &&
      offersGit &&
      props.activeProjectName !== undefined &&
      (folderIsRepo || (!tracksFolders && taskFolder === null)) &&
      (visible.gitActions || (showChanges && folderIsRepo)),
    jj:
      props.gitCwd !== null &&
      props.vcsKind === "jj" &&
      (visible.branch || visible.gitActions || showChanges),
    // Also for a project that tracks nothing: a thread can change a submodule.
    repositories: offersGit && visible.repositories,
  };
  // Open in shares the environment's row, and Git actions the branch's, while the user's
  // order keeps them next to each other.
  const shownBlocks = order.filter((id) =>
    id === "openIn"
      ? show.openIn
      : id === "branch"
        ? show.branch || show.pullRequests
        : id === "git"
          ? show.git && props.gitCwd !== null
          : id === "environment" || id === "workspace" || id === "repositories" || id === "scripts"
            ? show[id]
            : true,
  );
  // The workspace row is part of the environment's run context, so it doesn't break that pairing.
  const follows = (id: ThreadDetailsBlockId, next: ThreadDetailsBlockId) => {
    const rest = shownBlocks.slice(shownBlocks.indexOf(id) + 1);
    return (rest[0] === "workspace" ? rest[1] : rest[0]) === next;
  };
  const openInBesideEnvironment = show.environment && follows("environment", "openIn");
  const openFavoriteEditorShortcutLabel = shortcutLabelForCommand(
    props.keybindings,
    "editor.openFavorite",
  );
  const gitBesideBranch = show.branch && follows("branch", "git");
  const gitActions =
    !show.jj && show.git && props.gitCwd ? (
      <GitActionsControl
        keybindings={props.keybindings}
        displayMode="panel"
        ownRow={!gitBesideBranch}
        showActions={visible.gitActions}
        showChanges={showChanges}
        gitCwd={props.gitCwd}
        name={props.activeProjectName ?? ""}
        workspaceMutationId={props.workspaceMutationId}
        listenForShortcuts={props.gitShortcutListening ?? false}
        {...(props.onGitShortcutHostChange
          ? { onShortcutHostChange: props.onGitShortcutHostChange }
          : {})}
        activeThreadRef={activeThreadRef}
        {...(props.draftId ? { draftId: props.draftId } : {})}
        {...(props.onOpenChanges ? { onOpenChanges: props.onOpenChanges } : {})}
      />
    ) : null;
  const runContextProps = {
    layout: "panel",
    availableEnvironments: props.availableEnvironments,
    ...(props.onEnvironmentChange ? { onEnvironmentChange: props.onEnvironmentChange } : {}),
    autoEnvironmentLabel: props.autoEnvironmentLabel,
    onAutoEnvironment: props.onAutoEnvironment,
    ...branchToolbarProps,
    // Workspace modes follow the composer's rule, not this folder's own status.
    showGitControls: props.offersWorkspaceModes,
  } satisfies ComponentProps<typeof BranchToolbar>;
  const blocks: Record<ThreadDetailsBlockId, ReactNode> = {
    environment: show.environment ? (
      <div className="flex min-w-0 items-center">
        <div className="min-w-0 flex-1">
          <BranchToolbar
            {...runContextProps}
            panelSection="machine"
            badgeWorkspaceMode={!show.workspace}
            panelEnvironmentActions={
              openInBesideEnvironment ? (
                <OpenInPicker
                  openFavoriteEditorShortcutLabel={openFavoriteEditorShortcutLabel}
                  environmentId={props.environmentId}
                  availableEditors={props.availableEditors}
                  openInCwd={props.gitCwd}
                  enableShortcut={openInShortcutEnabled}
                  presentation="menu"
                />
              ) : undefined
            }
          />
        </div>
      </div>
    ) : null,
    workspace: show.workspace ? (
      <BranchToolbar
        {...runContextProps}
        panelSection="workspace"
        machineRowHidden={!show.environment}
      />
    ) : null,
    openIn:
      show.openIn && !openInBesideEnvironment ? (
        <OpenInPicker
          openFavoriteEditorShortcutLabel={openFavoriteEditorShortcutLabel}
          environmentId={props.environmentId}
          availableEditors={props.availableEditors}
          openInCwd={props.gitCwd}
          enableShortcut={openInShortcutEnabled}
          displayMode="panel"
        />
      ) : null,
    branch:
      show.jj && props.gitCwd ? (
        <JjStackControl
          displayMode="panel"
          environmentId={props.environmentId}
          threadId={props.threadId}
          cwd={props.gitCwd}
          {...(props.onOpenChanges ? { onOpenChanges: props.onOpenChanges } : {})}
        />
      ) : show.branch || show.pullRequests ? (
        <>
          {show.branch ? (
            <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center">
              <div className="min-w-0 flex-1">
                <BranchToolbar
                  layout="panel"
                  panelSection="branch"
                  ref={branchToolbarRef}
                  panelPrRowsContainer={prRowsContainer}
                  {...branchToolbarProps}
                />
              </div>
              {gitBesideBranch ? gitActions : null}
            </div>
          ) : null}
          <div ref={setPrRowsContainer} />
          {show.pullRequests ? (
            <>
              <ThreadDetailsThreadPrRows
                threadRef={activeThreadRef}
                project={project}
                composerTarget={props.composerDraftTarget}
              />
              <ThreadDetailsThreadIssueRows threadRef={activeThreadRef} />
            </>
          ) : null}
        </>
      ) : null,
    git:
      gitActions !== null && !gitBesideBranch ? (
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center">{gitActions}</div>
      ) : null,
    repositories: show.repositories ? (
      <ThreadRepositorySections
        environmentId={props.environmentId}
        threadId={props.threadId}
        projectId={props.projectId}
        isServerThread={props.isServerThread}
        threadCwd={props.gitCwd}
        taskFolder={taskFolder}
        reachesTracked={props.worktreePath === null ? tracksFolders : taskFolder !== null}
        onTaskFolderChange={taskFolderQuery.refresh}
        explainsEmpty={!folderIsRepo}
        showActions={visible.gitActions}
      />
    ) : null,
    scripts:
      show.scripts && props.activeProjectScripts ? (
        <ProjectScriptsControl
          environmentId={props.environmentId}
          displayMode="panel"
          scripts={props.activeProjectScripts}
          fileScripts={t3File.scripts}
          onActionsMenuOpen={t3File.refresh}
          preferredScriptId={props.preferredScriptId}
          threadId={props.threadId}
          onRunScript={props.onRunProjectScript}
          onAddScript={props.onAddProjectScript}
          onUpdateScript={props.onUpdateProjectScript}
          onDeleteScript={props.onDeleteProjectScript}
        />
      ) : null,
    usage: visible.usage ? (
      <ThreadDetailsUsage {...props.usage} environmentId={props.environmentId} cwd={props.gitCwd} />
    ) : null,
    context: visible.context ? (
      <ThreadDetailsContext
        usage={props.usage.contextWindow}
        onCompact={props.onCompactContext}
        compactUnavailableReason={props.compactUnavailableReason}
      />
    ) : null,
    machineLoad: visible.machineLoad ? (
      <ThreadDetailsMachineLoad environmentId={props.environmentId} />
    ) : null,
    servers:
      !props.draftId && visible.servers ? (
        <ThreadServersPanel environmentId={props.environmentId} threadId={props.threadId} />
      ) : null,
    automations:
      !props.draftId && visible.automations ? (
        <ThreadAutomationsPanel environmentId={props.environmentId} threadId={props.threadId} />
      ) : null,
    relationships:
      !props.draftId && (visible.lineage || visible.sideChats) ? (
        <ThreadRelationshipsPanel
          environmentId={props.environmentId}
          threadId={props.threadId}
          showLineage={visible.lineage}
          showSideChats={visible.sideChats}
        />
      ) : null,
    tasks:
      visible.tasks && props.taskList ? (
        <ThreadDetailsTasks plan={props.taskList} compact={false} />
      ) : null,
  };

  return (
    <ThreadDetailsCard
      threadRef={{ environmentId: props.environmentId, threadId: props.threadId }}
      anchor={props.anchor}
      handle={props.handle}
      onFocusRequest={() => {
        if (!focusBranchOnOpen.current) return false;
        focusBranchOnOpen.current = false;
        focusBranch();
        return true;
      }}
      onContextMenu={(event) => {
        // Popups the card opens bubble here through React; they, fields, links, and selected text
        // keep their own menus.
        const target = event.target;
        const selection = event.currentTarget.ownerDocument.getSelection();
        if (
          !(target instanceof Element) ||
          !event.currentTarget.contains(target) ||
          target.closest("input, textarea, [contenteditable], a[href]") ||
          (selection &&
            !selection.isCollapsed &&
            (event.currentTarget.contains(selection.anchorNode) ||
              event.currentTarget.contains(selection.focusNode)))
        )
          return;
        event.preventDefault();
        // The right-clicked row, else what had focus before the press moved it to the scroll area.
        const row = target.closest<HTMLElement>("button, a[href], [tabindex]");
        const before = focusBeforePress.current;
        menuReturnFocus.current =
          row && event.currentTarget.contains(row) && row.dataset.slot !== "scroll-area-viewport"
            ? row
            : before instanceof HTMLElement && before !== document.body
              ? before
              : null;
        focusBeforePress.current = null;
        setMenuPosition({ x: event.clientX, y: event.clientY });
      }}
      onPointerDownCapture={() => {
        focusBeforePress.current = document.activeElement;
      }}
    >
      <div className="group/details-items thread-details-stack flex flex-col gap-1.5">
        <ThreadDetailsBlocks order={order} blocks={blocks} />

        {!props.isServerThread &&
        project?.world != null &&
        worlds?.[project.world]?.mode === "task" ? (
          <TaskWorldPicker
            environmentId={props.environmentId}
            area={project.world}
            selectedWorktreePath={props.worktreePath}
            disabled={props.envLocked}
            onSelectWorktreePath={(worktreePath) =>
              joinTaskWorld(props.composerDraftTarget, worktreePath)
            }
          />
        ) : null}

        {props.gitCwd !== null ? (
          <ThreadWorldPanel
            environmentId={props.environmentId}
            threadId={props.isServerThread ? props.threadId : null}
            cwd={props.gitCwd}
          />
        ) : null}

        {/* Shown only when no section above has content, so an emptied card can be refilled.
            `:not(:empty)` instead of `>*` makes WebKit restyle the page for each added icon. */}
        <div className="p-1 group-has-[[data-thread-details-block]>*]/details-items:hidden">
          <ThreadDetailsControl
            onClick={(event) => {
              menuReturnFocus.current = event.currentTarget;
              const rect = event.currentTarget.getBoundingClientRect();
              setMenuPosition({ x: rect.left, y: rect.bottom });
            }}
          >
            <SlidersHorizontalIcon aria-hidden />
            <MenuItemLabel>
              <T>Choose what to show</T>
            </MenuItemLabel>
          </ThreadDetailsControl>
        </div>
      </div>

      {menuEverOpened ? (
        <Menu open={menuPosition !== null} onOpenChange={(open) => !open && setMenuPosition(null)}>
          <MenuPopup
            anchor={
              menuPosition
                ? {
                    getBoundingClientRect: () => new DOMRect(menuPosition.x, menuPosition.y, 0, 0),
                  }
                : undefined
            }
            align="start"
            side="bottom"
            finalFocus={() => {
              // A press outside that focused something else keeps that focus.
              const active = document.activeElement;
              if (active && active !== document.body && !active.closest("[role=menu]"))
                return false;
              const element = menuReturnFocus.current;
              return element?.isConnected ? element : false;
            }}
          >
            <ThreadDetailsItemsMenuItems />
          </MenuPopup>
        </Menu>
      ) : null}
    </ThreadDetailsCard>
  );
}

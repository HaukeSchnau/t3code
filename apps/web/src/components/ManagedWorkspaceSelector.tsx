import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { projectWorkspaceGroups, workspaceLabel } from "@t3tools/client-runtime/state/workspaces";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ChevronDownIcon, FolderGit2Icon, FolderGitIcon, FolderIcon } from "lucide-react";
import { T, useGT, plural, part } from "gt-react";
import { memo, useState } from "react";
import { useArchivedThreadSnapshots } from "../lib/archivedThreadsState";
import { environmentThreadShells } from "../state/threads";
import type { EnvMode } from "./BranchToolbar.logic";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { ComposerControl } from "./chat/ComposerControl";
import { useComposerMenuProps } from "./chat/composerEventScope";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuItemLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSearchInput,
  MenuSeparator,
  MenuTrigger,
} from "./ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

const EMPTY_ENVIRONMENT_IDS: ReadonlyArray<EnvironmentId> = [];

interface ManagedWorkspaceSelectorProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly forceNewWorktree: boolean;
  readonly envLocked: boolean;
  readonly effectiveEnvMode: EnvMode;
  readonly activeWorktreePath: string | null;
  readonly onEnvModeChange: (mode: EnvMode) => void;
  /** Present for drafts, which can join an existing workspace or return to the checkout. */
  readonly onSelectWorkspace?:
    | ((workspace: { readonly path: string; readonly branch: string | null } | null) => void)
    | undefined;
}

/**
 * The composer's workspace picker on servers with managed workspaces
 * (patches/workspaces.md). Settled workspaces stay findable through search and
 * Show settled, which load archived threads on demand.
 */
export const ManagedWorkspaceSelector = memo(function ManagedWorkspaceSelector(
  props: ManagedWorkspaceSelectorProps,
) {
  const gt = useGT();
  const composerFloatingLayerProps = useComposerMenuProps();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [showSettled, setShowSettled] = useState(false);
  const projectRefs = open ? [scopeProjectRef(props.environmentId, props.projectId)] : [];
  const threads = useAtomValue(environmentThreadShells.threadShellsForProjectRefsAtom(projectRefs));
  const archiveEnvironmentIds =
    open && (showSettled || query.trim().length > 0)
      ? [props.environmentId]
      : EMPTY_ENVIRONMENT_IDS;
  const archive = useArchivedThreadSnapshots(archiveEnvironmentIds);
  const workspaces = projectWorkspaceGroups({
    projectId: props.projectId,
    threads,
    archived: archive.snapshots,
    query,
    showSettled,
  });

  const isNew = props.effectiveEnvMode === "worktree" && props.activeWorktreePath === null;
  const label = props.forceNewWorktree
    ? gt`New workspace per model`
    : props.activeWorktreePath
      ? workspaceLabel(props.activeWorktreePath)
      : isNew
        ? gt`New workspace`
        : gt`Project checkout`;
  const Icon = props.activeWorktreePath ? FolderGitIcon : isNew ? FolderGit2Icon : FolderIcon;
  const icon = <Icon aria-hidden className="size-3 shrink-0" />;

  if (props.envLocked || props.forceNewWorktree) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              // The chips' 12px medium label at every size, as upstream's locked workspace chip.
              className="inline-flex h-7 min-w-0 shrink-0 items-center gap-1.25 border border-transparent px-2 text-caption text-muted-foreground sm:h-5.5 sm:text-meta"
              data-composer-context-control
              aria-label={label}
            />
          }
        >
          {icon}
          <ComposerContextLabel>{label}</ComposerContextLabel>
        </TooltipTrigger>
        <TooltipPopup>{label}</TooltipPopup>
      </Tooltip>
    );
  }

  const mode = isNew ? "new" : props.activeWorktreePath === null ? "checkout" : "";
  const chooseMode = (value: string) => {
    if (value !== "checkout") props.onEnvModeChange("worktree");
    else if (props.onSelectWorkspace !== undefined) props.onSelectWorkspace(null);
    else props.onEnvModeChange("local");
  };
  const chooseWorkspace = (path: string) => {
    const workspace = workspaces.find((candidate) => candidate.path === path);
    if (!workspace) return;
    props.onSelectWorkspace?.({ path: workspace.path, branch: workspace.branch });
  };
  return (
    <Menu open={open} onOpenChange={setOpen} modal={false}>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={<ComposerControl size="xs" />}
              data-pressed={open ? "" : undefined}
              className="min-w-0 shrink ps-2"
              aria-label={gt`Workspace: ${{ workspace: label }}`}
              data-composer-context-control
              data-composer-shortcut="composer.workspace"
            />
          }
        >
          {icon}
          <ComposerContextLabel>{label}</ComposerContextLabel>
          <ChevronDownIcon
            aria-hidden
            data-composer-chevron
            className="size-2.5 shrink-0 text-muted-foreground"
          />
        </TooltipTrigger>
        <TooltipPopup>{label}</TooltipPopup>
      </Tooltip>
      <MenuPopup
        spacing="relaxed"
        align="start"
        side="top"
        // Workspace choices and names need a consistent width regardless of the chip label.
        className="w-90"
        {...composerFloatingLayerProps}
        data-composer-run-context
      >
        <MenuGroup>
          <MenuGroupLabel>
            <T>Workspace</T>
          </MenuGroupLabel>
          <MenuRadioGroup value={mode} onValueChange={(value) => chooseMode(String(value))}>
            <MenuRadioItem value="new" closeOnClick>
              <FolderGit2Icon className="size-4 shrink-0 text-muted-foreground" />
              <span className="shrink-0">{gt`New workspace`}</span>
              <span className="min-w-0 truncate text-meta text-dim-foreground">
                {gt`A separate copy for this task`}
              </span>
            </MenuRadioItem>
            <MenuRadioItem value="checkout" closeOnClick>
              <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
              <span className="shrink-0">{gt`Project checkout`}</span>
            </MenuRadioItem>
          </MenuRadioGroup>
        </MenuGroup>
        {props.onSelectWorkspace !== undefined ? (
          <>
            <MenuSeparator />
            <MenuSearchInput
              aria-label={gt`Find workspace`}
              placeholder={gt`Find workspace…`}
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
            <MenuGroup className="max-h-60 overflow-y-auto">
              <MenuRadioGroup
                value={props.activeWorktreePath ?? ""}
                onValueChange={(value) => chooseWorkspace(String(value))}
              >
                {workspaces.map((workspace) => (
                  <MenuRadioItem key={workspace.key} value={workspace.path} closeOnClick>
                    <FolderGitIcon className="size-4 shrink-0 text-muted-foreground" />
                    <MenuItemLabel>{workspace.label}</MenuItemLabel>
                    <MenuItemDetail>
                      {gt`${plural(
                        { count: workspace.threadCount },
                        {
                          one: part`${{ count: workspace.threadCount }} thread`,
                          other: part`${{ count: workspace.threadCount }} threads`,
                        },
                      )}`}
                    </MenuItemDetail>
                    {workspace.runningCount > 0 ? (
                      <span className="shrink-0 text-meta text-dim-foreground">
                        {gt`${{ count: workspace.runningCount }} running`}
                      </span>
                    ) : workspace.settled ? (
                      <span className="shrink-0 text-meta text-dim-foreground">
                        {gt({ context: "workspace whose threads are all settled" })`Settled`}
                      </span>
                    ) : null}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
              {archive.isLoading ? (
                <MenuItem disabled>
                  <T>Loading settled workspaces…</T>
                </MenuItem>
              ) : workspaces.length === 0 ? (
                <MenuItem disabled>{archive.error ?? gt`No matching workspaces.`}</MenuItem>
              ) : null}
            </MenuGroup>
            <MenuCheckboxItem
              checked={showSettled}
              closeOnClick={false}
              onCheckedChange={setShowSettled}
            >
              <T>Show settled</T>
            </MenuCheckboxItem>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
});

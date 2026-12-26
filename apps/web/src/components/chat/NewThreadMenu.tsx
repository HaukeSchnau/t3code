import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { namesNewThreadMachine } from "@t3tools/client-runtime/state/worlds";
import { workspaceLabel } from "@t3tools/client-runtime/state/workspaces";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorldId } from "@t3tools/contracts/world";
import { T, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  EarthIcon,
  EllipsisIcon,
  FoldersIcon,
  MessageSquareDashedIcon,
  PlusIcon,
  ServerIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { openCommandPalette } from "~/commandPaletteBus";
import type { DraftId } from "~/composerDraftStore";
import { joinTaskWorld } from "~/lib/joinTaskWorld";
import { useNewThreadWorlds } from "~/lib/newThreadWorlds";
import { useServerConfigs } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { vcsEnvironment } from "~/state/vcs";
import { ComposerContextLabel } from "../ComposerContextLabel";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ComposerControl } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import { useDraftProjectMoves } from "./useDraftProjectMoves";

interface NewThreadControlsProps {
  readonly draftId: DraftId;
  readonly project: EnvironmentProject;
  readonly worktreePath: string | null;
  readonly automatic: boolean;
  readonly offersAutomatic: boolean;
  readonly machineLocked: boolean;
  readonly machineUnavailable: boolean;
  readonly machineChip: ReactNode;
  readonly machineItems: ReactNode;
}

function TaskWorldItems(props: {
  readonly draftId: DraftId;
  readonly environmentId: EnvironmentId;
  readonly area: WorldId;
  readonly worktreePath: string | null;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    vcsEnvironment.listTaskWorlds({
      environmentId: props.environmentId,
      input: { area: props.area },
    }),
  );
  return (
    <MenuGroup>
      <MenuGroupLabel>
        {gt({ context: "picking a fresh or existing Task World for a new thread" })`Task World`}
      </MenuGroupLabel>
      <MenuRadioGroup
        value={props.worktreePath ?? ""}
        onValueChange={(path: string) => joinTaskWorld(props.draftId, path || null)}
      >
        <MenuRadioItem value="" disabled={props.disabled} closeOnClick>
          <PlusIcon className="text-muted-foreground" />
          <span className="min-w-0 truncate">{gt`New Task World`}</span>
        </MenuRadioItem>
        {(query.data?.worlds ?? []).map((world) => (
          <MenuRadioItem key={world.path} value={world.path} disabled={props.disabled} closeOnClick>
            <EarthIcon className="text-muted-foreground" />
            <span className="min-w-0 truncate" dir="ltr">
              {world.slug}
            </span>
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
    </MenuGroup>
  );
}

export function NewThreadControls(props: NewThreadControlsProps) {
  const gt = useGT();
  const m = useMessages();
  const { draftId, project, worktreePath } = props;
  const menuProps = useComposerMenuProps();
  const worlds = useNewThreadWorlds(usePrimaryEnvironmentId());
  const serverConfigs = useServerConfigs();
  const { isScratchDraft, offersScratch, selectProject, startScratch } = useDraftProjectMoves(
    draftId,
    scopeProjectRef(project.environmentId, project.id),
  );
  if (worlds.length === 0) return props.machineChip;

  const area = project.world ?? null;
  const showsMachine =
    area === null ||
    namesNewThreadMachine({
      environmentId: project.environmentId,
      defaultEnvironmentId: worlds.find(({ id }) => id === area)?.project.environmentId,
      connected: !props.machineUnavailable,
      automatic: props.automatic,
      offersAutomatic: props.offersAutomatic,
    });
  const joinsTaskWorlds =
    area !== null &&
    serverConfigs.get(project.environmentId)?.settings.worlds?.[area]?.mode === "task";
  const taskWorldItems = joinsTaskWorlds ? (
    <TaskWorldItems
      draftId={draftId}
      environmentId={project.environmentId}
      area={area}
      worktreePath={worktreePath}
      disabled={props.machineLocked}
    />
  ) : null;
  const joined = taskWorldItems !== null && worktreePath !== null;
  const joinedLabel = joined ? workspaceLabel(worktreePath, m) : "";

  return (
    <>
      <Menu modal={false}>
        <SharedTooltipTrigger
          render={
            <MenuTrigger
              render={<ComposerControl size="xs" />}
              aria-label={gt`More places to start this thread`}
              data-composer-context-control
              data-composer-shortcut={
                showsMachine || !props.machineItems ? undefined : "composer.host"
              }
            />
          }
          label={gt`More places to start this thread`}
        >
          <EllipsisIcon aria-hidden className="size-3.5" />
        </SharedTooltipTrigger>
        <MenuPopup align="start" side="top" className="w-60" {...menuProps}>
          {offersScratch ? (
            <MenuItem disabled={isScratchDraft} onClick={() => void startScratch()}>
              <MessageSquareDashedIcon />
              {gt`No project`}
            </MenuItem>
          ) : null}
          <MenuItem
            onClick={() =>
              openCommandPalette({
                open: "new-thread-in",
                onSelectProject: (picked) => void selectProject(picked),
              })
            }
          >
            <FoldersIcon />
            {gt`All projects…`}
          </MenuItem>
          {props.machineItems || taskWorldItems ? <MenuSeparator /> : null}
          {props.machineItems ? (
            <MenuSub>
              <MenuSubTrigger>
                <ServerIcon />
                <T>Run on</T>
              </MenuSubTrigger>
              <MenuSubPopup className="w-72" {...menuProps}>
                {props.machineItems}
              </MenuSubPopup>
            </MenuSub>
          ) : null}
          {taskWorldItems ? (
            <MenuSub>
              <MenuSubTrigger>
                <EarthIcon />
                {gt`Join a Task World`}
              </MenuSubTrigger>
              <MenuSubPopup className="w-72" {...menuProps}>
                {taskWorldItems}
              </MenuSubPopup>
            </MenuSub>
          ) : null}
        </MenuPopup>
      </Menu>
      {showsMachine ? props.machineChip : null}
      {joined ? (
        <Menu modal={false}>
          <SharedTooltipTrigger
            render={
              <MenuTrigger
                render={<ComposerControl size="xs" />}
                className="min-w-0"
                aria-label={gt`Task World: ${{ label: joinedLabel }}`}
                data-composer-context-control
              />
            }
            label={gt`Task World: ${{ label: joinedLabel }}`}
          >
            <EarthIcon aria-hidden className="size-3 shrink-0" />
            <ComposerContextLabel>
              <bdi dir="ltr">{joinedLabel}</bdi>
            </ComposerContextLabel>
            <ChevronDownIcon
              aria-hidden
              data-composer-chevron
              className="size-2.5 shrink-0 text-muted-foreground"
            />
          </SharedTooltipTrigger>
          <MenuPopup align="start" side="top" className="w-72" {...menuProps}>
            {taskWorldItems}
          </MenuPopup>
        </Menu>
      ) : null}
    </>
  );
}

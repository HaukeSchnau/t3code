import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorldId, WorldListItem } from "@t3tools/contracts/world";
import { CheckIcon, EarthIcon, PlusIcon } from "lucide-react";
import { useGT, plural, part } from "gt-react";
import { useEnvironmentQuery } from "../../state/query";
import { vcsEnvironment } from "../../state/vcs";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

/**
 * Lets a new draft thread in a world project either start a fresh Task World (default, zero extra
 * clicks) or join an existing Task World on this host to collaborate in it.
 */
export function TaskWorldPicker(props: {
  environmentId: EnvironmentId;
  area: WorldId;
  selectedWorktreePath: string | null;
  disabled?: boolean;
  onSelectWorktreePath: (worktreePath: string | null) => void;
}) {
  const query = useEnvironmentQuery(
    vcsEnvironment.listTaskWorlds({
      environmentId: props.environmentId,
      input: { area: props.area },
    }),
  );
  const worlds = query.data?.worlds ?? [];
  return (
    <TaskWorldPickerContent
      worlds={worlds}
      selectedWorktreePath={props.selectedWorktreePath}
      {...(props.disabled === undefined ? {} : { disabled: props.disabled })}
      onSelectWorktreePath={props.onSelectWorktreePath}
    />
  );
}

export function TaskWorldPickerContent(props: {
  worlds: ReadonlyArray<WorldListItem>;
  selectedWorktreePath: string | null;
  disabled?: boolean;
  onSelectWorktreePath: (worktreePath: string | null) => void;
}) {
  const gt = useGT();
  if (props.worlds.length === 0 && props.selectedWorktreePath === null) return null;

  return (
    <ThreadDetailsSection
      headingId="thread-details-task-world-picker-heading"
      title={gt({ context: "picking a fresh or existing Task World for a new thread" })`Task World`}
    >
      <ul className="m-0 flex list-none flex-col p-0">
        <li className="flex min-h-9 min-w-0 items-center gap-2.5 ps-2.5 pe-1 py-1.5">
          <PlusIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-sm font-medium leading-4 text-foreground/85">
              {gt`New Task World`}
            </span>
            <span className="text-2xs leading-4 text-muted-foreground">
              {gt`Fresh directory for this thread`}
            </span>
          </span>
          <ThreadDetailsControl
            part="meta"
            tone="primary"
            aria-label={props.selectedWorktreePath === null ? gt`New Task World` : undefined}
            aria-pressed={props.selectedWorktreePath === null}
            disabled={props.disabled === true}
            onClick={() => props.onSelectWorktreePath(null)}
          >
            {props.selectedWorktreePath === null ? (
              <CheckIcon aria-hidden className="size-3.5" />
            ) : (
              gt`Use`
            )}
          </ThreadDetailsControl>
        </li>
        {props.worlds.map((world) => {
          const selected = props.selectedWorktreePath === world.path;
          const repoLabel =
            world.repos.length > 0
              ? gt`${plural({ count: world.repos.length }, { one: part`${{ count: world.repos.length }} repo`, other: part`${{ count: world.repos.length }} repos` })}`
              : gt`Empty`;
          const threadLabel =
            world.threadCount > 0
              ? gt`${plural({ count: world.threadCount }, { one: part`${{ count: world.threadCount }} thread`, other: part`${{ count: world.threadCount }} threads` })}`
              : null;
          return (
            <li
              key={world.path}
              className="flex min-h-9 min-w-0 items-center gap-2.5 ps-2.5 pe-1 py-1.5"
            >
              <EarthIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate text-sm font-medium leading-4 text-foreground/85">
                  {world.slug}
                </span>
                <span className="flex flex-wrap items-center gap-x-2 text-2xs leading-4 text-muted-foreground">
                  <span>{repoLabel}</span>
                  {threadLabel !== null ? <span>{threadLabel}</span> : null}
                </span>
              </span>
              <ThreadDetailsControl
                part="meta"
                tone="primary"
                aria-label={selected ? world.slug : undefined}
                aria-pressed={selected}
                disabled={props.disabled === true}
                onClick={() => props.onSelectWorktreePath(world.path)}
              >
                {selected ? <CheckIcon aria-hidden className="size-3.5" /> : gt`Join`}
              </ThreadDetailsControl>
            </li>
          );
        })}
      </ul>
    </ThreadDetailsSection>
  );
}

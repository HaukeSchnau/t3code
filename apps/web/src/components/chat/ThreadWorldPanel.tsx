import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  worldHomeChangeKeepable,
  worldHomeChangeKindLabel,
  worldHomePath,
  worldRefusalLabel,
  worldRepoName,
  worldRepoWork,
  worldServersLabel,
  worldSummary,
  worldUsageLabels,
} from "@t3tools/client-runtime/state/worlds";
import type { EnvironmentId, ThreadId, WorldHomeChange } from "@t3tools/contracts";
import {
  BanIcon,
  EarthIcon,
  FilePenIcon,
  FilePlusIcon,
  FileXIcon,
  FolderGit2Icon,
  FolderIcon,
  HouseIcon,
  MemoryStickIcon,
  NetworkIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { useGT, useMessages } from "gt-react";

import { m } from "~/i18n/messages";
import { formatBytes } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsEnvironment } from "../../state/vcs";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

const REFUSALS_SHOWN = 3;

const HOME_CHANGE_ICONS = {
  added: FilePlusIcon,
  changed: FilePenIcon,
  deleted: FileXIcon,
} satisfies Record<WorldHomeChange["kind"], unknown>;

/**
 * A thread world's repos, the work in them no remote has, refused checkouts, its usage, and the
 * home files only it sees until they are kept on the host (patches/worlds.md).
 */
export function ThreadWorldPanel(props: {
  environmentId: EnvironmentId;
  /** Null for a draft, which has no thread world to keep files from. */
  threadId: ThreadId | null;
  cwd: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const status = useEnvironmentQuery(
    vcsEnvironment.status({ environmentId: props.environmentId, input: { cwd: props.cwd } }),
  );
  const canKeep = useAtomValue(
    vcsEnvironment.keepWorldHomeFile.permissionAtom(props.environmentId),
  );
  const keepHomeFile = useAtomCommand(vcsEnvironment.keepWorldHomeFile, { reportFailure: false });
  const [keepingPath, setKeepingPath] = useState<string | null>(null);
  const world = status.data?.world;
  if (world === undefined) return null;
  const usage =
    world.usage === undefined ? null : worldUsageLabels(world.usage, formatBytes, messages);
  const home = world.home;
  const threadId = props.threadId;

  const keep = async (path: string) => {
    if (threadId === null || keepingPath !== null) return;
    setKeepingPath(path);
    const result = await keepHomeFile({
      environmentId: props.environmentId,
      input: { threadId, path },
    });
    setKeepingPath(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not keep {path} on the host", { path: worldHomePath(path) }),
          description: thrownErrorMessage(error, m) ?? String(error),
        }),
      );
    }
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-world-heading"
      title={gt("World", { $context: "a thread's isolated set of repository checkouts" })}
    >
      <ul className="m-0 flex list-none flex-col p-0">
        <Row
          icon={<EarthIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />}
          title={world.path}
          detail={worldSummary(world, messages)}
          warn={!world.available}
        />
        {usage ? (
          <Row
            icon={<MemoryStickIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />}
            title={usage.memory}
            detail={usage.detail}
          />
        ) : null}
        {world.address === undefined ? null : (
          <Row
            icon={<NetworkIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />}
            title={worldServersLabel(world.address, messages)}
            detail={null}
          />
        )}
        {world.repos.map((repo) => {
          const work = worldRepoWork(repo, messages);
          const Icon = repo.checkedOut ? FolderGit2Icon : FolderIcon;
          return (
            <Row
              key={repo.repo}
              icon={<Icon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />}
              title={worldRepoName(repo)}
              detail={
                work ?? (repo.checkedOut ? gt("Checked out, every remote has it") : gt("Read only"))
              }
              warn={work !== null}
            />
          );
        })}
        {world.refusals.slice(0, REFUSALS_SHOWN).map((refusal) => (
          <Row
            key={`${refusal.at}:${refusal.repo}`}
            icon={<BanIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />}
            title={gt("Checkout refused")}
            detail={worldRefusalLabel(refusal, messages)}
            warn
          />
        ))}
        {home !== undefined && (home.changes.length > 0 || home.omitted > 0) ? (
          <>
            <Row
              icon={<HouseIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />}
              title={gt("Home changes")}
              detail={gt("Only this thread sees them until you keep them on the host")}
            />
            {home.changes.map((change) => {
              const Icon = HOME_CHANGE_ICONS[change.kind];
              const path = worldHomePath(change.path);
              return (
                <Row
                  key={change.path}
                  icon={<Icon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />}
                  title={path}
                  detail={worldHomeChangeKindLabel(change.kind, messages)}
                  action={
                    canKeep && threadId !== null && worldHomeChangeKeepable(change) ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <ThreadDetailsControl
                              part="meta"
                              tone="primary"
                              aria-label={gt("Keep {path} on the host", { path })}
                              disabled={keepingPath !== null}
                              onClick={() => void keep(change.path)}
                            />
                          }
                        >
                          {keepingPath === change.path ? gt("Keeping…") : gt("Keep on host")}
                        </TooltipTrigger>
                        <TooltipPopup side="left">
                          {gt("Copy this thread's version into the host's home")}
                        </TooltipPopup>
                      </Tooltip>
                    ) : null
                  }
                />
              );
            })}
            {home.omitted > 0 ? (
              <li className="ps-9 pe-1 pb-1.5 text-2xs leading-4 text-muted-foreground">
                {gt("and {count} more", { count: home.omitted })}
              </li>
            ) : null}
          </>
        ) : null}
      </ul>
    </ThreadDetailsSection>
  );
}

function Row(props: {
  icon: ReactNode;
  title: string;
  detail: string | null;
  warn?: boolean;
  action?: ReactNode;
}) {
  return (
    <li className="flex min-w-0 items-start gap-2.5 px-2.5 py-1.5">
      <span className="pt-px">{props.icon}</span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-sm font-medium leading-4 text-foreground/85">
          {props.title}
        </span>
        {props.detail === null ? null : (
          <span
            className={cn(
              "text-2xs leading-4 [overflow-wrap:anywhere]",
              props.warn ? "text-warning" : "text-muted-foreground",
            )}
          >
            {props.detail}
          </span>
        )}
      </span>
      {props.action}
    </li>
  );
}

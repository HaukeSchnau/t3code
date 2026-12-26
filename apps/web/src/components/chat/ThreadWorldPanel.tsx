import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  worldEnterCommand,
  worldHomeChangeKeepable,
  worldHomeChangeKindLabel,
  worldHomePath,
  worldRefusalLabel,
  worldRepoName,
  worldRepoWork,
  worldRepoWorktreesLabel,
  worldServersLabel,
  worldSummary,
  worldUsageLabels,
} from "@t3tools/client-runtime/state/worlds";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorldHomeChange, WorldThreadStatus } from "@t3tools/contracts/world";
import { useNavigate } from "@tanstack/react-router";
import {
  BanIcon,
  CheckIcon,
  CopyIcon,
  EarthIcon,
  FilePenIcon,
  FilePlusIcon,
  FileXIcon,
  FolderGit2Icon,
  FolderIcon,
  HouseIcon,
  MemoryStickIcon,
  NetworkIcon,
  TerminalIcon,
  UsersIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useGT, useMessages } from "gt-react";
import { formatBytes } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsEnvironment } from "../../state/vcs";
import { buildThreadRouteParams } from "../../threadRoutes";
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
 * A thread world's repos, collaborating threads, `world enter` command, unpushed work, refused
 * checkouts, usage, and (for legacy thread worlds) home files until kept on the host.
 */
export function ThreadWorldPanel(props: {
  environmentId: EnvironmentId;
  /** Null for a draft, which has no thread world to keep files from. */
  threadId: ThreadId | null;
  cwd: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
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
          title: gt`Could not keep ${{ path: worldHomePath(path) }} on the host`,
          description: thrownErrorMessage(error, messages) ?? String(error),
        }),
      );
    }
  };

  return (
    <ThreadWorldPanelContent
      world={world}
      threadId={threadId}
      canKeep={canKeep}
      keepingPath={keepingPath}
      onKeep={keep}
      onOpenThread={(targetThreadId) =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams({
            environmentId: props.environmentId,
            threadId: targetThreadId,
          }),
        })
      }
    />
  );
}

export function ThreadWorldPanelContent(props: {
  world: WorldThreadStatus;
  threadId: ThreadId | null;
  canKeep: boolean;
  keepingPath: string | null;
  onKeep: (path: string) => Promise<void>;
  onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [copiedEnter, setCopiedEnter] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the copied-confirmation timer on unmount
  useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
    },
    [],
  );
  const { world, threadId, canKeep, keepingPath, onKeep, onOpenThread } = props;
  const usage =
    world.usage === undefined ? null : worldUsageLabels(world.usage, formatBytes, messages);
  const home = world.home;
  const enterCommand = world.slug === undefined ? null : worldEnterCommand(world.path);
  const members = world.threads ?? [];

  const copyEnterCommand = async () => {
    if (enterCommand === null) return;
    try {
      await navigator.clipboard.writeText(enterCommand);
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
      setCopiedEnter(true);
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        setCopiedEnter(false);
      }, 1_500);
    } catch {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy command`,
          description: enterCommand,
        }),
      );
    }
  };

  const headerTitle = world.slug ?? world.path;
  const headerBadge = world.worker;

  return (
    <ThreadDetailsSection
      headingId="thread-details-world-heading"
      title={
        world.slug !== undefined
          ? gt({ context: "a collaborative Task World directory" })`Task World`
          : gt({ context: "a thread's isolated set of repository checkouts" })`World`
      }
    >
      <ul className="m-0 flex list-none flex-col p-0">
        <Row
          icon={<EarthIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />}
          title={headerTitle}
          {...(headerBadge === undefined ? {} : { badge: headerBadge })}
          detail={worldSummary(world, messages)}
          warn={!world.available}
        />
        {enterCommand !== null ? (
          <Row
            icon={<TerminalIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />}
            title={enterCommand}
            detail={world.path}
            monoTitle
            action={
              <Tooltip>
                <TooltipTrigger
                  render={
                    <ThreadDetailsControl
                      part="meta"
                      tone="primary"
                      aria-label={gt`Copy ${{ command: enterCommand }}`}
                      onClick={() => void copyEnterCommand()}
                    />
                  }
                >
                  {copiedEnter ? (
                    <CheckIcon aria-hidden className="size-3.5" />
                  ) : (
                    <CopyIcon aria-hidden className="size-3.5" />
                  )}
                </TooltipTrigger>
                <TooltipPopup side="left">
                  {copiedEnter ? gt`Copied` : gt`Copy shell command`}
                </TooltipPopup>
              </Tooltip>
            }
          />
        ) : null}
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
          const worktrees = worldRepoWorktreesLabel(repo.worktrees, messages);
          const Icon = repo.checkedOut ? FolderGit2Icon : FolderIcon;
          return (
            <Row
              key={repo.repo}
              icon={<Icon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />}
              title={worldRepoName(repo)}
              detail={
                work ?? (repo.checkedOut ? gt`Checked out, every remote has it` : gt`Read only`)
              }
              {...(worktrees === null ? {} : { subdetail: worktrees })}
              warn={work !== null}
            />
          );
        })}
        {members.length > 1 ? (
          <>
            <Row
              icon={<UsersIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />}
              title={gt`Collaborating threads`}
              detail={gt`${{ count: members.length }} threads share this Task World`}
            />
            {members.map((member) => {
              const isCurrent = threadId !== null && member.threadId === threadId;
              const roleLabel = member.worker !== undefined ? member.worker : gt`Lead`;
              return (
                <Row
                  key={member.threadId}
                  icon={<span aria-hidden className="size-3.5 shrink-0" />}
                  title={member.title}
                  {...(isCurrent ? { badge: gt`This thread` } : {})}
                  detail={roleLabel}
                  action={
                    !isCurrent ? (
                      <ThreadDetailsControl
                        part="meta"
                        tone="primary"
                        onClick={() => onOpenThread(member.threadId)}
                      >
                        {gt`Open`}
                      </ThreadDetailsControl>
                    ) : null
                  }
                />
              );
            })}
          </>
        ) : null}
        {world.refusals.slice(0, REFUSALS_SHOWN).map((refusal) => (
          <Row
            key={`${refusal.at}:${refusal.repo}`}
            icon={<BanIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />}
            title={gt`Checkout refused`}
            detail={worldRefusalLabel(refusal, messages)}
            warn
          />
        ))}
        {home !== undefined && (home.changes.length > 0 || home.omitted > 0) ? (
          <>
            <Row
              icon={<HouseIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />}
              title={gt`Home changes`}
              detail={gt`Only this thread sees them until you keep them on the host`}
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
                              aria-label={gt`Keep ${{ path }} on the host`}
                              disabled={keepingPath !== null}
                              onClick={() => void onKeep(change.path)}
                            />
                          }
                        >
                          {keepingPath === change.path ? gt`Keeping…` : gt`Keep on host`}
                        </TooltipTrigger>
                        <TooltipPopup side="left">
                          {gt`Copy this thread's version into the host's home`}
                        </TooltipPopup>
                      </Tooltip>
                    ) : null
                  }
                />
              );
            })}
            {home.omitted > 0 ? (
              <li className="ps-9 pe-1 pb-1.5 text-2xs leading-4 text-muted-foreground">
                {gt`and ${{ count: home.omitted }} more`}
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
  badge?: string;
  detail: string | null;
  subdetail?: string;
  warn?: boolean;
  monoTitle?: boolean;
  action?: ReactNode;
}) {
  return (
    <li className="flex min-w-0 items-start gap-2.5 px-2.5 py-1.5">
      <span className="pt-px">{props.icon}</span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "truncate text-sm font-medium leading-4 text-foreground/85",
              props.monoTitle && "font-mono text-xs",
            )}
          >
            {props.title}
          </span>
          {props.badge === undefined ? null : (
            <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-3xs leading-none text-muted-foreground">
              {props.badge}
            </span>
          )}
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
        {props.subdetail === undefined ? null : (
          <span className="text-2xs leading-4 text-muted-foreground [overflow-wrap:anywhere]">
            {props.subdetail}
          </span>
        )}
      </span>
      {props.action}
    </li>
  );
}

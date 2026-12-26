import type { EnvironmentId, ThreadId, ThreadAskId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderGoal,
  OrchestrationV2ProviderSession,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  sideThreadOpenIntentOf,
  type SideThreadOpenIntent,
} from "@t3tools/client-runtime/side-thread";
import {
  compactBackgroundWorkLabels,
  presentPendingBackgroundWork,
  presentProviderGoal,
  providerGoalControls,
  type RunStopPresentation,
  waitCheckInLabel,
} from "@t3tools/client-runtime/state/thread-execution";
import { childThreadInputsTitle } from "@t3tools/client-runtime/state/threads";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import type { ThreadOpenAsk, ThreadAskOption } from "@t3tools/contracts/threadAsks";
import { isAgentWatchTask } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import { mSource, msg, T, Var } from "gt-react";
import {
  CircleDashedIcon,
  CircleStopIcon,
  GitBranchIcon,
  MessageCircleIcon,
  ShieldQuestionIcon,
  TargetIcon,
  TerminalIcon,
  TriangleAlertIcon,
  MessageCircleQuestionIcon,
} from "lucide-react";
import { Fragment } from "react";
import type { MessageResolver } from "~/i18n/messages";
import { tickLiveDuration, tickTextContent } from "~/lib/tickTextContent";
import { isMacPlatform } from "~/lib/utils";
import { BackgroundWorkDetailsPanel, BackgroundWorkDetailsTrigger } from "./BackgroundWorkDetails";
import { UserExclamationIcon } from "../UserExclamationIcon";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import type { ThreadNowItem } from "./ThreadNow";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { LinkedText } from "../LinkedText";
import { AskOptionText } from "../needsYou/AskOptionText";

export function extensionStatusBannerItem(
  statuses: NonNullable<OrchestrationV2ProviderSession["extensionStatuses"]>,
): ComposerBannerStackItem | null {
  if (statuses.length === 0) return null;
  return {
    id: "pi-extension-status",
    variant: "default",
    icon: <span>▸</span>,
    // oxlint-disable-next-line t3code/no-dot-separated-text -- Main's Pi extension status line; the redesign restyles it later.
    title: <output>{`Pi · ${statuses.map((status) => status.text).join(" · ")}`}</output>,
  };
}

/** Subagents and side chats waiting on the user, unless the parent is itself waiting on them. */
export function childInputNowItem(
  input: {
    readonly childThreadInputs: ReadonlyArray<EnvironmentThreadShell>;
    readonly parentAwaitingUser: boolean;
    // A task delegated to a linked environment lives there, not where the parent runs.
    readonly onOpenThread: (
      threadId: ThreadId,
      environmentId: EnvironmentId,
      intent?: SideThreadOpenIntent,
    ) => void;
  },
  resolve: MessageResolver = mSource,
): (ThreadNowItem & { readonly waitingLabel: string }) | null {
  const { childThreadInputs, onOpenThread } = input;
  const first = childThreadInputs[0];
  if (!first || input.parentAwaitingUser) return null;
  return {
    id: `child-input:${first.id}`,
    // The only line at the end of the timeline that needs you gets the info color.
    icon: first.hasPendingApprovals ? (
      <ShieldQuestionIcon className="text-info-foreground" />
    ) : (
      <MessageCircleIcon className="text-info-foreground" />
    ),
    title: childThreadInputsTitle(childThreadInputs, resolve),
    waitingLabel: childThreadInputs.every((child) => child.lineage.sideChat === true)
      ? resolve(msg("Side chat waiting"))
      : resolve(msg("Subagent waiting")),
    description: childThreadInputs.map((child, index) => (
      <Fragment key={child.id}>
        {index > 0 ? " " : null}
        <span className="whitespace-nowrap">
          <InlineButton
            tone="muted"
            onClick={(event) =>
              onOpenThread(
                child.id,
                child.environmentId,
                sideThreadOpenIntentOf(event, isMacPlatform(navigator.platform)),
              )
            }
          >
            {child.title}
          </InlineButton>
          {index < childThreadInputs.length - 1 ? "," : null}
        </span>
      </Fragment>
    )),
    actions: (
      <Button
        size="xs"
        variant="ghost-muted"
        onClick={(event) =>
          onOpenThread(
            first.id,
            first.environmentId,
            sideThreadOpenIntentOf(event, isMacPlatform(navigator.platform)),
          )
        }
      >
        {first.hasPendingApprovals ? <T>Open approval</T> : <T>Open question</T>}
      </Button>
    ),
  };
}

/** What an agent asked in this thread, when no request of the thread's own waits. */
export function askNowItem(
  input: {
    readonly ask: ThreadOpenAsk;
    /** A lost question's questions and choices beyond its line (`lostQuestionDetail`). */
    readonly lostQuestion: string | null;
    /** The ask's options with what each means (`askOptions`). */
    readonly options: ReadonlyArray<ThreadAskOption>;
    /**
     * The page version the line shows and opens (`askPageVersion`): the one paired with the ask's
     * current line, when the loaded timeline holds it.
     */
    readonly page: { readonly attachmentId: string; readonly title: string } | null;
    readonly canOperate: boolean;
    readonly onOpenPage: (renderId: string, attachmentId: string) => void;
    readonly onJumpToPage: (renderId: string, attachmentId: string) => void;
    readonly onDismiss: (askId: ThreadAskId) => void;
    /** Sends one of the ask's options as the reply to it. */
    readonly onAnswer: (ask: ThreadOpenAsk, option: string) => void;
    /** An option of the ask went out; the others wait until the ask ends or the send failed. */
    readonly answering?: boolean;
  },
  resolve: MessageResolver = mSource,
): ThreadNowItem {
  const { ask, options, page, onOpenPage, onJumpToPage, onDismiss, onAnswer } = input;
  const renderId = ask.source.type === "page" ? ask.source.renderId : null;
  return {
    id: `ask:${ask.id}`,
    icon: <MessageCircleQuestionIcon className="text-info-foreground" />,
    title:
      renderId === null ? (
        <LinkedText text={ask.text} />
      ) : page === null ? (
        resolve(msg("A page is waiting for you"))
      ) : (
        resolve(msg`${{ page: page.title }} is waiting for you`)
      ),
    description:
      renderId === null ? ask.why && <LinkedText text={ask.why} /> : <LinkedText text={ask.text} />,
    children:
      input.lostQuestion !== null || (input.canOperate && options.length > 0) ? (
        <div className="flex flex-col gap-1.5 pt-0.5">
          {input.lostQuestion === null ? null : (
            <p className="whitespace-pre-wrap wrap-anywhere text-meta text-muted-foreground">
              <LinkedText text={input.lostQuestion} />
            </p>
          )}
          {input.canOperate && options.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {options.map((option) => (
                <Button
                  key={option.label}
                  size="sm-multiline"
                  variant="secondary"
                  disabled={input.answering === true}
                  onClick={() => onAnswer(ask, option.label)}
                >
                  <AskOptionText option={option} />
                </Button>
              ))}
            </div>
          ) : null}
        </div>
      ) : undefined,
    actions: (
      <>
        {renderId !== null && page !== null ? (
          <>
            <InlineButton onClick={() => onOpenPage(renderId, page.attachmentId)}>
              <T context="verb, opens the page">Open</T>
            </InlineButton>
            <InlineButton tone="muted" onClick={() => onJumpToPage(renderId, page.attachmentId)}>
              <T>Jump to it</T>
            </InlineButton>
          </>
        ) : null}
        {input.canOperate ? (
          <InlineButton tone="muted" onClick={() => onDismiss(ask.id)}>
            <T context="verb, skip the agent's question">Skip</T>
          </InlineButton>
        ) : null}
      </>
    ),
  };
}

/** The thread's goal, for the end of the timeline. */
export function goalNowItem(
  input: {
    readonly threadId: ThreadId;
    readonly goal: OrchestrationV2ProviderGoal;
    /** The driver of the thread's provider; it decides which controls the server accepts. */
    readonly driver: ProviderDriverKind | null;
    readonly isWorking: boolean;
    readonly onSendCommand: (text: string, failureMessage: string) => Promise<void>;
    readonly locale: string | undefined;
  },
  resolve: MessageResolver = mSource,
): ThreadNowItem {
  const { isWorking, onSendCommand } = input;
  const presentation = presentProviderGoal(input.goal, isWorking, resolve, input.locale);
  const controls = providerGoalControls({
    goal: input.goal,
    driver: input.driver,
    busy: isWorking,
  });
  return {
    id: `goal:${input.threadId}`,
    icon: <TargetIcon />,
    title: (
      <Popover>
        <PopoverTrigger openOnHover render={<InlineButton className="min-w-0 max-w-full" />}>
          <span className="min-w-0 truncate">
            {presentation.title}
            {presentation.usage === null ? null : <> {presentation.usage}</>}
          </span>
        </PopoverTrigger>
        <PopoverPopup
          side="top"
          width="md"
          padding="compact"
          aria-label={resolve(msg("Goal objective"))}
        >
          <p className="whitespace-pre-wrap wrap-anywhere text-body">{presentation.objective}</p>
        </PopoverPopup>
      </Popover>
    ),
    description: presentation.objective,
    actions: controls.canClear ? (
      <>
        {controls.canResume ? (
          <Button
            size="xs"
            variant="ghost-muted"
            onClick={() =>
              void onSendCommand("/goal resume", resolve(msg("Failed to resume goal.")))
            }
          >
            <T context="verb, resumes the goal">Resume</T>
          </Button>
        ) : null}
        <Button
          size="xs"
          variant="ghost-muted"
          onClick={() => void onSendCommand("/goal clear", resolve(msg("Failed to clear goal.")))}
        >
          <T context="verb, clears the goal">Clear</T>
        </Button>
      </>
    ) : undefined,
  };
}

/** A Stop the provider has not finished; Force stop once it stops answering. */
export function runStopNowItem(input: {
  readonly resolve: MessageResolver;
  readonly locale: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly stop: RunStopPresentation;
  readonly canForceStop: boolean;
  readonly forceStopping: boolean;
  readonly onForceStop: () => void;
}): ThreadNowItem {
  const unresponsive = input.stop.state === "unresponsive";
  const requestedAtMs = Date.parse(input.stop.requestedAt);
  return {
    id: `run-stop:${input.threadId}`,
    icon: unresponsive ? (
      <TriangleAlertIcon className="text-warning-foreground" />
    ) : (
      <CircleStopIcon />
    ),
    title: unresponsive ? (
      <T>Agent not responding to Stop</T>
    ) : (
      <T context="run status">Stopping</T>
    ),
    description: unresponsive ? (
      <T>It may be short on memory. Force stop kills its processes.</T>
    ) : undefined,
    actions: (
      <>
        <span
          ref={tickLiveDuration(input.environmentId, requestedAtMs, input.resolve, input.locale)}
          className="tabular-nums"
        />
        {unresponsive && input.canForceStop ? (
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={input.forceStopping}
            onClick={input.onForceStop}
          >
            {input.forceStopping ? <T>Force stopping...</T> : <T>Force stop</T>}
          </Button>
        ) : null}
      </>
    ),
  };
}

/**
 * Background commands and subagents, for the end of the timeline. Work only the user can finish
 * gets its own line, so it never hides among dev servers and watchers.
 */
export function backgroundWorkNowItems(
  input: BackgroundWorkNowInput,
  resolve: MessageResolver = mSource,
): { readonly userAction: ThreadNowItem | null; readonly background: ThreadNowItem | null } {
  const forUser = input.tasks.filter((task) => task.needsUserAction === true);
  const background = input.tasks.filter((task) => task.needsUserAction !== true);
  return {
    // One Stop interrupts the whole run, so it goes on one line only. Agent watches offer none.
    userAction: backgroundWorkNowItem(
      { ...input, tasks: forUser, showStop: background.every(isAgentWatchTask) },
      true,
      resolve,
    ),
    background: backgroundWorkNowItem(
      { ...input, tasks: background, showStop: true },
      false,
      resolve,
    ),
  };
}

interface BackgroundWorkNowInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly turnItems: ThreadStructure["turnItems"];
  /** When T3 next wakes the quiet thread to check on what it waits for, if it will. */
  readonly checkInAt?: string | null;
  readonly locale: string | undefined;
  readonly stopDisabled: boolean;
  readonly stopping: boolean;
  readonly onStop: () => Promise<void>;
  readonly onOpenThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId,
    intent?: SideThreadOpenIntent,
  ) => void;
}

function backgroundWorkNowItem(
  input: BackgroundWorkNowInput & { readonly showStop: boolean },
  forUser: boolean,
  resolve: MessageResolver,
): ThreadNowItem | null {
  const { onOpenThread } = input;
  const presentation = presentPendingBackgroundWork(input.tasks, resolve);
  if (presentation === null) return null;
  const rows = presentation.items.map((task) => {
    const itemKey =
      input.tasks.find((pending) => pending.taskId === task.taskId)?.nativeItemId ?? task.taskId;
    // Same key derivePendingBackgroundWork gives turn-item tasks; subagent items carry progress.
    const item = input.turnItems.findLast(
      (candidate) => (candidate.nativeItemRef?.nativeId || candidate.id) === itemKey,
    );
    const subagent = item?.type === "subagent" ? item : undefined;
    return {
      task,
      taskId: task.taskId,
      kind: task.kind,
      label:
        item?.type === "command_execution" && commandDisplayText(item.input) === task.label ? (
          <span className="font-mono in-data-[slot=popover-popup]:whitespace-pre-wrap">
            {task.label}
          </span>
        ) : task.label.includes("\n") ? (
          <span className="in-data-[slot=popover-popup]:whitespace-pre-wrap">{task.label}</span>
        ) : (
          task.label
        ),
      activity: subagent?.progress?.replace(/\s+/gu, " ").trim() || null,
      startedAtMs: item?.startedAt
        ? DateTime.toEpochMillis(item.startedAt)
        : task.startedAt
          ? Date.parse(task.startedAt)
          : null,
      updatedAtMs: subagent ? DateTime.toEpochMillis(subagent.updatedAt) : 0,
    };
  });
  const [only] = rows.length === 1 ? rows : [];
  const newest = rows
    .filter((row) => row.activity)
    .toSorted((left, right) => right.updatedAtMs - left.updatedAtMs)[0];
  const isCommand = (row: (typeof rows)[number]) => row.task.kind !== "subagent";
  const startedAtMs =
    only?.startedAtMs ?? (presentation.since === null ? null : Date.parse(presentation.since));
  const checkInAt = presentation.waiting ? (input.checkInAt ?? null) : null;
  return {
    id: `${forUser ? "user-action" : "background-work"}:${input.threadId}`,
    icon: forUser ? (
      <UserExclamationIcon className="text-info-foreground" />
    ) : rows.every(isCommand) ? (
      <TerminalIcon />
    ) : (
      <CircleDashedIcon />
    ),
    title: forUser ? (
      <T>Waiting on you</T>
    ) : only && typeof only.label !== "string" && only.task.label !== only.task.kind ? (
      <>
        {presentation.waiting
          ? resolve(msg({ context: "status of background work" })`Waiting`)
          : resolve(msg({ context: "status of background work" })`Running`)}{" "}
        {only.label}
      </>
    ) : (
      presentation.title
    ),
    description: forUser ? (
      compactBackgroundWorkLabels(rows, resolve).map((row, index) => (
        <Fragment key={row.taskId}>
          {index > 0 ? ", " : null}
          {row.label}
        </Fragment>
      ))
    ) : only ? (
      only.activity
    ) : newest ? (
      <>
        {newest.label}: {newest.activity}
      </>
    ) : (
      compactBackgroundWorkLabels(rows, resolve).map((row, index) => (
        <Fragment key={row.taskId}>
          {index > 0 ? ", " : null}
          {row.label}
        </Fragment>
      ))
    ),
    actions: (
      <>
        {startedAtMs === null ? null : (
          <span
            ref={tickLiveDuration(input.environmentId, startedAtMs, resolve, input.locale)}
            className="tabular-nums"
          />
        )}
        {checkInAt === null ? null : (
          <span
            ref={tickTextContent((nowMs) => waitCheckInLabel(checkInAt, nowMs), true)}
            className="text-muted-foreground"
          />
        )}
        <BackgroundWorkDetailsTrigger
          environmentId={input.environmentId}
          threadId={input.threadId}
          tasks={input.tasks}
          turnItems={input.turnItems}
          lineLabel={forUser ? undefined : only?.task.label}
        />
        {input.showStop && !input.tasks.every(isAgentWatchTask) ? (
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={input.stopDisabled}
            onClick={() => void input.onStop()}
          >
            {input.stopping ? (
              <T>Stopping...</T>
            ) : (
              <T context="verb, stops background work">Stop</T>
            )}
          </Button>
        ) : null}
      </>
    ),
    details: (
      <BackgroundWorkDetailsPanel
        environmentId={input.environmentId}
        threadId={input.threadId}
        tasks={input.tasks}
        turnItems={input.turnItems}
        onOpenThread={onOpenThread}
        lineLabel={forUser ? undefined : only?.task.label}
      />
    ),
  };
}

/** The local checkout moved off the branch this thread last ran on. */
export function branchMismatchBannerItem(
  input: {
    readonly mismatchKey: string;
    readonly mismatch: { readonly threadBranch: string; readonly currentBranch: string };
    readonly restoreDisabled: boolean;
    readonly restoring: boolean;
    readonly onRestore: () => void;
    readonly onDismiss: () => void;
  },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  const { mismatch } = input;
  return {
    id: `branch-mismatch:${input.mismatchKey}`,
    variant: "warning",
    icon: <GitBranchIcon />,
    title: resolve(msg("Branch changed")),
    description: (
      <SharedTooltipTrigger
        render={<span className="min-w-0 truncate" />}
        label={
          <T>
            This thread last ran on <Var>{mismatch.threadBranch}</Var>. Sending will continue on{" "}
            <Var>{mismatch.currentBranch}</Var>.
          </T>
        }
        side="top"
      >
        <T>
          was <Var>{mismatch.threadBranch}</Var>
        </T>
      </SharedTooltipTrigger>
    ),
    actions: (
      <Button
        size="xs"
        variant="ghost-muted"
        disabled={input.restoreDisabled}
        onClick={input.onRestore}
      >
        {input.restoring ? <T>Restoring...</T> : <T>Restore branch</T>}
      </Button>
    ),
    dismissLabel: resolve(msg("Dismiss branch change notice")),
    onDismiss: input.onDismiss,
  };
}

import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { ThreadDetailsControl, ThreadDetailsMoreButton } from "./ThreadDetailsControl";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import {
  AlarmClockIcon,
  CalendarClockIcon,
  CircleDashedIcon,
  EyeIcon,
  MoonIcon,
  PlayIcon,
  Settings2Icon,
  TerminalIcon,
} from "lucide-react";
import { useState } from "react";
import { textDirection } from "~/textDirection";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScheduledTask,
  type ThreadId,
  reportedScheduledRunStatus,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { Switch } from "../ui/switch";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { useClientSettings } from "../../hooks/useSettings";
import { ScheduledRelativeLabel } from "../settings/ScheduledRelativeLabel";
import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { presentPendingBackgroundWork } from "@t3tools/client-runtime/state/thread-execution";
import { useQuietThreadShell } from "../../state/entities";
import { nothingWakesThread } from "./threadWakes.logic";

import { readEnvironmentScope } from "../../state/session";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS } from "./threadDetailsPanelStyles";
import { StatusDot, type StatusDotTone } from "../ui/status-dot";

function reportFailure(title: string, error: unknown, resolve: MessageResolver) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: thrownErrorMessage(error, resolve) ?? String(error),
    }),
  );
}

const STATUS_DOT_TONE: Record<ReturnType<typeof reportedScheduledRunStatus>, StatusDotTone> = {
  never: "neutral",
  running: "info",
  queued: "warning",
  limited: "warning",
  succeeded: "success",
  failed: "danger",
};

const taskRank = (task: ScheduledTask) =>
  task.lastRunStatus === "running" ? 0 : !task.enabled ? 3 : task.nextRunAt === null ? 2 : 1;

const AUTOMATIONS_INITIAL_COUNT = 4;

// Running first, then the next to fire, then paused, so capped lists show what acts next.
const byNextToAct = (left: ScheduledTask, right: ScheduledTask) =>
  taskRank(left) - taskRank(right) ||
  (taskRank(left) === 1 ? left.nextRunAt!.localeCompare(right.nextRunAt!) : 0);

export function ThreadAutomationsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const canOperate = useAtomValue(
    serverEnvironment.runScheduledTaskNow.permissionAtom(props.environmentId),
  );
  const tasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} }),
    useMessages(),
  );
  const setTaskEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "thread automation toggle",
  });
  const runTaskNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "thread automation run now",
  });
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const navigate = useNavigate();
  const gt = useGT();
  const m = useMessages();
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [expandedThread, setExpandedThread] = useState<string | null>(null);
  const threadKey = `${props.environmentId}:${props.threadId}`;
  const expanded = expandedThread === threadKey;

  const shell = useQuietThreadShell(scopeThreadRef(props.environmentId, props.threadId));

  const boundTasks = (tasksQuery.data?.tasks ?? [])
    .filter((task) => task.threadId === props.threadId)
    .toSorted(byNextToAct);
  const waits = presentPendingBackgroundWork(shell?.pendingBackgroundTasks ?? [], m)?.items ?? [];
  const checkInAt = shell?.waitCheckInAt ?? null;
  // Before the tasks load, a bound automation may still come.
  const nothingWakes = tasksQuery.isSuccess && nothingWakesThread(shell, boundTasks);
  const wakeCount =
    waits.length + (checkInAt === null ? 0 : 1) + boundTasks.filter((task) => task.enabled).length;

  if (
    waits.length + boundTasks.length === 0 &&
    checkInAt === null &&
    !nothingWakes &&
    tasksQuery.error === null
  )
    return null;

  const visibleTasks = expanded ? boundTasks : boundTasks.slice(0, AUTOMATIONS_INITIAL_COUNT);
  const hiddenCount = boundTasks.length - visibleTasks.length;

  const nextRun = [
    ...boundTasks
      .filter((task) => task.enabled && task.nextRunAt !== null)
      .map((task) => task.nextRunAt!),
    ...(checkInAt === null ? [] : [checkInAt]),
  ].sort()[0];

  const toggleEnabled = async (task: ScheduledTask, enabled: boolean) => {
    if (
      busyTaskId !== null ||
      !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    setBusyTaskId(task.id);
    const result = await setTaskEnabled({
      environmentId: props.environmentId,
      input: { id: task.id, enabled },
    });
    setBusyTaskId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt`Could not update automation`, squashAtomCommandFailure(result), m);
    }
  };

  const runNow = async (task: ScheduledTask) => {
    if (
      busyTaskId !== null ||
      !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    setBusyTaskId(task.id);
    const result = await runTaskNow({
      environmentId: props.environmentId,
      input: { id: task.id },
    });
    setBusyTaskId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt`Could not run automation`, squashAtomCommandFailure(result), m);
    }
  };

  return (
    <ThreadDetailsSection
      title={gt`Wakes this thread`}
      summary={
        wakeCount ? (
          nextRun ? (
            <T>
              <Var>{wakeCount}</Var>, next <ScheduledRelativeLabel value={nextRun} />
            </T>
          ) : (
            wakeCount
          )
        ) : undefined
      }
      action={
        <ThreadDetailsControl
          part="icon"
          aria-label={gt`Manage scheduled tasks`}
          onClick={() =>
            void navigate({
              to: "/settings/scheduled-tasks",
              search: { environmentId: props.environmentId },
            })
          }
        >
          <Settings2Icon />
        </ThreadDetailsControl>
      }
      data-thread-automations-panel
    >
      <div className="flex flex-col">
        {waits.map((wait) => (
          <div key={wait.taskId} className="flex min-h-9 items-center gap-2 px-2 py-1">
            <span className="shrink-0 text-muted-foreground [&_svg]:size-4">
              {wait.kind === "subagent" ? (
                <CircleDashedIcon />
              ) : wait.kind === "monitor" ? (
                <EyeIcon />
              ) : (
                <TerminalIcon />
              )}
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-label leading-4">{wait.label}</span>
              <span className="truncate text-caption leading-4 text-muted-foreground">
                {wait.kind === "monitor"
                  ? gt`Wakes the agent on an update or at its deadline`
                  : gt`Wakes the agent when it finishes`}
              </span>
            </span>
          </div>
        ))}
        {checkInAt === null ? null : (
          <div className="flex min-h-9 items-center gap-2 px-2 py-1">
            <AlarmClockIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-label leading-4">
                <T>T3 check-in</T>
              </span>
              <span className="truncate text-caption leading-4 text-muted-foreground">
                <T>
                  If the thread stays quiet, <ScheduledRelativeLabel value={checkInAt} />
                </T>
              </span>
            </span>
          </div>
        )}
        {visibleTasks.map((task) => (
          <div key={task.id} className={`${THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS} min-h-9`}>
            <ThreadDetailsControl
              className="min-w-0 flex-1"
              multiline
              aria-label={gt`Edit ${{ title: task.title }}`}
              onClick={() =>
                void navigate({
                  to: "/settings/scheduled-tasks",
                  search: { environmentId: props.environmentId, taskId: task.id },
                })
              }
            >
              <span className="relative shrink-0">
                <CalendarClockIcon className="size-4 text-muted-foreground" />
                {task.enabled ? (
                  <span className="absolute -right-0.5 -top-0.5">
                    <StatusDot tone={STATUS_DOT_TONE[reportedScheduledRunStatus(task)]} />
                  </span>
                ) : null}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate text-label leading-4" dir={textDirection(task.title)}>
                  {task.title}
                </span>
                <span className="truncate text-caption leading-4 text-muted-foreground">
                  {task.blockedByPolicy ??
                    (!task.enabled
                      ? gt({ context: "automation state" })`Paused`
                      : task.lastRunStatus === "running"
                        ? gt({ context: "automation state" })`Running`
                        : reportedScheduledRunStatus(task) === "limited"
                          ? gt`Usage limit reached`
                          : scheduleLabel(
                              task.schedule,
                              timestampFormat,
                              tasksQuery.data?.timeZone,
                              task.nextRunAt,
                              m,
                            ))}
                </span>
              </span>
            </ThreadDetailsControl>
            {task.schedule.type !== "webhook" ? (
              <ThreadDetailsControl
                part="icon"
                aria-label={gt`Run ${{ title: task.title }} now`}
                disabled={!canOperate || busyTaskId !== null || task.lastRunStatus === "running"}
                onClick={() => void runNow(task)}
              >
                <PlayIcon />
              </ThreadDetailsControl>
            ) : null}
            <Switch
              size="sm"
              checked={task.enabled}
              disabled={!canOperate || busyTaskId !== null}
              aria-label={
                task.enabled
                  ? gt`Pause ${{ title: task.title }}`
                  : gt`Resume ${{ title: task.title }}`
              }
              onCheckedChange={(enabled) => void toggleEnabled(task, enabled)}
            />
          </div>
        ))}
        {boundTasks.length > AUTOMATIONS_INITIAL_COUNT ? (
          <ThreadDetailsMoreButton
            expanded={expanded}
            remaining={hiddenCount}
            onToggle={() => setExpandedThread(expanded ? null : threadKey)}
          />
        ) : null}
      </div>
      {nothingWakes ? (
        <p className="flex items-center gap-2 px-2 py-1.5 text-caption text-muted-foreground">
          <MoonIcon className="size-4 shrink-0" />
          <T>Nothing will wake this thread. It stays idle until you write in it.</T>
        </p>
      ) : null}
      {tasksQuery.error !== null ? (
        <p className="px-2 py-1 text-caption text-error-foreground">
          <T>
            Could not load automations: <Var>{tasksQuery.error}</Var>
          </T>
        </p>
      ) : null}
    </ThreadDetailsSection>
  );
}

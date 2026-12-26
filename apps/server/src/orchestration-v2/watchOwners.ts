import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import {
  backgroundWorkHoldsCompletion,
  type PendingBackgroundWorkTask,
  type PendingBackgroundWorkWatch,
  threadWatchTasks,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

/** Fork: whose work a thread's watches are (patches/remote-task-results.md). */
export type AgentWatchRecord = PendingBackgroundWorkWatch & { readonly open: boolean };

type OwnerRun = Pick<OrchestrationV2Run, "id" | "ordinal" | "startedAt">;

/** A watch records no run: the last run that had started by then opened it. */
const openedBy = (runs: ReadonlyArray<OwnerRun>, openedAt: string | undefined): RunId | undefined =>
  runs
    .filter(
      (run) =>
        openedAt !== undefined &&
        run.startedAt !== null &&
        DateTime.toEpochMillis(run.startedAt) <= Date.parse(openedAt),
    )
    .toSorted((a, b) => b.ordinal - a.ordinal)[0]?.id;

/** The open watches a thread waits on, as background work of the runs that opened them. */
export function openWatchWork(
  thread: Pick<OrchestrationV2ThreadProjection["thread"], "pullRequests">,
  runs: ReadonlyArray<OwnerRun>,
  agentWatches: ReadonlyArray<AgentWatchRecord>,
): ReadonlyArray<PendingBackgroundWorkTask> {
  const workOf = (work: Parameters<typeof threadWatchTasks>[0], openedAt: string | undefined) => {
    const runId = openedBy(runs, openedAt);
    return threadWatchTasks(work).flatMap((task) =>
      backgroundWorkHoldsCompletion([task])
        ? [{ ...task, ...(runId === undefined ? {} : { runId }) }]
        : [],
    );
  };
  return [
    ...(thread.pullRequests ?? []).flatMap((link) =>
      workOf(
        { pullRequests: [link], watches: undefined },
        link.watch?.heldSince ?? link.watch?.startedAt,
      ),
    ),
    ...agentWatches.flatMap((watch) =>
      watch.open ? workOf({ pullRequests: undefined, watches: [watch] }, watch.createdAt) : [],
    ),
  ];
}

/** The runs whose watches sent this wake; none for any other message. */
export function watchWakeOwners(
  message: Pick<OrchestrationV2ConversationMessage, "id" | "notification">,
  runs: ReadonlyArray<OwnerRun>,
  agentWatches: ReadonlyArray<AgentWatchRecord>,
): ReadonlyArray<RunId> {
  const source = message.notification?.source;
  if (source?.kind !== "monitor") return [];
  return [
    ...[source.pullRequest, ...(source.otherPullRequests ?? [])].map(
      (stamp) => stamp?.heldSince ?? stamp?.watchStartedAt,
    ),
    agentWatches.find(({ watchId }) => message.id.startsWith(`${watchId}:`))?.createdAt,
  ].flatMap((openedAt) => openedBy(runs, openedAt) ?? []);
}

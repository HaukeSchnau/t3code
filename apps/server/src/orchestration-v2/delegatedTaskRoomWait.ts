import {
  CommandId,
  MessageId,
  type NodeId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadReference,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { type ThreadRoomWait } from "@t3tools/contracts/placement";
import { roomWaitOf } from "@t3tools/shared/placement";

/** A delegated turn that has waited this long for room wakes the thread that delegated it. */
export const ROOM_WAIT_WAKE_AFTER_MS = 5 * 60_000;

/** Admission starts a turn answering one of these ahead of other agent work (EffectOutbox). */
export const ROOM_WAIT_MESSAGE_PREFIX = "message:delegated-task-room-wait:";

/** One per waiting run, so its parent hears of each wait once. */
export const roomWaitMessageId = (parentThreadId: ThreadId, runId: RunId) =>
  MessageId.make(`${ROOM_WAIT_MESSAGE_PREFIX}${parentThreadId}:${runId}`);

export const roomWaitCommandId = (parentThreadId: ThreadId, runId: RunId) =>
  CommandId.make(`server:delegated-task-room-wait:${parentThreadId}:${runId}`);

export const shellRoomWait = (shell: OrchestrationV2ThreadShell) =>
  roomWaitOf(shell, { id: shell.activeRunId, status: shell.activityRunStatus });

/** Why a turn waits and since when, for an agent to read. */
export const roomWaitText = (wait: ThreadRoomWait) =>
  `waits for room on ${wait.label} since ${wait.since} (${wait.reason})`;

export function roomWaitWake(input: {
  readonly parentThreadId: ThreadId;
  readonly taskId: NodeId;
  readonly sourceRunId: RunId | null;
  readonly wait: ThreadRoomWait;
  readonly childThreadId?: ThreadId;
  readonly remoteChild?: OrchestrationV2ThreadReference;
}) {
  const { parentThreadId, taskId, wait } = input;
  return {
    type: "message.dispatch",
    commandId: roomWaitCommandId(parentThreadId, wait.runId),
    threadId: parentThreadId,
    messageId: roomWaitMessageId(parentThreadId, wait.runId),
    text: `Delegated task ${taskId} is not running: its turn ${roomWaitText(wait)}. It starts on its own once it fits. If the work can't wait, check with task_status that it still waits, then stop it with task_cancel and delegate it again on a machine with room. Otherwise end your turn.`,
    notification: {
      source: {
        kind: "delegated_task",
        taskIds: [taskId],
        ...(input.childThreadId === undefined ? {} : { childThreadId: input.childThreadId }),
      },
      ...(input.sourceRunId === null ? {} : { sourceRunId: input.sourceRunId }),
      outcome: "updated",
      summary: `Delegated task waits for room on ${wait.label}`,
      ...(input.remoteChild === undefined ? {} : { threads: [input.remoteChild] }),
    },
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    creationSource: "server",
  } satisfies OrchestrationV2ServerCommand;
}

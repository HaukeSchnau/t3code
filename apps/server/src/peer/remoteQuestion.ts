import { formatThreadLink, type ThreadLink } from "@t3tools/shared/threadLinks";

export const REMOTE_QUESTION_MESSAGE_PREFIX = "message:remote-question:";

export function remoteQuestionPrefix(taskId: string) {
  return `remote-question:${encodeURIComponent(taskId)}:`;
}

export function remoteQuestionMessagePrefix(taskId: string) {
  return `message:${remoteQuestionPrefix(taskId)}`;
}

export function remoteQuestionNotice(
  taskId: string,
  environmentId: string,
  threadId: string,
  requestId: string,
) {
  return `Delegated task ${taskId} is blocked on a question. Use t3_pending_request with ${JSON.stringify({ environmentId, threadId, requestId })} for both actions. Read it with action read. If still pending, answer with action respond when the answer follows from the task or the user's instructions. Otherwise ask the user first.`;
}

/** No tool may approve for the user, so this only passes the thread on. */
export function remoteApprovalNotice(taskId: string, child: ThreadLink) {
  return `Delegated task ${taskId} is blocked on an approval in ${formatThreadLink(child)}. Only the user can answer it: give them this link and ask them to approve or decline it there.`;
}

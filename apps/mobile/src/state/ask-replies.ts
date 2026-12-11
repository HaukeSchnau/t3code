import { makePendingAskReplies } from "@t3tools/client-runtime/state/needs-you-triage";

/**
 * Replies to an ask the server accepted, which the outbox reports as it delivers them;
 * `AskReplyNotices` reads each one's stamp.
 */
export const pendingAskReplies = makePendingAskReplies();

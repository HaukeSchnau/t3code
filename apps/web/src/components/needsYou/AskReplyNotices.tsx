import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  askReplyOutcome,
  type PendingAskReply,
} from "@t3tools/client-runtime/state/needs-you-triage";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react";
import { useEffect, useSyncExternalStore } from "react";
import { useQuietThreadProjection, useThreadStatus } from "~/state/entities";
import { pendingAskReplies } from "~/state/needsYou";
import { noticeOlderAskReply } from "./askReply";

/**
 * Tells the user when a reply to an ask answered one that had ended, from the server's stamp on
 * the accepted message: wherever it was sent from, and after its card is gone.
 */
export function AskReplyNotices() {
  const pending = useSyncExternalStore(pendingAskReplies.subscribe, pendingAskReplies.getSnapshot);
  return pending.map((reply) => <AskReplyNotice key={reply.messageId} reply={reply} />);
}

function AskReplyNotice(props: { readonly reply: PendingAskReply }) {
  const { reply } = props;
  const m = useMessages();
  const threadRef = scopeThreadRef(
    EnvironmentId.make(reply.environmentId),
    ThreadId.make(reply.threadId),
  );
  const structure = useQuietThreadProjection(threadRef);
  const deleted = useThreadStatus(threadRef) === "deleted";
  const outcome = askReplyOutcome(
    { deleted, messages: structure?.projection.messages ?? [] },
    reply.messageId,
  );
  // The ask's line when the reply answered an ask that had ended, "" when there is nothing to say.
  const endedAsk =
    outcome === undefined ? undefined : typeof outcome === "string" ? "" : outcome.ended;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Tells the user once, when the server's stamp arrives with the accepted message.
  useEffect(() => {
    if (endedAsk === undefined || !pendingAskReplies.claim(reply.messageId)) return;
    if (endedAsk !== "") noticeOlderAskReply(endedAsk, m);
  }, [endedAsk, m, reply.messageId]);
  return null;
}

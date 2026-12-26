import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  askReplyOutcome,
  type PendingAskReply,
} from "@t3tools/client-runtime/state/needs-you-triage";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { getMessages, msg, useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useSyncExternalStore } from "react";
import * as Dialog from "../../components/ui/Dialog";
import { pendingAskReplies } from "../../state/ask-replies";
import { environmentThreadDetails } from "../../state/threads";
import { makeNoticeQueue } from "./noticeQueue";

/** What the agent is told about a reply to an ask that had ended. */
export function olderAskNoticeBody(gt: ReturnType<typeof useGT>, ask: string) {
  return gt`"${{ ask }}" had already ended. The agent is told your reply answers that ask.`;
}

const noticeOlderAsk = makeNoticeQueue<{ readonly title: string; readonly body: string }>({
  whenIdle: Dialog.whenIdle,
  present: (notice, closed) =>
    void getMessages().then((m) =>
      Dialog.alert(
        notice.title,
        notice.body,
        [{ text: m(msg("OK")), onPress: () => closed(true) }],
        // On Android, only another dialog replacing this one dismisses it.
        { onDismiss: () => closed(false) },
      ),
    ),
});

/**
 * Tells the user when a reply to an ask answered one that had ended, from the server's stamp on
 * the accepted message: also after its card or triage is gone.
 */
export function AskReplyNotices() {
  const pending = useSyncExternalStore(pendingAskReplies.subscribe, pendingAskReplies.getSnapshot);
  return pending.map((reply) => <AskReplyNotice key={reply.messageId} reply={reply} />);
}

function AskReplyNotice(props: { readonly reply: PendingAskReply }) {
  const { reply } = props;
  const gt = useGT();
  const thread = useAtomValue(
    environmentThreadDetails.stateAtom(
      scopeThreadRef(EnvironmentId.make(reply.environmentId), ThreadId.make(reply.threadId)),
    ),
  );
  const outcome = askReplyOutcome(
    {
      deleted: thread.status === "deleted",
      messages: thread.data._tag === "Some" ? thread.data.value.messages : [],
    },
    reply.messageId,
  );
  // The ask's line when the reply answered an ask that had ended, "" when there is nothing to say.
  const endedAsk =
    outcome === undefined ? undefined : typeof outcome === "string" ? "" : outcome.ended;
  const notice = useEffectEvent((ask: string) =>
    noticeOlderAsk({
      title: gt`Sent as the answer to an older ask`,
      body: olderAskNoticeBody(gt, ask),
    }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Tells the user once, when the server's stamp arrives with the accepted message.
  useEffect(() => {
    if (endedAsk === undefined || !pendingAskReplies.claim(reply.messageId)) return;
    if (endedAsk !== "") notice(endedAsk);
  }, [endedAsk, reply.messageId]);
  return null;
}

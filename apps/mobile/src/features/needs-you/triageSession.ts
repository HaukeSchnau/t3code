import {
  makeNeedsYouDraftStore,
  needsYouDeckKey,
  type NeedsYouDraftAsk,
} from "@t3tools/client-runtime/state/needs-you-triage";
import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type OrchestrationMessageContext,
  type ThreadId,
} from "@t3tools/contracts";
import { askReplyMessage, withAskReply } from "@t3tools/shared/composerContextReferences";

import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { enqueueThreadOutboxMessage, threadOutboxManager } from "../../state/thread-outbox";

const queuedMessages = threadOutboxManager.queuedMessagesByThreadKeyAtom;

export const triageDrafts = makeNeedsYouDraftStore({
  loaded: () => threadOutboxManager.load(),
  // The outbox groups its messages by the thread key, which is the deck key.
  holdsThread: (key) => (appAtomRegistry.get(queuedMessages)[key]?.length ?? 0) > 0,
  subscribe: (listener) => appAtomRegistry.subscribe(queuedMessages, listener),
});

interface TriageThread {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

/**
 * Replies to one ask, the only way a reply from triage goes out (typed, an option, a page's send):
 * the message names the ask, so it answers that ask alone, and a page's send keeps its own
 * `context` beside it. It is on its way until the outbox delivers or drops it; the outbox reports
 * a delivered one for `AskReplyNotices`.
 */
export async function replyToAsk(
  target: TriageThread,
  ask: NeedsYouDraftAsk,
  text: string,
  context?: OrchestrationMessageContext,
) {
  const message =
    context === undefined ? askReplyMessage(ask, text) : withAskReply({ text, context }, ask);
  await enqueueThreadOutboxMessage({
    environmentId: target.environmentId,
    threadId: target.threadId,
    messageId: MessageId.make(uuidv4()),
    commandId: CommandId.make(uuidv4()),
    text: message.text,
    context: message.context,
    attachments: [],
    dispatchMode: "queue",
    createdAt: new Date().toISOString(),
  });
  return true;
}

/**
 * The sends of a page on a triage card, also expanded full screen, one at a time with the card's.
 * `ask` is the ask the reader saw with the page's version, which each send answers.
 */
export function triagePageSend(target: TriageThread, ask: NeedsYouDraftAsk) {
  const key = needsYouDeckKey({ environmentId: target.environmentId, id: target.threadId });
  return (sent: { readonly text: string; readonly context: OrchestrationMessageContext }) =>
    triageDrafts.sendFromPage(key, () => replyToAsk(target, ask, sent.text, sent.context));
}

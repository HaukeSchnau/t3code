import {
  makeNeedsYouDraftStore,
  needsYouDeckKey,
  type NeedsYouDraftAsk,
} from "@t3tools/client-runtime/state/needs-you-triage";
import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { askReplyMessage } from "@t3tools/shared/composerContextReferences";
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

/** Queues a message in the thread's outbox, where it waits until delivered or dropped. */
async function queueTriageMessage(
  target: TriageThread,
  message: { readonly text: string; readonly context: OrchestrationMessageContext },
) {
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
 * Replies to one ask, the only way a typed reply or an option goes out from triage: the message
 * names the ask, so it answers that ask alone.
 */
export function replyToAsk(target: TriageThread, ask: NeedsYouDraftAsk, text: string) {
  return queueTriageMessage(target, askReplyMessage(ask, text));
}

/**
 * The sends of a page on a triage card, also expanded full screen, one at a time with the card's.
 * Each names the version shown, and the server binds it to the ask that version raised.
 */
export function triagePageSend(target: TriageThread) {
  const key = needsYouDeckKey({ environmentId: target.environmentId, id: target.threadId });
  return (sent: { readonly text: string; readonly context: OrchestrationMessageContext }) =>
    triageDrafts.sendFromPage(key, () => queueTriageMessage(target, sent));
}

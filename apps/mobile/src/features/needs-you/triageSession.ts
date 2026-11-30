import {
  makeNeedsYouDraftStore,
  needsYouDeckKey,
} from "@t3tools/client-runtime/state/needs-you-triage";
import { askStillOpen } from "@t3tools/client-runtime/state/thread-inbox";
import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type OrchestrationMessageContext,
  type ThreadId,
  type ThreadOpenAsk,
} from "@t3tools/contracts";
import { askReplyMessage } from "@t3tools/shared/composerContextReferences";
import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { enqueueThreadOutboxMessage, threadOutboxManager } from "../../state/thread-outbox";
import { environmentThreadShells } from "../../state/threads";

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
 * A reply is a user message, which ends every open ask of the thread. It is on its way until
 * the outbox delivers or drops it.
 */
export async function queueTriageMessage(
  target: TriageThread,
  text: string,
  context?: OrchestrationMessageContext,
) {
  const messageId = MessageId.make(uuidv4());
  await enqueueThreadOutboxMessage({
    environmentId: target.environmentId,
    threadId: target.threadId,
    messageId,
    commandId: CommandId.make(uuidv4()),
    text,
    ...(context === undefined ? {} : { context }),
    attachments: [],
    dispatchMode: "queue",
    createdAt: new Date().toISOString(),
  });
  return true;
}

/**
 * Replies to one ask: the message names it, so the agent knows what the reply answers. When the
 * ask already ended, the reply still goes out, the server tells the agent it answers that older
 * ask, and this says so.
 */
export async function queueTriageAskReply(
  target: TriageThread,
  ask: Pick<ThreadOpenAsk, "id" | "text">,
  text: string,
) {
  const thread = appAtomRegistry.get(environmentThreadShells.threadShellAtom(target));
  const older = thread !== null && !askStillOpen(thread, ask.id);
  const message = askReplyMessage(ask, text);
  await queueTriageMessage(target, message.text, message.context);
  if (older) {
    Dialog.alert(
      m(msg("Sent as the answer to an older ask")),
      m(
        msg`"${{ ask: ask.text }}" had already ended. The agent is told your reply answers that ask.`,
      ),
    );
  }
  return true;
}

/** The sends of a page on a triage card, also expanded full screen, one at a time with the card's. */
export function triagePageSend(target: TriageThread) {
  const key = needsYouDeckKey({ environmentId: target.environmentId, id: target.threadId });
  return (message: { readonly text: string; readonly context: OrchestrationMessageContext }) =>
    triageDrafts.sendFromPage(key, () => queueTriageMessage(target, message.text, message.context));
}

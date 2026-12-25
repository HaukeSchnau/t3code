import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  askAnswersMessage,
  makeAskDialogStore,
} from "@t3tools/client-runtime/state/question-dialog";
import { askStillOpen } from "@t3tools/client-runtime/state/thread-inbox";
import {
  AuthOrchestrationOperateScope,
  type OrchestrationMessageContext,
  type ScopedThreadRef,
  type ThreadAsk,
  type ThreadOpenAsk,
} from "@t3tools/contracts";
import { askReplyMessage } from "@t3tools/shared/composerContextReferences";
import { getMessages, type M, msg } from "gt-react";

import { enqueueComposerSend } from "~/durableCommandOutbox";
import { newMessageId } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSummaries } from "~/state/presentation";
import { readEnvironmentScope } from "~/state/session";

import { toastManager } from "../ui/toast";

type ReplyThread = Pick<
  EnvironmentThreadShell,
  "modelSelection" | "runtimeMode" | "interactionMode" | "openAsks"
>;

/**
 * Queues a user message to the thread. It goes through the outbox like the composer's offline
 * sends, so one sent offline or cut off on the way arrives once. It takes the thread's model and
 * modes as they are when it arrives.
 */
async function queueThreadReply(
  threadRef: ScopedThreadRef,
  thread: ReplyThread,
  text: string,
  context: OrchestrationMessageContext,
): Promise<true> {
  if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) {
    throw new Error("This connection cannot change threads or projects.");
  }
  await enqueueComposerSend({
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
    messageId: newMessageId(),
    createdAt: new Date().toISOString(),
    text,
    context,
    attachments: [],
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    dispatchMode: "queue",
    createThread: null,
    prepareWorktree: null,
    prepareWorkspace: null,
    inheritThreadSettings: true,
  });
  return true;
}

/**
 * A page's send from a triage card. It names the version shown, and the server binds it to the
 * ask that version raised.
 */
export function queuePageMessage(
  threadRef: ScopedThreadRef,
  thread: ReplyThread,
  message: { readonly text: string; readonly context: OrchestrationMessageContext },
): Promise<true> {
  return queueThreadReply(threadRef, thread, message.text, message.context);
}

export const askDialogStore = makeAskDialogStore();

/** Sends every answer the dialog holds for these asks as one message. */
export async function sendAskAnswers(
  threadRef: ScopedThreadRef,
  thread: ReplyThread,
  asks: ReadonlyArray<ThreadAsk>,
): Promise<void> {
  const m = await getMessages();
  const message = askAnswersMessage(
    asks,
    askDialogStore.getSnapshot().drafts,
    m(msg({ context: "the user's answer: the agent decides" })`You decide`),
  );
  if (message === null) return;
  askDialogStore.leave(message.askIds, "sending");
  try {
    await queueThreadReply(threadRef, thread, message.text, message.context);
  } catch (error) {
    askDialogStore.comeBack(message.askIds);
    throw error;
  }
}

/**
 * Sends a reply typed for a page's ask on its triage card. It names the ask. A reply to an ended ask still goes out; the server's stamp tells the user once
 * delivered (`AskReplyNotices`), and before that only an offline send says so.
 */
export async function replyToAsk(
  threadRef: ScopedThreadRef,
  thread: ReplyThread,
  ask: Pick<ThreadOpenAsk, "id" | "text">,
  text: string,
): Promise<true> {
  const message = askReplyMessage(ask, text);
  await queueThreadReply(threadRef, thread, message.text, message.context);
  const connected = appAtomRegistry
    .get(environmentSummaries.connectedEnvironmentIdsAtom)
    .includes(threadRef.environmentId);
  if (!connected && !askStillOpen(thread, ask.id)) {
    const m = await getMessages();
    toastManager.add({
      type: "info",
      title: m(msg("Queued as the answer to an older ask")),
      description: olderAskNotice(ask.text, m),
    });
  }
  return true;
}

/** What the agent is told about a reply to an ask that had ended. */
function olderAskNotice(askText: string, m: M): string {
  return m(
    msg`"${{ ask: askText }}" had already ended. The agent is told your reply answers that ask.`,
  );
}

/** Says a reply went out as the answer to an ask that had ended, from the server's stamp. */
export function noticeOlderAskReply(askText: string, m: M) {
  toastManager.add({
    type: "info",
    title: m(msg("Sent as the answer to an older ask")),
    description: olderAskNotice(askText, m),
  });
}

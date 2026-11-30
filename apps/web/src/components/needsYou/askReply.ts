import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { askStillOpen } from "@t3tools/client-runtime/state/thread-inbox";
import {
  AuthOrchestrationOperateScope,
  type OrchestrationMessageContext,
  type ScopedThreadRef,
  type ThreadOpenAsk,
} from "@t3tools/contracts";
import { askReplyMessage } from "@t3tools/shared/composerContextReferences";
import { msg } from "gt-react";

import { enqueueComposerSend } from "~/durableCommandOutbox";
import { m } from "~/i18n/messages";
import { newMessageId } from "~/lib/utils";
import { readEnvironmentScope } from "~/state/session";

import { toastManager } from "../ui/toast";

type ReplyThread = Pick<
  EnvironmentThreadShell,
  "modelSelection" | "runtimeMode" | "interactionMode" | "openAsks"
>;

/**
 * Queues a user message to the thread, which ends its open asks. It goes through the outbox like
 * the composer's offline sends, so one sent offline or cut off on the way arrives once. It takes
 * the thread's model and modes as they are when it arrives.
 */
export async function queueThreadReply(
  threadRef: ScopedThreadRef,
  thread: ReplyThread,
  text: string,
  context?: OrchestrationMessageContext,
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
 * Replies to one ask: the message names it, so the agent knows what the reply answers. When the
 * ask already ended, the reply still goes out, the server tells the agent it answers that older
 * ask, and this says so.
 */
export async function replyToAsk(
  threadRef: ScopedThreadRef,
  thread: ReplyThread,
  ask: Pick<ThreadOpenAsk, "id" | "text">,
  text: string,
): Promise<true> {
  const older = !askStillOpen(thread, ask.id);
  const message = askReplyMessage(ask, text);
  await queueThreadReply(threadRef, thread, message.text, message.context);
  if (older) {
    toastManager.add({
      type: "info",
      title: m(msg("Sent as the answer to an older ask")),
      description: m(
        msg`"${{ ask: ask.text }}" had already ended. The agent is told your reply answers that ask.`,
      ),
    });
  }
  return true;
}

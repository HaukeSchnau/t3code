import { useAtomValue } from "@effect/atom-react";
import type { HtmlRenderPick, HtmlRenderVersion } from "@t3tools/client-runtime/html-render";
import { pagePartsState } from "@t3tools/client-runtime/html-render-parts";
import {
  isAnswered,
  type OutgoingPageMessage,
  type PageThread,
  selectedOnPage,
} from "@t3tools/client-runtime/state/page-selections";
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadAsk } from "@t3tools/contracts/threadAsks";
import type { HtmlRenderPartsState, HtmlRenderPlacedParts } from "@t3tools/shared/htmlRenderParts";
import { useMessages } from "gt-react-native";
import { useEffect, useSyncExternalStore } from "react";
import { useNowMinuteMs } from "../../lib/clock";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { uuidv4 } from "../../lib/uuid";
import { pendingAskReplies } from "../../state/ask-replies";
import { appAtomRegistry } from "../../state/atom-registry";
import { useThreadShell } from "../../state/entities";
import { pageSelectionStore } from "../../state/page-selections";
import { useEnvironmentConnection } from "../../state/presentation";
import { enqueueThreadOutboxMessage, threadOutboxManager } from "../../state/thread-outbox";
import { environmentThreadDetails } from "../../state/threads";
import { useMessageTimeFormatter } from "./useMessageTimeFormatter";

const queuedMessages = threadOutboxManager.queuedMessagesByThreadKeyAtom;

export async function queuePageMessage(
  { environmentId, threadId }: ScopedThreadRef,
  message: {
    readonly text: string;
    readonly context: OrchestrationMessageContext;
    readonly fromPage?: boolean;
  },
): Promise<MessageId> {
  const messageId = MessageId.make(uuidv4());
  await enqueueThreadOutboxMessage({
    environmentId,
    threadId,
    messageId,
    commandId: CommandId.make(uuidv4()),
    ...message,
    attachments: [],
    dispatchMode: "queue",
    createdAt: new Date().toISOString(),
  });
  return messageId;
}

function useOutgoing({
  environmentId,
  threadId,
}: ScopedThreadRef): ReadonlyArray<OutgoingPageMessage> {
  const threadKey = scopedThreadKey(environmentId, threadId);
  const accepted = useSyncExternalStore(pendingAskReplies.subscribe, pendingAskReplies.all);
  const queue = useAtomValue(queuedMessages, (queues) => queues[threadKey]) ?? [];
  return [
    ...accepted.filter(
      (reply) => reply.environmentId === environmentId && reply.threadId === threadId,
    ),
    ...queue.map(({ messageId, text, context, refused }) => ({
      messageId,
      text,
      context,
      refused: refused !== undefined,
    })),
  ];
}

/** Whether an ask of the thread has its answer, so that its options wait (`isAnswered`). */
export function useIsAnswered(
  threadRef: ScopedThreadRef,
  asks: PageThread["asks"],
  ask: Pick<ThreadAsk, "id" | "text"> | null,
): boolean {
  const outgoing = useOutgoing(threadRef);
  return ask !== null && isAnswered({ asks, outgoing }, ask);
}

/** The thread's asks at the moment of an action. */
export const readThreadAsks = (threadRef: ScopedThreadRef) =>
  appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(threadRef))?.projection.thread.asks;

export function selectOnPage(
  threadRef: ScopedThreadRef,
  page: HtmlRenderVersion,
  pick: HtmlRenderPick,
): void {
  const asks = readThreadAsks(threadRef);
  pageSelectionStore.update(
    scopedThreadKey(threadRef.environmentId, threadRef.threadId),
    (selections) => selectedOnPage({ asks, selections }, page, pick),
  );
}

export function usePageThread(threadRef: ScopedThreadRef): PageThread {
  const threadKey = scopedThreadKey(threadRef.environmentId, threadRef.threadId);
  const detail = environmentThreadDetails.quietThreadAtom(threadRef);
  return {
    asks: useAtomValue(detail, (loaded) => loaded?.projection.thread.asks),
    objections: useAtomValue(detail, (loaded) => loaded?.projection.thread.objections),
    messages: useAtomValue(detail, (loaded) => loaded?.projection.messages),
    outgoing: useOutgoing(threadRef),
    selections: useSyncExternalStore(pageSelectionStore.subscribe, () =>
      pageSelectionStore.read(threadKey),
    ),
  };
}

/** Keeps T3's live parts in a page current. Mounted only while the page has any. */
export function HtmlRenderParts(props: {
  readonly threadRef: ScopedThreadRef;
  readonly placed: HtmlRenderPlacedParts;
  readonly show: (state: HtmlRenderPartsState) => void;
  /** Which asks the page shows, and none once it is gone. */
  readonly onAsksShown?: ((askIds: ReadonlyArray<string>) => void) | undefined;
}) {
  const { threadRef, show, onAsksShown } = props;
  const { asks: askIds } = props.placed;
  const resolve = useMessages();
  const thread = useThreadShell(threadRef);
  const pageThread = usePageThread(threadRef);
  const { connection } = useEnvironmentConnection(threadRef.environmentId);
  const formatTime = useMessageTimeFormatter();
  const nowMs = useNowMinuteMs();
  const state =
    thread === null
      ? null
      : pagePartsState({
          ...pageThread,
          placed: props.placed,
          thread,
          connected: connection?.phase === "connected",
          time: (iso) => formatTime(iso, nowMs),
          resolve,
        });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- posts what the parts show into the sandboxed page, which posts nothing when it is unchanged
  useEffect(() => {
    if (state !== null) show(state);
  }, [show, state]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the thread around the page what the sandboxed page shows, as the page reports it
  useEffect(() => {
    onAsksShown?.(askIds);
    return () => onAsksShown?.([]);
  }, [askIds, onAsksShown]);
  return null;
}

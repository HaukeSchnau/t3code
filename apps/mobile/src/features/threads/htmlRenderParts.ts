import { useAtomValue } from "@effect/atom-react";
import type { HtmlRenderPick, HtmlRenderVersion } from "@t3tools/client-runtime/html-render";
import { pagePartsState } from "@t3tools/client-runtime/html-render-parts";
import {
  makePageSelectionStore,
  type OutgoingPageMessage,
  type PageThread,
  selectedOnPage,
} from "@t3tools/client-runtime/state/page-selections";
import type { PendingAskReply } from "@t3tools/client-runtime/state/needs-you-triage";
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import type { HtmlRenderPartsState, HtmlRenderPlacedParts } from "@t3tools/shared/htmlRenderParts";
import { useMessages } from "gt-react-native";
import { useEffect, useSyncExternalStore } from "react";
import { useNowMinuteMs } from "../../lib/clock";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { uuidv4 } from "../../lib/uuid";
import { pendingAskReplies } from "../../state/ask-replies";
import { appAtomRegistry } from "../../state/atom-registry";
import { useThreadShell } from "../../state/entities";
import { useEnvironmentConnection } from "../../state/presentation";
import { enqueueThreadOutboxMessage, threadOutboxManager } from "../../state/thread-outbox";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import { environmentThreadDetails } from "../../state/threads";
import { useMessageTimeFormatter } from "./useMessageTimeFormatter";

const queuedMessages = threadOutboxManager.queuedMessagesByThreadKeyAtom;

export async function queuePageMessage(
  { environmentId, threadId }: ScopedThreadRef,
  message: {
    readonly text: string;
    readonly context: OrchestrationMessageContext;
    readonly restoreToDraft?: boolean;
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

export const pageSelectionStore = makePageSelectionStore();

/** A refused message leaves this app's outbox by itself, which brings the selection back. */
const outgoingOf = (
  { environmentId, threadId }: ScopedThreadRef,
  accepted: ReadonlyArray<PendingAskReply>,
  queue: ReadonlyArray<QueuedThreadMessage> | undefined,
): ReadonlyArray<OutgoingPageMessage> => [
  ...accepted.filter(
    (reply) => reply.environmentId === environmentId && reply.threadId === threadId,
  ),
  ...(queue ?? []),
];

export function selectOnPage(
  threadRef: ScopedThreadRef,
  page: HtmlRenderVersion,
  pick: HtmlRenderPick,
): void {
  const thread = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(threadRef));
  const threadKey = scopedThreadKey(threadRef.environmentId, threadRef.threadId);
  const asks = thread?.projection.thread.asks;
  const queue = appAtomRegistry.get(queuedMessages)[threadKey];
  const outgoing = outgoingOf(threadRef, pendingAskReplies.all(), queue);
  pageSelectionStore.update(threadKey, (selections) =>
    selectedOnPage({ asks, outgoing, selections }, page, pick),
  );
}

export function usePageThread(threadRef: ScopedThreadRef): PageThread {
  const threadKey = scopedThreadKey(threadRef.environmentId, threadRef.threadId);
  const detail = environmentThreadDetails.quietThreadAtom(threadRef);
  const accepted = useSyncExternalStore(pendingAskReplies.subscribe, pendingAskReplies.all);
  const queue = useAtomValue(queuedMessages, (queues) => queues[threadKey]);
  return {
    asks: useAtomValue(detail, (loaded) => loaded?.projection.thread.asks),
    objections: useAtomValue(detail, (loaded) => loaded?.projection.thread.objections),
    messages: useAtomValue(detail, (loaded) => loaded?.projection.messages),
    outgoing: outgoingOf(threadRef, accepted, queue),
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

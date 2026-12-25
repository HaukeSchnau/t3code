import { useAtomValue } from "@effect/atom-react";
import type { HtmlRenderPartsTarget } from "@t3tools/client-runtime/html-render";
import { decideText, pagePartsState } from "@t3tools/client-runtime/html-render-parts";
import {
  askAnswerMessage,
  askDraft,
  draftPick,
  makeAskDraftStore,
} from "@t3tools/client-runtime/state/ask-answers";
import {
  CommandId,
  MessageId,
  type OrchestrationMessageContext,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type { HtmlRenderPartsState, HtmlRenderPlacedParts } from "@t3tools/shared/htmlRenderParts";
import { getMessages, useMessages } from "gt-react-native";
import { useEffect, useSyncExternalStore } from "react";

import { useNowMinuteMs } from "../../lib/clock";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { useThreadShell } from "../../state/entities";
import { useEnvironmentConnection } from "../../state/presentation";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import { environmentThreadDetails } from "../../state/threads";
import { useThreadOutboxMessages } from "../../state/use-thread-outbox";
import { useMessageTimeFormatter } from "./useMessageTimeFormatter";

/** Queues a message a page sent for the user, which waits in the outbox while offline. */
export function queuePageMessage(
  { environmentId, threadId }: ScopedThreadRef,
  message: { readonly text: string; readonly context: OrchestrationMessageContext },
): Promise<void> {
  return enqueueThreadOutboxMessage({
    environmentId,
    threadId,
    messageId: MessageId.make(uuidv4()),
    commandId: CommandId.make(uuidv4()),
    text: message.text,
    context: message.context,
    attachments: [],
    dispatchMode: "queue",
    createdAt: new Date().toISOString(),
  });
}

/** The user's choices on pages that they have not sent, for the app session. */
const askDraftStore = makeAskDraftStore();

/** What T3's live parts in a page of this thread do. */
export function htmlRenderPartsTarget(
  threadRef: ScopedThreadRef,
): Omit<HtmlRenderPartsTarget, "placed"> {
  const asks = () =>
    appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(threadRef))?.projection.thread
      .asks ?? [];
  return {
    pick: (pick) => draftPick(askDraftStore, asks(), pick),
    answer: async (askId) => {
      const ask = asks().find(({ id, status }) => id === askId && status === "open");
      if (ask === undefined) return;
      const message = askAnswerMessage(
        ask,
        askDraft(askDraftStore.getSnapshot(), ask),
        decideText(await getMessages()),
      );
      if (message !== null) await queuePageMessage(threadRef, message);
    },
    object: (message) => queuePageMessage(threadRef, message),
  };
}

/** Keeps T3's live parts in a page current. Mounted only while the page has any. */
export function HtmlRenderParts(props: {
  readonly threadRef: ScopedThreadRef;
  readonly placed: HtmlRenderPlacedParts;
  readonly show: (state: HtmlRenderPartsState) => void;
}) {
  const { threadRef, show } = props;
  const resolve = useMessages();
  const thread = useThreadShell(threadRef);
  const detail = environmentThreadDetails.quietThreadAtom(threadRef);
  const asks = useAtomValue(detail, (loaded) => loaded?.projection.thread.asks);
  const objections = useAtomValue(detail, (loaded) => loaded?.projection.thread.objections);
  const outgoing =
    useThreadOutboxMessages()[scopedThreadKey(threadRef.environmentId, threadRef.threadId)] ?? [];
  const drafts = useSyncExternalStore(askDraftStore.subscribe, askDraftStore.getSnapshot);
  const { connection } = useEnvironmentConnection(threadRef.environmentId);
  const formatTime = useMessageTimeFormatter();
  const nowMs = useNowMinuteMs();
  const state =
    thread === null
      ? null
      : pagePartsState({
          placed: props.placed,
          thread,
          asks,
          objections,
          outgoing: outgoing.map((message) => message.context),
          drafts,
          connected: connection?.phase === "connected",
          time: (iso) => formatTime(iso, nowMs),
          resolve,
        });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- posts what the parts show into the sandboxed page, which posts nothing when it is unchanged
  useEffect(() => {
    if (state !== null) show(state);
  }, [show, state]);
  return null;
}

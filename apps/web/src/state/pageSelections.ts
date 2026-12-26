import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { HtmlRenderPick, HtmlRenderVersion } from "@t3tools/client-runtime/html-render";
import {
  makePageSelectionStore,
  type OutgoingPageMessage,
  type PageThread,
  selectedOnPage,
} from "@t3tools/client-runtime/state/page-selections";
import type { PendingAskReply } from "@t3tools/client-runtime/state/needs-you-triage";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useSyncExternalStore } from "react";
import { type DurableComposerEntry, durableCommandOutbox } from "../durableCommandOutbox";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { pendingAskReplies } from "./needsYou";
import { environmentThreadDetails } from "./threads";

export const pageSelectionStore = makePageSelectionStore();

const outgoingOf = (
  threadRef: ScopedThreadRef,
  accepted: ReadonlyArray<PendingAskReply>,
  entries: ReadonlyArray<DurableComposerEntry>,
): ReadonlyArray<OutgoingPageMessage> => [
  ...accepted.filter((reply) => isIn(threadRef, reply)),
  ...entries
    .filter(({ command }) => isIn(threadRef, command))
    .map(({ id, command: { messageId, text, context }, state }) => ({
      messageId,
      text,
      context,
      takeBack:
        state._tag === "Rejected"
          ? async () => (await durableCommandOutbox().discard(id)) !== null
          : undefined,
    })),
];

const isIn = (
  threadRef: ScopedThreadRef,
  message: { readonly environmentId: string; readonly threadId: string },
) => message.environmentId === threadRef.environmentId && message.threadId === threadRef.threadId;

export function selectOnPage(
  threadRef: ScopedThreadRef,
  page: HtmlRenderVersion,
  pick: HtmlRenderPick,
): void {
  const thread = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(threadRef));
  const asks = thread?.projection.thread.asks;
  const outgoing = outgoingOf(threadRef, pendingAskReplies.all(), durableCommandOutbox().entries());
  pageSelectionStore.update(scopedThreadKey(threadRef), (selections) =>
    selectedOnPage({ asks, outgoing, selections }, page, pick),
  );
}

export function usePageThread(threadRef: ScopedThreadRef): PageThread {
  const threadKey = scopedThreadKey(threadRef);
  const detail = environmentThreadDetails.quietThreadAtom(threadRef);
  const outbox = durableCommandOutbox();
  const accepted = useSyncExternalStore(pendingAskReplies.subscribe, pendingAskReplies.all);
  const entries = useSyncExternalStore(outbox.subscribe, outbox.entries);
  return {
    asks: useAtomValue(detail, (loaded) => loaded?.projection.thread.asks),
    objections: useAtomValue(detail, (loaded) => loaded?.projection.thread.objections),
    messages: useAtomValue(detail, (loaded) => loaded?.projection.messages),
    outgoing: outgoingOf(threadRef, accepted, entries),
    selections: useSyncExternalStore(pageSelectionStore.subscribe, () =>
      pageSelectionStore.read(threadKey),
    ),
  };
}

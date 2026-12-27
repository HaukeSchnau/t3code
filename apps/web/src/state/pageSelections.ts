import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { HtmlRenderPick, HtmlRenderVersion } from "@t3tools/client-runtime/html-render";
import {
  isAnswered,
  makePageSelectionStore,
  type OutgoingPageMessage,
  type PageThread,
  selectedOnPage,
  takeBack,
} from "@t3tools/client-runtime/state/page-selections";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadAsk } from "@t3tools/contracts/threadAsks";
import { useSyncExternalStore } from "react";
import { type DurableComposerCommand, useOutboxEntries } from "../durableCommandOutbox";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { pendingAskReplies } from "./needsYou";
import { environmentThreadDetails } from "./threads";

export const pageSelectionStore = makePageSelectionStore();

const isIn = (
  threadRef: ScopedThreadRef,
  message: { readonly environmentId: string; readonly threadId: string },
) => message.environmentId === threadRef.environmentId && message.threadId === threadRef.threadId;

function useOutgoing(threadRef: ScopedThreadRef | null): ReadonlyArray<OutgoingPageMessage> {
  const accepted = useSyncExternalStore(pendingAskReplies.subscribe, pendingAskReplies.all);
  const entries = useOutboxEntries();
  if (threadRef === null) return [];
  return [
    ...accepted.filter((reply) => isIn(threadRef, reply)),
    ...entries.flatMap(({ command, state }) =>
      isIn(threadRef, command) ? [{ ...command, refused: state._tag === "Rejected" }] : [],
    ),
  ];
}

/** Whether an ask of the thread has its answer, so that its options wait (`isAnswered`). */
export function useIsAnswered(
  threadRef: ScopedThreadRef | null,
  asks: PageThread["asks"],
  ask: Pick<ThreadAsk, "id" | "text"> | null,
): boolean {
  const outgoing = useOutgoing(threadRef);
  return ask !== null && isAnswered({ asks, outgoing }, ask);
}

const readAsks = (threadRef: ScopedThreadRef) =>
  appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(threadRef))?.projection.thread.asks;

export function selectOnPage(
  threadRef: ScopedThreadRef,
  page: HtmlRenderVersion,
  pick: HtmlRenderPick,
): void {
  const asks = readAsks(threadRef);
  pageSelectionStore.update(scopedThreadKey(threadRef), (selections) =>
    selectedOnPage({ asks, selections }, page, pick),
  );
}

/** Selects what a message the bar sent said, and returns what goes to the composer instead. */
export function selectAgain(command: DurableComposerCommand): string {
  const threadKey = scopedThreadKey(command);
  const taken = takeBack(
    { asks: readAsks(command), selections: pageSelectionStore.read(threadKey) },
    command,
  );
  pageSelectionStore.update(threadKey, () => taken.selections);
  return taken.rest;
}

export function usePageThread(threadRef: ScopedThreadRef): PageThread {
  const threadKey = scopedThreadKey(threadRef);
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

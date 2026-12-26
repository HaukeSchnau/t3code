import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  makePageSelectionStore,
  outgoingContexts,
  type PageThread,
} from "@t3tools/client-runtime/state/page-selections";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useSyncExternalStore } from "react";
import { durableCommandOutbox } from "../durableCommandOutbox";
import { environmentThreadDetails } from "./threads";

export const pageSelectionStore = makePageSelectionStore({
  subscribe: (listener) => durableCommandOutbox().subscribe(listener),
  waiting: () =>
    durableCommandOutbox()
      .entries()
      .flatMap(({ command, state }) =>
        state._tag === "Rejected"
          ? []
          : [
              {
                threadKey: scopedThreadKey(command),
                messageId: command.messageId,
                context: command.context,
              },
            ],
      ),
});

export function usePageThread(threadRef: ScopedThreadRef): PageThread {
  const threadKey = scopedThreadKey(threadRef);
  const detail = environmentThreadDetails.quietThreadAtom(threadRef);
  const { subscribe, read, outgoing } = pageSelectionStore;
  return {
    asks: useAtomValue(detail, (loaded) => loaded?.projection.thread.asks),
    objections: useAtomValue(detail, (loaded) => loaded?.projection.thread.objections),
    outgoing: outgoingContexts(useSyncExternalStore(subscribe, outgoing), threadKey),
    selections: useSyncExternalStore(subscribe, () => read(threadKey)),
  };
}

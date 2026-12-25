import { useAtomValue } from "@effect/atom-react";
import { pagePartsState } from "@t3tools/client-runtime/html-render-parts";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { HtmlRenderPartsState, HtmlRenderPlacedParts } from "@t3tools/shared/htmlRenderParts";
import { useMessages } from "gt-react";
import { useEffect, useSyncExternalStore } from "react";

import { useThreadOutboxContexts } from "~/durableCommandOutbox";
import { useNowMinute } from "~/hooks/useNowMinute";
import { usePrimarySettings } from "~/hooks/useSettings";
import { useThreadShell } from "~/state/entities";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { environmentThreadDetails } from "~/state/threads";
import { formatDayAwareTimestamp } from "~/timestampFormat";

import { askDraftStore } from "../needsYou/askReply";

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
  const outgoing = useThreadOutboxContexts(threadRef);
  const drafts = useSyncExternalStore(askDraftStore.subscribe, askDraftStore.getSnapshot);
  const connected = useConnectedEnvironmentIds().includes(threadRef.environmentId);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const state =
    thread === null
      ? null
      : pagePartsState({
          placed: props.placed,
          thread,
          asks,
          objections,
          outgoing,
          drafts,
          connected,
          time: (iso) => formatDayAwareTimestamp(iso, timestampFormat, nowMs, undefined, resolve),
          resolve,
        });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- posts what the parts show into the sandboxed frame, which posts nothing when it is unchanged
  useEffect(() => {
    if (state !== null) show(state);
  }, [show, state]);
  return null;
}

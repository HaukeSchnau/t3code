import { pagePartsState } from "@t3tools/client-runtime/html-render-parts";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { HtmlRenderPartsState, HtmlRenderPlacedParts } from "@t3tools/shared/htmlRenderParts";
import { useMessages } from "gt-react";
import { useEffect } from "react";
import { useNowMinute } from "~/hooks/useNowMinute";
import { usePrimarySettings } from "~/hooks/useSettings";
import { useThreadShell } from "~/state/entities";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { usePageThread } from "~/state/pageSelections";
import { formatDayAwareTimestamp } from "~/timestampFormat";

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
  const connected = useConnectedEnvironmentIds().includes(threadRef.environmentId);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const state =
    thread === null
      ? null
      : pagePartsState({
          ...pageThread,
          placed: props.placed,
          thread,
          connected,
          time: (iso) => formatDayAwareTimestamp(iso, timestampFormat, nowMs, undefined, resolve),
          resolve,
        });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- posts what the parts show into the sandboxed frame, which posts nothing when it is unchanged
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

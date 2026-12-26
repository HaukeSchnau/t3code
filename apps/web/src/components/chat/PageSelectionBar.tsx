import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  hasUnreadRow,
  SELECTIONS_SETTLE_MS,
  selectionsKey,
  sendSelections,
  unsentSelections,
  withoutSelection,
} from "@t3tools/client-runtime/state/page-selections";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { useThreadShell } from "~/state/entities";
import { pageSelectionStore, usePageThread } from "~/state/pageSelections";
import { queueThreadReply } from "../needsYou/askReply";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";

/** What stays in sight when the list moves on by a screen. */
const SCREEN_OVERLAP = 24;

const listOf = (end: HTMLElement | null) => end?.closest("[data-slot=scroll-area-viewport]");

// The user reads this list before it goes out, so Send comes only after its end, a screen at a time,
// and waits after each change and once the end comes into sight.
export function PageSelectionBar({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const resolve = useMessages();
  const threadKey = scopedThreadKey(threadRef);
  const thread = useThreadShell(threadRef);
  const pageThread = usePageThread(threadRef);
  const entries = unsentSelections(pageThread, resolve);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const [endHidden, setEndHidden] = useState(false);
  const listed = entries.length > 0 && thread !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only the browser knows whether the list's end is in sight
  useEffect(() => {
    if (!listed || end.current === null) return;
    const observer = new IntersectionObserver((seen) =>
      setEndHidden(seen.at(-1)?.isIntersecting === false),
    );
    observer.observe(end.current);
    return () => observer.disconnect();
  }, [listed]);
  const read = useRef(entries);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only the browser scrolls: what changed may stand above what is in sight, so the user reads from the start again
  useEffect(() => {
    if (hasUnreadRow(read.current, entries)) listOf(end.current)?.scrollTo({ top: 0 });
    read.current = entries;
  });
  const shown = endHidden ? null : selectionsKey(entries);
  const [settled, setSettled] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- times what is on screen, which a page may swap just before a press
  useEffect(() => {
    const timer = setTimeout(setSettled, SELECTIONS_SETTLE_MS, shown);
    return () => {
      clearTimeout(timer);
      // What comes back after a change waits again.
      setSettled(null);
    };
  }, [shown]);
  if (!listed) return null;

  const send = async () => {
    setSending(true);
    setError(null);
    try {
      await sendSelections(
        entries,
        pageThread,
        resolve,
        ({ text, context }, replaces) =>
          queueThreadReply(threadRef, thread, text, context, replaces),
        (change) => pageSelectionStore.update(threadKey, change),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt`Could not send the reply`);
    }
    setSending(false);
  };

  return (
    <ComposerBanner.Root
      detached
      variant="info"
      role="group"
      aria-label={gt`Selected on the page, not sent yet`}
    >
      <ComposerBanner.Row className="items-end">
        <ComposerBanner.Scroll className="min-w-0 flex-1">
          {entries.map((entry) => (
            <ComposerBanner.Row key={entry.key}>
              <span className="min-w-0 flex-1 py-1 wrap-anywhere whitespace-pre-line">
                <span className="text-dim-foreground">
                  {entry.kind === "objection" ? `${entry.title}:` : entry.title}
                </span>{" "}
                <span className="text-foreground">{entry.text}</span>
              </span>
              <ComposerBanner.Dismiss
                aria-label={gt`Take back: ${{ selection: entry.title }}`}
                onClick={() =>
                  pageSelectionStore.update(threadKey, (current) =>
                    withoutSelection(current, entry),
                  )
                }
              />
            </ComposerBanner.Row>
          ))}
          <div ref={end} className="h-px" />
        </ComposerBanner.Scroll>
        <Button
          size="compact"
          disabled={sending || (!endHidden && settled !== shown)}
          onClick={() => {
            if (!endHidden) return void send();
            const list = listOf(end.current);
            list?.scrollBy({ top: list.clientHeight - SCREEN_OVERLAP, behavior: "smooth" });
          }}
        >
          {endHidden
            ? gt`Show the rest`
            : entries.length === 1
              ? gt({ context: "verb" })`Send`
              : gt({ context: "verb" })`Send all ${{ count: entries.length }}`}
        </Button>
      </ComposerBanner.Row>
      {error === null ? null : (
        <p role="alert" className="py-1 text-destructive-foreground">
          {error}
        </p>
      )}
    </ComposerBanner.Root>
  );
}

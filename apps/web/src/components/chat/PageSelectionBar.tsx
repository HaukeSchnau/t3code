import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  makeSendGuard,
  sendSelections,
  unsentSelections,
  withoutSelection,
} from "@t3tools/client-runtime/state/page-selections";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useLayoutEffect, useState } from "react";

import { useThreadShell } from "~/state/entities";
import { pageSelectionStore, usePageThread } from "~/state/pageSelections";

import { queueThreadReply } from "../needsYou/askReply";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";

export function PageSelectionBar({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const resolve = useMessages();
  const threadKey = scopedThreadKey(threadRef);
  const thread = useThreadShell(threadRef);
  const entries = unsentSelections(usePageThread(threadRef), resolve);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [guard] = useState(makeSendGuard);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- times what is on screen, which a page may swap just before a press
  useLayoutEffect(() => guard.shows(entries), [guard, entries]);
  if (entries.length === 0 || thread === null) return null;

  const send = async () => {
    if (!guard.allows()) return;
    setSending(true);
    setError(null);
    try {
      await sendSelections(pageSelectionStore, threadKey, entries, resolve, (message) =>
        queueThreadReply(threadRef, thread, message.text, message.context),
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
        </ComposerBanner.Scroll>
        <Button size="compact" disabled={sending} onClick={() => void send()}>
          {entries.length === 1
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

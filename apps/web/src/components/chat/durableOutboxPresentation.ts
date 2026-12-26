import { canDiscardCommandOutboxEntry } from "@t3tools/client-runtime/state/command-outbox";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { mSource, msg, plural, part } from "gt-react";

import type { DurableComposerEntry } from "../../durableCommandOutbox";
import type { MessageResolver } from "../../i18n/messages";

export interface DurableOutboxEntryView {
  readonly entry: DurableComposerEntry;
  readonly preview: string;
  readonly status: string;
  readonly rejected: boolean;
  /** Epoch milliseconds of the next automatic attempt, for a countdown. */
  readonly retryAt: number | null;
  /** Edit and discard take the message back; only safe while it cannot have arrived. */
  readonly canTakeBack: boolean;
  readonly retryLabel: string | null;
}

function preview(entry: DurableComposerEntry, resolve: MessageResolver): string {
  // Shows what a reference is called, not its markup.
  const text = replaceComposerContextReferences(entry.command.text, ({ label }) => label);
  const firstLine = text.trim().split("\n", 1)[0] ?? "";
  if (firstLine.length > 0) return firstLine;
  return resolve(
    msg`${plural({ count: entry.command.attachments.length }, { one: part`${{ count: entry.command.attachments.length }} attachment`, other: part`${{ count: entry.command.attachments.length }} attachments` })}`,
  );
}

/** One row per waiting message of a thread, oldest first. */
export function presentDurableOutboxEntries(
  entries: ReadonlyArray<DurableComposerEntry>,
  connected: boolean,
  resolve: MessageResolver = mSource,
): ReadonlyArray<DurableOutboxEntryView> {
  return entries.map((entry, index) => {
    const base = {
      entry,
      preview: preview(entry, resolve),
      rejected: false,
      retryAt: null,
      canTakeBack: canDiscardCommandOutboxEntry(entry),
      retryLabel: null,
    };
    const { state } = entry;
    switch (state._tag) {
      case "Pending":
        return {
          ...base,
          status:
            index > 0
              ? resolve(msg("Sends after the message above."))
              : connected
                ? resolve(msg("Sending."))
                : resolve(msg("Saved on this device. Sends when the connection is back.")),
        };
      case "Delivering":
        return { ...base, status: resolve(msg("Sending.")) };
      case "Retrying":
        return {
          ...base,
          status:
            state.failure.classification === "ambiguous"
              ? resolve(
                  msg(
                    "No reply from the environment yet. It is sent again with the same id, so it arrives once.",
                  ),
                )
              : resolve(msg`Not sent yet: ${{ reason: state.failure.message }}`),
          retryAt: connected ? state.retryAt : null,
          retryLabel: connected ? resolve(msg("Retry now")) : null,
        };
      case "Rejected":
        return {
          ...base,
          status: resolve(msg`Not delivered: ${{ reason: state.failure.message }}`),
          rejected: true,
          retryLabel: resolve(msg({ context: "verb" })`Retry`),
        };
    }
  });
}

export function retryCountdownText(
  retryAt: number | null,
  nowMs: number,
  resolve: MessageResolver = mSource,
): string | null {
  if (retryAt === null) return null;
  const seconds = Math.ceil((retryAt - nowMs) / 1_000);
  return seconds > 0 ? resolve(msg`Retrying in ${{ seconds }}s`) : resolve(msg("Retrying"));
}

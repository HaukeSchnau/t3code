import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { getMessages, msg, type Msg } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import type { ComposerHandleRef } from "~/composerHandleContext";

/**
 * Appends a file mention to the open chat composer, the "Add to chat" action
 * shared by the files tree menu, the file preview header and media previews.
 * Returns whether the composer took it.
 */
export function addFileMentionToChat(
  composerRef: ComposerHandleRef | null,
  relativePath: string,
): boolean {
  const composer = composerRef?.current;
  if (!composer) {
    toastAddFailure(msg("Open a chat for this project and try again."));
    return false;
  }
  const inserted = composer.insertTextAtEnd(`${serializeComposerFileLink(relativePath)} `, {
    ensureLeadingBoundary: true,
  });
  if (!inserted) toastAddFailure(msg("The chat isn't ready to accept input right now."));
  return inserted;
}

function toastAddFailure(description: string | Msg): void {
  void getMessages().then((m) =>
    toastManager.add({
      type: "error",
      title: m(msg("Unable to add to chat")),
      description: m(description),
    }),
  );
}

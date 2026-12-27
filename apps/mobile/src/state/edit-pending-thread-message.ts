import { type PageSelections, takeBack } from "@t3tools/client-runtime/state/page-selections";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import type { ThreadAsk } from "@t3tools/contracts/threadAsks";
import { asOwnMessage } from "@t3tools/shared/composerContextReferences";
import { getMessages, msg } from "gt-react-native";

import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import {
  confirmThreadOutboxMessageQueued,
  threadOutboxRevision,
  type QueuedThreadMessage,
} from "./thread-outbox";
import { pageSelectionStore } from "./page-selections";
import { removeThreadOutboxMessage } from "./thread-outbox-removal";
import {
  flushComposerDrafts,
  getComposerDraftSnapshot,
  mergeComposerDraftContent,
  undoComposerDraftMerge,
  updateComposerDraftSettings,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";
import {
  dispatchingQueuedMessageIdsAtom,
  editingQueuedMessageIdsAtom,
  holdEditingQueuedMessage,
  releaseEditingQueuedMessage,
} from "./use-thread-outbox";

/**
 * Take delivery ownership before any await; the durable draft then takes ownership of the files.
 * What T3's bar sent for a page is selected again, as far as the thread's `asks` still take it.
 * Resolves to whether the composer got anything.
 */
export async function editPendingThreadMessage(
  message: QueuedThreadMessage,
  asks?: ReadonlyArray<ThreadAsk>,
): Promise<boolean> {
  if (
    message.creation ||
    appAtomRegistry.get(dispatchingQueuedMessageIdsAtom)[message.messageId] ||
    appAtomRegistry.get(editingQueuedMessageIdsAtom)[message.messageId]
  ) {
    return false;
  }
  holdEditingQueuedMessage(message.messageId);
  const draftKey = scopedThreadKey(message.environmentId, message.threadId);
  const takenBack = (selections: PageSelections) => takeBack({ asks, selections }, message);
  const content = message.fromPage
    ? { text: takenBack(pageSelectionStore.read(draftKey)).rest, attachments: [] }
    : asOwnMessage(message);
  let rollback: {
    snapshot: ReturnType<typeof getComposerDraftSnapshot>;
    merged: ReturnType<typeof getComposerDraftSnapshot>;
  } | null = null;
  try {
    if (!(await confirmThreadOutboxMessageQueued(message))) return false;
    const revision = threadOutboxRevision(message.messageId);
    await waitForComposerDraftsLoaded();
    const snapshot = getComposerDraftSnapshot(draftKey);
    const attachmentIds = new Set(snapshot.attachments.map((attachment) => attachment.id));
    for (const attachment of message.attachments) attachmentIds.add(attachment.id);
    if (attachmentIds.size > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      throw new Error(
        (await getMessages())(
          msg("Remove attachments from the composer before editing this message."),
        ),
      );
    }
    try {
      await mergeComposerDraftContent(draftKey, content);
    } finally {
      rollback = { snapshot, merged: getComposerDraftSnapshot(draftKey) };
    }
    updateComposerDraftSettings(draftKey, {
      ...(message.modelSelection ? { modelSelection: message.modelSelection } : {}),
      ...(message.runtimeMode ? { runtimeMode: message.runtimeMode } : {}),
      ...(message.interactionMode ? { interactionMode: message.interactionMode } : {}),
      ...(message.freshContext ? { freshContext: true } : {}),
    });
    rollback = { snapshot, merged: getComposerDraftSnapshot(draftKey) };
    await flushComposerDrafts();
    if (!(await removeThreadOutboxMessage(message, revision))) return false;
    rollback = null;
    if (!message.fromPage) return true;
    pageSelectionStore.update(draftKey, (selections) => takenBack(selections).selections);
    return content.text !== "";
  } finally {
    try {
      if (rollback) await undoComposerDraftMerge(draftKey, rollback.snapshot, rollback.merged);
    } finally {
      releaseEditingQueuedMessage(message.messageId);
    }
  }
}

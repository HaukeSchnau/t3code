import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { openThreadMoveDialog } from "../components/chat/threadMoveDialogState";
import { openThreadHandoffDialog } from "./threadHandoff";

/**
 * Fork (patches/capsules.md): the dialog "Continue on another machine…" opens. A thread in a world
 * moves as a capsule, any other by upstream's handoff; null when the thread can't move now.
 */
export function continueElsewhereDialog(thread: {
  readonly inWorld: boolean;
  readonly handoff: Parameters<typeof threadCanStartHandoff>[0];
  readonly canMoveThreads: boolean;
}): ((threadRef: ScopedThreadRef) => void) | null {
  if (thread.inWorld) return openThreadMoveDialog;
  return thread.canMoveThreads && threadCanStartHandoff(thread.handoff)
    ? openThreadHandoffDialog
    : null;
}

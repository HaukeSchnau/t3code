import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";

/**
 * Which thread has the move dialog open. The thread menu and the command palette both close as
 * their command runs, so the root renders the dialog once.
 */
export const threadMoveDialogThreadAtom = Atom.make<ScopedThreadRef | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("thread-move:dialog-thread"),
);

export function openThreadMoveDialog(threadRef: ScopedThreadRef): void {
  appAtomRegistry.set(threadMoveDialogThreadAtom, threadRef);
}

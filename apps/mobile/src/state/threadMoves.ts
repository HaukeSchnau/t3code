import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  createThreadMoveAtoms,
  type MovedThreadFollow,
  movedThreadFollow,
} from "@t3tools/client-runtime/state/thread-moves";

import { connectionAtomRuntime } from "../connection/runtime";
import { useQuietThreadShell } from "./entities";
import { useEnvironments } from "./environments";
import { useLinkedEnvironments } from "./peerLinks";

export const threadMoves = createThreadMoveAtoms(connectionAtomRuntime);

const NO_WANTED: ReadonlyArray<never> = [];

/** Where an open thread that moved to another host goes, once it can go there. */
export function useMovedThreadFollow(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "move"> | null,
): MovedThreadFollow | null {
  const target = thread?.move?.state === "moved" ? (thread.move.environmentId ?? null) : null;
  const { presentationById } = useEnvironments();
  const own = target === null ? undefined : presentationById.get(target);
  const connected = own?.connection.phase === "connected";
  const links = useLinkedEnvironments(
    target === null || connected ? null : (thread?.environmentId ?? null),
    target === null ? NO_WANTED : [target],
  );
  const there = useQuietThreadShell(
    target === null || thread === null ? null : scopeThreadRef(target, thread.id),
  );
  if (thread === null || target === null) return null;
  return movedThreadFollow({
    environmentId: thread.environmentId,
    threadId: thread.id,
    move: thread.move,
    own: own === undefined ? undefined : { connected },
    linked: links.has(target),
    listedThere: there !== null,
  });
}

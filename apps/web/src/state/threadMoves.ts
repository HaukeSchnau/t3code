import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  createThreadMoveAtoms,
  type MovedThreadFollow,
  movedThreadFollow,
} from "@t3tools/client-runtime/state/thread-moves";

import { connectionAtomRuntime } from "../connection/runtime";
import { useQuietThreadShell } from "./entities";
import { useEnvironment } from "./environments";
import { useLinkedEnvironments } from "./peerLinks";

export const threadMoves = createThreadMoveAtoms(connectionAtomRuntime);

/** Where an open thread that moved to another host goes, once it can go there. */
export function useMovedThreadFollow(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "move"> | null,
): MovedThreadFollow | null {
  const target = thread?.move?.state === "moved" ? (thread.move.environmentId ?? null) : null;
  const own = useEnvironment(target);
  const connected = own?.connection.phase === "connected";
  const links = useLinkedEnvironments(
    target === null || connected ? null : (thread?.environmentId ?? null),
    target ?? undefined,
  );
  const there = useQuietThreadShell(
    target === null || thread === null ? null : scopeThreadRef(target, thread.id),
  );
  if (thread === null || target === null) return null;
  return movedThreadFollow({
    environmentId: thread.environmentId,
    threadId: thread.id,
    move: thread.move,
    own: own === null ? undefined : { connected },
    linked: links.has(target),
    listedThere: there !== null,
  });
}

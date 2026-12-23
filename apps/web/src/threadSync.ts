import {
  resolveThreadSyncPhase as resolveSharedThreadSyncPhase,
  type ThreadSyncPhase as SharedThreadSyncPhase,
} from "@t3tools/client-runtime/state/threads";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "./i18n/messages";

export type ThreadSyncPhase = Exclude<SharedThreadSyncPhase, "syncing">;

/** Cached messages reconcile quietly (patches/quiet-thread-revisits.md); only a failed sync is worth a status line. */
export function resolveThreadSyncPhase(
  input: Parameters<typeof resolveSharedThreadSyncPhase>[0],
): ThreadSyncPhase | null {
  const phase = resolveSharedThreadSyncPhase(input);
  return phase === "syncing" ? null : phase;
}

export function threadSyncLabel(
  phase: ThreadSyncPhase,
  resolve: MessageResolver = mSource,
): string {
  switch (phase) {
    case "loading":
      return resolve(msg("Loading messages..."));
    case "failed":
      return resolve(msg("Could not sync messages"));
  }
}

import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "./i18n/messages";

export type ThreadSyncPhase = "loading" | "failed";

export function resolveThreadSyncPhase(input: {
  readonly detailExists: boolean;
  readonly shellExists: boolean;
  readonly status: EnvironmentThreadStatus;
  readonly hasError: boolean;
}): ThreadSyncPhase | null {
  if (!input.shellExists) {
    return null;
  }

  switch (input.status) {
    case "empty":
    case "cached":
    case "synchronizing":
      // Cached messages reconcile quietly; only a failed sync is worth a status line.
      if (!input.detailExists) return "loading";
      return input.hasError ? "failed" : null;
    case "deleted":
    case "live":
      return null;
  }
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

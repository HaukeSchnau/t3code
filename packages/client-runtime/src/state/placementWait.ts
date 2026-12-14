import type { RunId } from "@t3tools/contracts";

import type { EnvironmentThreadShell } from "./models.ts";

/**
 * A thread waiting for room on its machine (patches/fleet-placement.md): a placed thread whose
 * first run has not prepared yet, or a run whose agent waits for memory before it starts. A
 * follow-up queued behind it is not the active run, so Cancel names the waiting run and never
 * stops the follow-up.
 */
export function placementWaitOf(
  shell: Pick<EnvironmentThreadShell, "placement" | "roomWait" | "runtime">,
): { readonly label: string; readonly reason: string; readonly cancelRunId: RunId } | null {
  const { placement, roomWait, runtime } = shell;
  const runId = runtime?.activeRunId ?? null;
  if (runId === null) return null;
  if (placement?.waitingSince != null && runtime?.status === "preparing") {
    return { label: placement.label, reason: placement.reason, cancelRunId: runId };
  }
  if (roomWait?.runId === runId && runtime?.status === "starting") {
    return { label: roomWait.label, reason: roomWait.reason, cancelRunId: runId };
  }
  return null;
}

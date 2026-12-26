import type { RunId } from "@t3tools/contracts/baseSchemas";
import { roomWaitOf } from "@t3tools/shared/placement";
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
  const { runtime } = shell;
  const wait = roomWaitOf(shell, {
    id: runtime?.activeRunId ?? null,
    status: runtime?.status,
  });
  return wait && { label: wait.label, reason: wait.reason, cancelRunId: wait.runId };
}

import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";

type WakeShell = Pick<
  EnvironmentThreadShell,
  | "archivedAt"
  | "settledAt"
  | "settledOverride"
  | "snoozedUntil"
  | "pendingBackgroundTasks"
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "interactionMode"
  | "latestRun"
  | "runtime"
  | "remoteWorking"
  | "limitRecovery"
>;

/**
 * An open thread that stays idle until someone writes in it: no run, no question for the user,
 * no wait, watch or background work, no snooze, no usage-limit auto-resume and no enabled
 * automation bound to it.
 */
export function nothingWakesThread(
  shell: WakeShell | null,
  boundTasks: ReadonlyArray<Pick<ScheduledTask, "enabled">>,
): boolean {
  if (shell === null) return false;
  return (
    shell.archivedAt === null &&
    shell.settledAt === null &&
    shell.settledOverride !== "settled" &&
    shell.snoozedUntil === null &&
    !shell.hasPendingApprovals &&
    !shell.hasPendingUserInput &&
    shell.pendingSubagentRequest == null &&
    shell.pendingBackgroundTasks.length === 0 &&
    shell.limitRecovery?.autoResume !== true &&
    !isThreadWorking(shell) &&
    !boundTasks.some((task) => task.enabled)
  );
}

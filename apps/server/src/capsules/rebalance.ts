import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

/**
 * Which world threads a host that stays full moves away in the background (patches/capsules.md),
 * so their next turns run where there is room.
 */

/** How often a host checks whether it stays full. */
export const REBALANCE_INTERVAL = "10 minutes";
/** Consecutive full checks before a move, so a burst of turns moves nothing. */
export const FULL_CHECKS_BEFORE_MOVE = 3;
/** How many candidates one check asks about before it gives up until the next. */
export const CANDIDATES_PER_CHECK = 5;

// Its user stepped away, so a message that would wait for the move is unlikely.
const QUIET_MS = 60 * 60_000;
// Worth moving only while it is likely to get more turns; older ones shelve after three days.
const RECENT_MS = 24 * 60 * 60_000;
// On 5 and 6 Dec one srv-2 thread tried nine moves in 21 hours, each failing the same way.
export const AFTER_MOVE_MS = 6 * 60 * 60_000;
/** How long a host that refused a thread for lack of room isn't asked to take it again. */
export const AFTER_REFUSAL_MS = 10 * 60_000;

export type RebalanceShell = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "worktreePath"
  | "latestRunCompletedAt"
  | "activeRunId"
  | "move"
  | "lineage"
  | "delegatedFrom"
  | "workflowRun"
  | "archivedAt"
  | "settledAt"
>;

/** A delegated task or workflow step, which stays with the thread that started it. */
export const staysWithItsParent = (shell: RebalanceShell) =>
  shell.lineage.relationshipToParent === "subagent" ||
  shell.delegatedFrom != null ||
  shell.workflowRun !== undefined;

/** When the thread's last run ended; undefined for one that never finished a run. */
const completedMs = (shell: RebalanceShell) =>
  shell.latestRunCompletedAt == null
    ? undefined
    : DateTime.toEpochMillis(shell.latestRunCompletedAt);

/**
 * Idle world threads worth moving, most recently active first: quiet an hour, run within a day, not
 * settled, archived, delegated or just moved. One that never finished a run stays: dispatch holds a
 * message for a moving thread only behind its last run.
 */
export function rebalanceCandidates<Shell extends RebalanceShell>(
  shells: ReadonlyArray<Shell>,
  nowMs: number,
  inWorlds: (worktreePath: string) => boolean,
): ReadonlyArray<Shell> {
  return shells
    .filter((shell) => {
      if (shell.worktreePath === null || !inWorlds(shell.worktreePath)) return false;
      if (shell.activeRunId !== null || shell.archivedAt !== null || shell.settledAt !== null) {
        return false;
      }
      if (staysWithItsParent(shell)) return false;
      const move = shell.move;
      if (move !== undefined) {
        if (move.state !== "arrived" && move.state !== "failed") return false;
        if (nowMs - Date.parse(move.at) < AFTER_MOVE_MS) return false;
      }
      const completed = completedMs(shell);
      if (completed === undefined) return false;
      const quiet = nowMs - completed;
      return quiet >= QUIET_MS && quiet <= RECENT_MS;
    })
    .toSorted((left, right) => (completedMs(right) ?? 0) - (completedMs(left) ?? 0));
}

type WorldShell = Pick<RebalanceShell, "id" | "worktreePath">;

/**
 * Whether another thread works in the shell's world, such as a side chat and its parent, which a
 * move would stop too. `sharing` is the snapshot for the world's path, which adds the threads its
 * threads were forked from wherever those run.
 */
export const sharesWorld = (shell: WorldShell, sharing: ReadonlyArray<WorldShell>) =>
  sharing.some((other) => other.id !== shell.id && other.worktreePath === shell.worktreePath);

/**
 * Whether every thread attached to a multi-thread Task World is quiet and eligible so the entire
 * Task World and all of its threads can move atomically in one flip.
 */
export function isTaskWorldGroupIdle(group: ReadonlyArray<RebalanceShell>, nowMs: number): boolean {
  if (group.length === 0) return false;
  const ids = new Set(group.map((shell) => shell.id));
  let latestCompleted: number | undefined;
  let hasUnsettled = false;
  for (const shell of group) {
    if (shell.activeRunId !== null || shell.workflowRun !== undefined) return false;
    if (shell.archivedAt === null && shell.settledAt === null) hasUnsettled = true;
    const delegatedParent = shell.delegatedFrom?.threadId;
    if (delegatedParent !== undefined && !ids.has(delegatedParent)) return false;
    if (
      shell.lineage.relationshipToParent === "subagent" &&
      (shell.lineage.parentThreadId == null || !ids.has(shell.lineage.parentThreadId))
    ) {
      return false;
    }
    const move = shell.move;
    if (move !== undefined) {
      if (move.state !== "arrived" && move.state !== "failed") return false;
      if (nowMs - Date.parse(move.at) < AFTER_MOVE_MS) return false;
    }
    const completed = completedMs(shell);
    // Every member must have completed a run so dispatch can hold incoming messages behind it.
    if (completed === undefined) return false;
    if (nowMs - completed < QUIET_MS) return false;
    if (latestCompleted === undefined || completed > latestCompleted) {
      latestCompleted = completed;
    }
  }
  if (!hasUnsettled || latestCompleted === undefined) return false;
  const quiet = nowMs - latestCompleted;
  return quiet >= QUIET_MS && quiet <= RECENT_MS;
}

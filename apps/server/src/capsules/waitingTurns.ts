import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { WaitingTurnStart } from "../orchestration-v2/EffectOutbox.ts";
import { type RebalanceShell, staysWithItsParent } from "./rebalance.ts";

/** How often a host looks for turns that have waited long enough to move (patches/capsules.md). */
export const WAITING_TURNS_INTERVAL = "15 seconds";

export interface MoveTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export interface WaitingTurnsCheck<Shell extends RebalanceShell> {
  readonly nowMs: number;
  /** Minutes a turn waits here before it moves; null leaves every turn waiting. */
  readonly afterMinutes: number | null;
  /** Turns this host has no memory for, next in line first. */
  readonly starts: ReadonlyArray<WaitingTurnStart>;
  /** Whether a move nobody asked for is on its way from this host. */
  readonly automaticMoveRuns: Effect.Effect<boolean>;
  /** Every thread of the thread's Task World, itself included; undefined outside one. */
  readonly taskWorldOf: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<Shell> | undefined>;
  readonly movedRecently: (threadId: ThreadId) => Effect.Effect<boolean>;
  /** Whether a move would end or start something the user left as it is. */
  readonly inUse: (threadId: ThreadId) => Effect.Effect<boolean>;
  readonly targetFor: (shell: Shell) => Effect.Effect<MoveTarget | undefined>;
  readonly move: (
    shell: Shell,
    group: ReadonlyArray<Shell>,
    to: MoveTarget,
    waitingRunId: RunId,
  ) => Effect.Effect<boolean>;
}

/** Moves the first turn that has waited long enough and has somewhere to go, one per check. */
export const moveWaitingTurn = Effect.fn("capsules.moveWaitingTurn")(function* <
  Shell extends RebalanceShell,
>(check: WaitingTurnsCheck<Shell>) {
  const { afterMinutes } = check;
  if (afterMinutes === null) return;
  const due = check.starts.filter(
    (start) => check.nowMs - DateTime.toEpochMillis(start.since) >= afterMinutes * 60_000,
  );
  if (due.length === 0 || (yield* check.automaticMoveRuns)) return;
  for (const { threadId, runId } of due) {
    const group = yield* check.taskWorldOf(threadId);
    const shell = group?.find((member) => member.id === threadId);
    if (group === undefined || shell === undefined || staysWithItsParent(shell)) continue;
    let held = false;
    for (const { id } of group) {
      held = (yield* check.movedRecently(id)) || (yield* check.inUse(id));
      if (held) break;
    }
    if (held) continue;
    const target = yield* check.targetFor(shell);
    if (target !== undefined && (yield* check.move(shell, group, target, runId))) return;
  }
});

import type { OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { TaskWorldWork } from "../world/TaskWorlds.ts";
import { SETTLED_STATE_KEPT_MS } from "../world/worldTeardown.ts";
import { type GateRecords, shelveBlocker } from "./moveGate.ts";

type ShelfShell = Pick<
  OrchestrationV2ThreadShell,
  "id" | "move" | "updatedAt" | "settledAt" | "archivedAt" | "latestRunCompletedAt"
>;

export type TaskWorldShelfDecision =
  /** In use, or quiet for too short a time: nothing to say about it yet. */
  | { readonly verdict: "not-due"; readonly reason: string }
  | { readonly verdict: "keep"; readonly reason: string }
  | { readonly verdict: "pack"; readonly work: TaskWorldWork };

export const lastTouchedMs = (shell: ShelfShell) =>
  Math.max(
    ...[shell.updatedAt, shell.settledAt, shell.archivedAt, shell.latestRunCompletedAt]
      .filter((value) => value != null)
      .map((value) => DateTime.toEpochMillis(value)),
  );

/**
 * Whether a Task World may leave its folder for a capsule on this host: every thread in it settled
 * and quiet for days, nothing running in it, and its unpushed work only where the host packs that.
 */
export const decideTaskWorldShelf = Effect.fn("decideTaskWorldShelf")(function* <R>(input: {
  readonly shells: ReadonlyArray<ShelfShell>;
  readonly nowMs: number;
  readonly packUnpushedWork: boolean;
  readonly records: (
    threadId: ThreadId,
  ) => Effect.Effect<GateRecords, { readonly message: string }, R>;
  readonly terminalBusy: (threadId: ThreadId) => Effect.Effect<boolean, never, R>;
  readonly processes: Effect.Effect<ReadonlyArray<string>, { readonly message: string }, R>;
  readonly work: Effect.Effect<TaskWorldWork, { readonly message: string }, R>;
}): Effect.fn.Return<TaskWorldShelfDecision, never, R> {
  const notDue = (reason: string) => ({ verdict: "not-due", reason }) as const;
  const keep = (reason: string) => ({ verdict: "keep", reason }) as const;
  if (input.shells.length === 0) return notDue("no thread uses it");
  for (const shell of input.shells) {
    if (shell.archivedAt === null && shell.settledAt == null) {
      return notDue(`thread ${shell.id} is not settled`);
    }
    if (shell.move !== undefined && shell.move.state !== "arrived") {
      return notDue(`thread ${shell.id} is ${shell.move.state}`);
    }
    if (input.nowMs - lastTouchedMs(shell) < SETTLED_STATE_KEPT_MS) {
      return notDue(`thread ${shell.id} was touched less than three days ago`);
    }
  }
  return yield* Effect.gen(function* () {
    for (const { id } of input.shells) {
      const blocked = shelveBlocker(yield* input.records(id));
      if (blocked !== undefined) return keep(`thread ${id}: ${blocked}`);
      if (yield* input.terminalBusy(id)) return keep(`thread ${id}: its terminal runs a program`);
    }
    const processes = yield* input.processes;
    if (processes.length > 0) return keep(`a process runs in it: ${processes[0]}`);
    const work = yield* input.work;
    if (work.kind === "unpushed" && !input.packUnpushedWork) {
      return keep(`it holds unpushed work (${work.detail})`);
    }
    return { verdict: "pack", work } as const;
  }).pipe(Effect.catch((error) => Effect.succeed(keep(error.message))));
});

// oxlint-disable effecttsgo/node-builtin-import -- a world and its capsule are host directories.
import * as NodeFS from "node:fs";

import type { OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { packTaskWorld, type TaskWorldWork, verifyTaskWorldCapsule } from "../world/TaskWorlds.ts";
import { SETTLED_STATE_KEPT_MS } from "../world/worldTeardown.ts";
import { type GateRecords, shelveBlocker } from "./moveGate.ts";
import { recoverShelving, shelvingAsideDir, taskWorldShelfDirFor } from "./shelvedDir.ts";

type ShelfShell = Pick<
  OrchestrationV2ThreadShell,
  "id" | "move" | "updatedAt" | "settledAt" | "archivedAt" | "latestRunCompletedAt"
>;

export const lastTouchedMs = (shell: ShelfShell) =>
  Math.max(
    ...[shell.updatedAt, shell.settledAt, shell.archivedAt, shell.latestRunCompletedAt]
      .filter((value) => value != null)
      .map((value) => DateTime.toEpochMillis(value)),
  );

class ShelveError extends Schema.TaggedError<ShelveError>()("ShelveError", {
  message: Schema.String,
}) {}

/** Why a thread still needs its world on the disk, or undefined once it rested for days. */
export function stillInUse(shell: ShelfShell, nowMs: number): string | undefined {
  if (shell.archivedAt === null && shell.settledAt == null) {
    return `thread ${shell.id} is not settled`;
  }
  if (shell.move !== undefined && shell.move.state !== "arrived") {
    return `thread ${shell.id} is ${shell.move.state}`;
  }
  return nowMs - lastTouchedMs(shell) < SETTLED_STATE_KEPT_MS
    ? `thread ${shell.id} was touched less than three days ago`
    : undefined;
}

/**
 * What a Task World holds that may leave its folder for a capsule on this host. Fails with why it
 * stays: a thread still needs it, something runs in it, or it has unpushed work the host keeps.
 */
export const shelvableWork = Effect.fn("shelvableWork")(function* <
  E extends { readonly message: string },
  R,
>(input: {
  readonly shells: ReadonlyArray<ShelfShell>;
  readonly nowMs: number;
  readonly packUnpushedWork: boolean;
  readonly records: (threadId: ThreadId) => Effect.Effect<GateRecords, E, R>;
  readonly terminalBusy: (threadId: ThreadId) => Effect.Effect<boolean, never, R>;
  readonly processes: Effect.Effect<ReadonlyArray<string>, E, R>;
  readonly work: Effect.Effect<TaskWorldWork, E, R>;
}) {
  const keep = (message: string) => new ShelveError({ message });
  if (input.shells.length === 0) return yield* keep("no thread uses it");
  for (const shell of input.shells) {
    const inUse = stillInUse(shell, input.nowMs);
    if (inUse !== undefined) return yield* keep(inUse);
  }
  for (const { id } of input.shells) {
    const blocked = shelveBlocker(yield* input.records(id));
    if (blocked !== undefined) return yield* keep(`thread ${id}: ${blocked}`);
    if (yield* input.terminalBusy(id)) {
      return yield* keep(`thread ${id}: its terminal runs a program`);
    }
  }
  const processes = yield* input.processes;
  if (processes.length > 0) return yield* keep(`a process runs in it: ${processes[0]}`);
  const work = yield* input.work;
  if (work.kind === "unpushed" && !input.packUnpushedWork) {
    return yield* keep(`it holds unpushed work (${work.detail})`);
  }
  return work;
});

const attempt = (what: string, run: () => void) =>
  Effect.try({
    try: run,
    catch: (cause) => new ShelveError({ message: `${what}: ${String(cause)}` }),
  });

const removeDir = (dir: string) =>
  attempt(`${dir} can't be removed`, () => NodeFS.rmSync(dir, { recursive: true, force: true }));

/**
 * Settles what an earlier shelving of the world left aside: puts the world back, or deletes the copy
 * whose capsule is on the shelf.
 */
export const settleShelving = Effect.fn("settleShelving")(function* (
  baseDir: string,
  root: string,
) {
  const { shelvedCopy, stray } = yield* Effect.try({
    try: () => recoverShelving(baseDir, root),
    catch: (cause) =>
      new ShelveError({
        message: `the world waits in ${shelvingAsideDir(root)} and can't go back: ${String(cause)}`,
      }),
  });
  if (stray !== undefined) {
    yield* Effect.logWarning(
      "Something appeared where a Task World belongs; it is kept beside it",
      { root, stray },
    );
  }
  // The shelf holds the world, so what a failed delete leaves is the next sweep's to delete.
  if (shelvedCopy !== undefined) {
    yield* removeDir(shelvedCopy).pipe(Effect.ignoreCause({ log: true }));
  }
});

/**
 * Moves a Task World to the shelf, under its lease. The folder is renamed first, so nothing finds it
 * while its capsule is compared with it. Any end before the capsule is published puts it back.
 */
export const shelveFolder = Effect.fn("shelveFolder")(function* <
  E extends { message: string },
  R,
>(input: {
  readonly baseDir: string;
  readonly slug: string;
  readonly root: string;
  readonly stop: Effect.Effect<void, E, R>;
  /** Asked again after the minutes packing takes: may the world still go? */
  readonly stillDue: Effect.Effect<void, E, R>;
  readonly record: (archiveBytes: number) => Effect.Effect<void, E, R>;
  readonly unrecord: Effect.Effect<void, never, R>;
  readonly onCapsuleFailed: (reason: string) => void;
  /** Where the mirrors are, when not where the host keeps them. */
  readonly cacheDir?: string;
}) {
  const { baseDir, slug, root } = input;
  const shelf = taskWorldShelfDirFor(baseDir, slug, root);
  // A crash here leaves a name no turn looks for, not an unproven capsule one would unpack.
  const packing = `${shelf}.packing`;
  if (NodeFS.existsSync(shelf)) {
    return yield* new ShelveError({ message: `an earlier capsule of it is in ${shelf}` });
  }
  const aside = shelvingAsideDir(root);
  const capsule = Effect.gen(function* () {
    yield* removeDir(packing);
    yield* attempt("its capsule has no place", () =>
      NodeFS.mkdirSync(packing, { recursive: true }),
    );
    const { archiveBytes } = yield* packTaskWorld({ worldDir: root, outDir: packing, shelf: true });
    yield* attempt("it can't be moved aside", () => NodeFS.renameSync(root, aside));
    const { leftOut } = yield* verifyTaskWorldCapsule({
      worldDir: aside,
      sourceDir: root,
      capsuleDir: packing,
      cacheDir: input.cacheDir,
    });
    return { archiveBytes, leftOut };
  }).pipe(Effect.tapError((error) => Effect.sync(() => input.onCapsuleFailed(error.message))));

  const proven = yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const proven = yield* restore(
        input.stop.pipe(
          Effect.andThen(capsule),
          Effect.tap(() => input.stillDue),
        ),
      );
      yield* attempt("its capsule can't go on the shelf", () => NodeFS.renameSync(packing, shelf));
      yield* input
        .record(proven.archiveBytes)
        .pipe(
          Effect.onError(() =>
            attempt("its capsule can't leave the shelf", () =>
              NodeFS.renameSync(shelf, packing),
            ).pipe(Effect.andThen(input.unrecord), Effect.ignoreCause({ log: true })),
          ),
        );
      return proven;
    }).pipe(
      Effect.onError(() =>
        settleShelving(baseDir, root).pipe(
          Effect.andThen(removeDir(packing)),
          Effect.ignoreCause({ log: true }),
        ),
      ),
    ),
  );
  yield* settleShelving(baseDir, root).pipe(Effect.ignoreCause({ log: true }));
  return proven;
});

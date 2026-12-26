// oxlint-disable effecttsgo/node-builtin-import -- a world and its capsule are host directories.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { PackTaskWorlds } from "@t3tools/contracts/settings";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  packTaskWorld,
  type TaskWorldWork,
  unpackTaskWorld,
  verifyTaskWorldCapsule,
} from "../world/TaskWorlds.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { removeWorkspaceDirectory as removeDir } from "../workspace/WorkspaceCommand.ts";
import { SETTLED_STATE_KEPT_MS } from "../world/worldTeardown.ts";
import { type GateRecords, shelveBlocker } from "./moveGate.ts";
import {
  asideWorldRoot,
  provenCopyMark,
  putInPlace,
  recoverShelving,
  renameDurably,
  retireAside,
  shelvedCopyRoot,
  shelvingAsideDir,
  syncPath,
  taskWorldShelfDirFor,
} from "./shelvedDir.ts";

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

/** Whether the thread is on this host for good: "arrived" and "failed" only tell how it went. */
export const moveEnded = ({ move }: Pick<ShelfShell, "move">) =>
  move === undefined || move.state === "arrived" || move.state === "failed";

/** Why a thread still needs its world on the disk, or undefined once it rested for days. */
export function stillInUse(shell: ShelfShell, nowMs: number): string | undefined {
  if (shell.archivedAt === null && shell.settledAt == null) {
    return `thread ${shell.id} is not settled`;
  }
  if (!moveEnded(shell)) {
    return `thread ${shell.id} is ${shell.move?.state}`;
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
  /** Read first and last, so a host told to stop is heard whatever took long in between. */
  readonly pack: Effect.Effect<PackTaskWorlds, E, R>;
  readonly records: (threadId: ThreadId) => Effect.Effect<GateRecords, E, R>;
  readonly terminalBusy: (threadId: ThreadId) => Effect.Effect<boolean, never, R>;
  /** Projects whose own folder is in the world: their threads run there without a world. */
  readonly projects: ReadonlyArray<string>;
  readonly processes: Effect.Effect<ReadonlyArray<string>, E, R>;
  readonly work: Effect.Effect<TaskWorldWork, E, R>;
}) {
  const keep = (message: string) => new ShelveError({ message });
  const stopped = "this host packs no Task Worlds";
  if ((yield* input.pack) === "never") return yield* keep(stopped);
  if (input.shells.length === 0) return yield* keep("no thread uses it");
  for (const shell of input.shells) {
    const inUse = stillInUse(shell, input.nowMs);
    if (inUse !== undefined) return yield* keep(inUse);
  }
  if (input.projects[0] !== undefined) {
    return yield* keep(`the project ${input.projects[0]} has its folder in it`);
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
  const pack = yield* input.pack;
  if (pack === "never") return yield* keep(stopped);
  if (work.kind === "unpushed" && pack !== "all") {
    return yield* keep(`it holds unpushed work (${work.detail})`);
  }
  return work;
});

const attempt = <A>(what: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) => new ShelveError({ message: `${what}: ${String(cause)}` }),
  });

/** Settles what an earlier shelving of the world left aside (`recoverShelving`). */
export const settleShelving = Effect.fn("settleShelving")(function* (
  baseDir: string,
  root: string,
) {
  const stray = yield* Effect.try({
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
});

/** Deletes a copy T3 has marked as proven, and then the mark. */
const deleteProvenCopy = (mark: string, copy: string) =>
  removeDir(copy).pipe(Effect.andThen(removeDir(mark)));

const markProven = (mark: string) =>
  attempt("its proof can't be recorded", () => {
    NodeFS.mkdirSync(NodePath.dirname(mark), { recursive: true });
    NodeFS.writeFileSync(mark, "");
    syncPath(NodePath.dirname(mark));
  });

/**
 * Deletes a copy an interrupted shelving left. Without T3's mark it is compared with its capsule
 * first, and stays when it differs or the capsule is gone.
 */
export const clearShelvedCopy = Effect.fn("clearShelvedCopy")(function* <
  E extends { message: string },
  R,
>(input: {
  readonly baseDir: string;
  readonly copy: string;
  readonly root: string;
  readonly processes: Effect.Effect<ReadonlyArray<string>, E, R>;
  readonly mayDelete: Effect.Effect<void, E, R>;
  readonly cacheDir?: string;
}) {
  const { baseDir, copy, root } = input;
  yield* input.mayDelete;
  const mark = provenCopyMark(baseDir, copy);
  if (!NodeFS.existsSync(mark)) {
    const capsuleDir = taskWorldShelfDirFor(baseDir, NodePath.basename(root), root);
    if (!NodeFS.existsSync(NodePath.join(capsuleDir, "capsule.json"))) {
      return yield* new ShelveError({ message: "no capsule is left to compare it with" });
    }
    const [process] = yield* input.processes;
    if (process !== undefined) {
      return yield* new ShelveError({ message: `a process runs in it: ${process}` });
    }
    yield* verifyTaskWorldCapsule({
      worldDir: copy,
      sourceDir: root,
      capsuleDir,
      cacheDir: input.cacheDir,
    });
    // Asked again after the minutes that takes, and before the mark that lets a later sweep skip it.
    yield* input.mayDelete;
    yield* markProven(mark);
  }
  yield* deleteProvenCopy(mark, copy);
});

/** Settles every world an interrupted shelving left in a worlds folder, each under its lease. */
export const settleLeftovers = Effect.fn("settleLeftovers")(function* <
  E extends { message: string },
  R,
>(input: {
  readonly baseDir: string;
  readonly worldsRoot: string;
  /** Fails when copies whose capsule is on the shelf must stay. Worlds left aside go back anyway. */
  readonly mayDelete: Effect.Effect<void, E, R>;
  readonly processes: (dir: string) => Effect.Effect<ReadonlyArray<string>, E, R>;
  readonly onKept: (dir: string, error: { readonly message: string }) => Effect.Effect<void>;
  readonly cacheDir?: string;
}) {
  const { baseDir } = input;
  if (!NodeFS.existsSync(input.worldsRoot)) return;
  const worldsRoot = NodeFS.realpathSync(input.worldsRoot);
  for (const name of NodeFS.readdirSync(worldsRoot)) {
    const dir = NodePath.join(worldsRoot, name);
    const root = asideWorldRoot(dir);
    if (root !== undefined) {
      yield* withWorkspaceLease(root, settleShelving(baseDir, root)).pipe(
        Effect.catch((error) => input.onKept(dir, error)),
      );
    }
  }
  // Also the copies the loop above just named.
  for (const name of NodeFS.readdirSync(worldsRoot)) {
    const copy = NodePath.join(worldsRoot, name);
    const root = shelvedCopyRoot(copy);
    if (root !== undefined) {
      yield* withWorkspaceLease(
        root,
        clearShelvedCopy({
          baseDir,
          copy,
          root,
          processes: input.processes(copy),
          mayDelete: input.mayDelete,
          ...(input.cacheDir === undefined ? {} : { cacheDir: input.cacheDir }),
        }),
      ).pipe(Effect.catch((error) => input.onKept(copy, error)));
    }
  }
});

/**
 * Brings a Task World back from the shelf, under its lease, and returns where a folder went that
 * stood in its place. It is unpacked beside its place, where only this uses the folder.
 */
export const unshelveFolder = Effect.fn("unshelveFolder")(function* (input: {
  readonly baseDir: string;
  readonly root: string;
  readonly cacheDir?: string;
}) {
  const { baseDir, root } = input;
  const slug = NodePath.basename(root);
  const shelf = taskWorldShelfDirFor(baseDir, slug, root);
  const staging = NodePath.join(NodePath.dirname(root), `.t3-unshelving-${slug}`);
  const unpacked = `${shelf}.unpacked`;
  yield* removeDir(staging);
  yield* removeDir(unpacked);
  yield* unpackTaskWorld({
    fromDir: shelf,
    toDir: staging,
    finalDir: root,
    cacheDir: input.cacheDir,
  }).pipe(Effect.tapError(() => removeDir(staging).pipe(Effect.ignoreCause({ log: true }))));
  // One step for the fiber: a turn stopped between the two would unpack the old capsule again, over
  // what was written since. Its new name does the same for a deletion that stops halfway.
  const stray = yield* attempt("the unpacked world can't take its place", () => {
    const kept = putInPlace(staging, root);
    renameDurably(shelf, unpacked);
    return kept;
  });
  yield* removeDir(unpacked).pipe(Effect.ignoreCause({ log: true }));
  return stray;
});

/**
 * Moves a Task World to the shelf, under its lease. The folder is renamed before `stillDue` looks
 * for processes and before it is compared with its capsule, so whatever could still write to it is
 * either found or no longer reaches it. Any end before the capsule is published puts it back.
 */
export const shelveFolder = Effect.fn("shelveFolder")(function* <
  E extends { message: string },
  R,
>(input: {
  readonly baseDir: string;
  readonly slug: string;
  readonly root: string;
  /** When `readTaskWorldWork` read what the world holds. */
  readonly asOf: number;
  readonly stop: Effect.Effect<void, E, R>;
  /**
   * May the world still go, and does nothing run in it? Asked with the folder aside, before it is
   * compared and again after.
   */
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
  const failed = <A, F extends { message: string }, S>(step: Effect.Effect<A, F, S>) =>
    step.pipe(Effect.tapError((error) => Effect.sync(() => input.onCapsuleFailed(error.message))));
  const pack = Effect.gen(function* () {
    yield* removeDir(packing);
    yield* attempt("its capsule has no place", () =>
      NodeFS.mkdirSync(packing, { recursive: true }),
    );
    return yield* packTaskWorld({ worldDir: root, outDir: packing, shelf: true });
  }).pipe(failed);
  const verify = verifyTaskWorldCapsule({
    worldDir: aside,
    sourceDir: root,
    capsuleDir: packing,
    asOf: input.asOf,
    cacheDir: input.cacheDir,
  }).pipe(failed);

  const proven = yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const proven = yield* restore(
        Effect.gen(function* () {
          yield* input.stop;
          const { archiveBytes } = yield* pack;
          yield* attempt("it can't be moved aside", () => renameDurably(root, aside));
          yield* input.stillDue;
          const { leftOut } = yield* verify;
          // Whatever the first look missed had to stay hidden through the whole comparison.
          yield* input.stillDue;
          return { archiveBytes, leftOut };
        }),
      );
      yield* attempt("its capsule can't go on the shelf", () => renameDurably(packing, shelf));
      yield* input
        .record(proven.archiveBytes)
        .pipe(
          Effect.onError(() =>
            attempt("its capsule can't leave the shelf", () => renameDurably(shelf, packing)).pipe(
              Effect.andThen(input.unrecord),
              Effect.ignoreCause({ log: true }),
            ),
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
  // The shelf holds the world, so what a failure leaves here is the next sweep's to delete.
  yield* Effect.gen(function* () {
    const copy = yield* attempt("it can't be retired", () => retireAside(root));
    const mark = provenCopyMark(baseDir, copy);
    yield* markProven(mark);
    yield* deleteProvenCopy(mark, copy);
  }).pipe(Effect.ignoreCause({ log: true }));
  return proven;
});

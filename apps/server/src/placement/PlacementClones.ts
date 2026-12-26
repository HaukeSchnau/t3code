/**
 * The repositories placement clones for threads on this machine (patches/fleet-placement.md,
 * "Cold hosts"). Each is a hidden (archived) project. Once they take more disk than
 * `CLONE_BUDGET_BYTES` together, the least recently used ones go, as long as no thread holds
 * them and they hold no work a remote lacks.
 */
import { CommandId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { workspaceUse } from "../workspace/ManagedWorkspaces.ts";
import { runWorkspaceCommand, runWorkspaceCommandOrFail } from "../workspace/WorkspaceCommand.ts";
import {
  withWorkspaceLease,
  withWorkspaceRemovalReservation,
} from "../workspace/workspaceLease.ts";
import { threadWorldNotesState } from "../world/ThreadWorldLauncher.ts";
import { busyReason } from "../world/worldTeardown.ts";

export const CLONE_BUDGET_BYTES = 30 * 1024 ** 3;

/**
 * How long the sweep leaves a clone placement offered as warm. A decider trusts the offer for a
 * minute (Placement's MATCH_TTL_MS), and a launch's retries reuse the decision for 30 minutes
 * after it was made (DECISION_TTL_MS); this outlasts both.
 */
export const OFFER_HOLD_MS = 60 * 60_000;

/** The hidden clones placement offered as warm, by project folder. */
export const makeCloneOffers = Effect.gen(function* () {
  const offers = yield* Ref.make<ReadonlyMap<string, number | "withdrawn">>(new Map());
  /** Records an offer; false while the sweep removes the clone. */
  const offer = (workspaceRoot: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Ref.modify(offers, (current) =>
        current.get(workspaceRoot) === "withdrawn"
          ? [false, current]
          : [true, new Map(current).set(workspaceRoot, now)],
      ),
    );
  /** Runs `effect` with these folders withdrawn from offers, unless one was offered lately. */
  const unlessOffered = Effect.fn("PlacementClones.unlessOffered")(function* <A, E, R>(
    workspaceRoots: ReadonlyArray<string>,
    effect: Effect.Effect<A, E, R>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const withdrawn = yield* Ref.modify(offers, (current) => {
      const held = workspaceRoots.some((root) => {
        const at = current.get(root);
        return at === "withdrawn" || (at !== undefined && now - at < OFFER_HOLD_MS);
      });
      if (held) return [false, current] as const;
      const next = new Map(current);
      for (const root of workspaceRoots) next.set(root, "withdrawn");
      return [true, next] as const;
    });
    if (!withdrawn) return Option.none<A>();
    return yield* effect.pipe(
      Effect.asSome,
      Effect.ensuring(
        Ref.update(offers, (current) => {
          const next = new Map(current);
          for (const root of workspaceRoots) next.delete(root);
          return next;
        }),
      ),
    );
  });
  return { offer, unlessOffered };
});
export type CloneOffers = Effect.Success<typeof makeCloneOffers>;

/** `<baseDir>/placement/repos`, where each clone sits at its repository's path. */
const placementClonesRoot = (path: Path.Path, baseDir: string) =>
  path.join(baseDir, "placement", "repos");

const isWithin = (path: Path.Path, parent: string, child: string) => {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
};

/** Whether a project's folder lies in one of placement's clones. */
export const isPlacementClone = (path: Path.Path, baseDir: string, workspaceRoot: string) =>
  workspaceRoot !== placementClonesRoot(path, baseDir) &&
  isWithin(path, placementClonesRoot(path, baseDir), workspaceRoot);

/**
 * Clones placement registered before they were hidden become hidden, once. A clone someone shows
 * again afterwards is theirs: placement still starts threads in it, but never removes it.
 */
export const hideEarlierClones = Effect.fn("PlacementClones.hideEarlier")(function* () {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectService.ProjectService;
  const random = yield* SecureRandom.SecureRandom;
  const marker = path.join(baseDir, "placement", "clones-hidden");
  if (yield* fs.exists(marker)) return;
  const visible = (yield* projects.listShells()).filter(
    (project) =>
      project.archivedAt == null && isPlacementClone(path, baseDir, project.workspaceRoot),
  );
  for (const project of visible) {
    yield* projects.update({
      commandId: CommandId.make(`placement:hide:${yield* random.uuidV4()}`),
      projectId: project.id,
      archived: true,
    });
  }
  yield* fs.makeDirectory(path.dirname(marker), { recursive: true });
  yield* fs.writeFileString(marker, "");
  if (visible.length > 0) {
    yield* Effect.logInfo("Placement hid the clones it made before", {
      clones: visible.map((project) => project.workspaceRoot),
    });
  }
});

interface Clone {
  readonly root: string;
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly bytes: number;
  /** When it was cloned or its folder last changed, for the quiet period. */
  readonly createdMs: number;
  readonly lastUsedMs: number;
}

/**
 * Removes the least recently used hidden clones until all of placement's clones fit
 * `budgetBytes`. `exclusive` keeps placement from cloning or reusing a clone meanwhile.
 */
export const evictClones = Effect.fn("PlacementClones.evict")(function* (options: {
  readonly budgetBytes: number;
  readonly exclusive: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly offers: CloneOffers;
}) {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const clonesRoot = placementClonesRoot(path, baseDir);
  // A clone moves here first, so one a restart interrupts never looks like a usable clone.
  const evicted = path.join(baseDir, "placement", "evicted");
  yield* fs.remove(evicted, { recursive: true, force: true });

  const roots = yield* findClones(clonesRoot);
  if (roots.length === 0) return;
  const projectsIn = (root: string) =>
    projects
      .listShells()
      .pipe(
        Effect.map((shells) =>
          shells.filter(
            (project) =>
              isPlacementClone(path, baseDir, project.workspaceRoot) &&
              isWithin(path, root, project.workspaceRoot),
          ),
        ),
      );
  const usesOf = (owned: ReadonlyArray<OrchestrationProjectShell>) =>
    Effect.forEach(owned, (project) =>
      threads
        .getShellSnapshot({ projectId: project.id })
        .pipe(
          Effect.map((snapshot) =>
            [...snapshot.threads, ...snapshot.archivedThreads].map(workspaceUse),
          ),
        ),
    ).pipe(Effect.map((uses) => uses.flat()));

  const clones: Array<Clone> = [];
  for (const root of roots) {
    const clone = yield* Effect.gen(function* () {
      const owned = yield* projectsIn(root);
      const info = yield* fs.stat(root);
      const createdMs = Math.max(
        Option.match(info.mtime, { onNone: () => 0, onSome: (mtime) => mtime.getTime() }),
        ...owned.map((project) => Date.parse(project.createdAt)),
      );
      const uses = yield* usesOf(owned);
      return {
        root,
        projects: owned,
        bytes: yield* diskUsage(root),
        createdMs,
        lastUsedMs: Math.max(createdMs, ...uses.map((use) => use.lastActivityMs)),
      } satisfies Clone;
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not measure a placement clone", {
          root,
          reason: error.message,
        }).pipe(Effect.as(undefined)),
      ),
    );
    if (clone !== undefined) clones.push(clone);
  }
  let over = clones.reduce((total, clone) => total + clone.bytes, 0) - options.budgetBytes;
  if (over <= 0) return;

  /**
   * Why the clone stays, or where its files went. Read again under the reservation turn starts
   * take and placement's own exclusion, so no clone reuses its project meanwhile.
   */
  const moveAwayUnlessHeld = (clone: Clone) =>
    withWorkspaceRemovalReservation(
      fs,
      path,
      clone.root,
      withWorkspaceLease(
        clone.root,
        Effect.gen(function* () {
          const owned = yield* projectsIn(clone.root);
          const busy = busyReason({
            nowMs: DateTime.toEpochMillis(yield* DateTime.now),
            createdMs: clone.createdMs,
            threads: yield* usesOf(owned),
          });
          if (busy !== undefined) return { kept: busy };
          const notes = yield* threadWorldNotesState(clone.root).pipe(Effect.option);
          if (Option.isNone(notes)) return { kept: "its git state could not be read" };
          if (notes.value.dirty > 0 || notes.value.ahead > 0)
            return { kept: "it holds work no remote has" };
          if (yield* hidesTrackedChanges(clone.root))
            return { kept: "git status may not show all its changes" };
          const worktrees = yield* linkedWorktrees(clone.root).pipe(Effect.option);
          if (Option.isNone(worktrees)) return { kept: "its worktrees could not be listed" };
          if (worktrees.value.length > 0) return { kept: "worktrees of it remain" };
          yield* fs.makeDirectory(evicted, { recursive: true });
          const trash = path.join(evicted, yield* random.uuidV4());
          // Last, so that showing it or a launch offered it meanwhile still keeps it.
          const latest = yield* projectsIn(clone.root);
          if (latest.some((project) => project.archivedAt == null))
            return { kept: "someone shows it as a project" };
          const removed = yield* options.offers.unlessOffered(
            latest.map((project) => project.workspaceRoot),
            Effect.gen(function* () {
              yield* fs.rename(clone.root, trash);
              // One whose threads remain keeps them readable, and the next clone reuses it.
              for (const project of latest) {
                yield* projects
                  .delete({
                    commandId: CommandId.make(`placement:evict:${yield* random.uuidV4()}`),
                    projectId: project.id,
                  })
                  .pipe(
                    Effect.catch((error) =>
                      error._tag === "ProjectNotEmptyError"
                        ? Effect.void
                        : Effect.logWarning("Could not remove a removed clone's project", error),
                    ),
                  );
              }
              return trash;
            }),
          );
          return Option.match(removed, {
            onNone: () => ({ kept: "placement offered it for a launch in the last hour" }),
            onSome: (trash) => ({ trash }),
          });
        }),
      ),
    );

  const candidates = clones
    .filter((clone) => clone.projects.every((project) => project.archivedAt != null))
    .toSorted((left, right) => left.lastUsedMs - right.lastUsedMs);
  for (const clone of candidates) {
    if (over <= 0) break;
    const outcome = yield* options
      .exclusive(moveAwayUnlessHeld(clone))
      .pipe(
        Effect.catch((error) =>
          Effect.succeed({ kept: `it could not be checked: ${error.message}` }),
        ),
      );
    if ("kept" in outcome) {
      yield* Effect.logDebug("Keeping a placement clone", {
        root: clone.root,
        reason: outcome.kept,
      });
      continue;
    }
    over -= clone.bytes;
    yield* Effect.logInfo("Removed a placement clone to stay within its disk budget", {
      root: clone.root,
      bytes: clone.bytes,
    });
    yield* fs
      .remove(outcome.trash, { recursive: true, force: true })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("A removed placement clone's files remain until the next sweep", error),
        ),
      );
  }
  if (over > 0) {
    yield* Effect.logInfo("Placement's clones stay over their disk budget", { overBytes: over });
  }
});

/** Every clone under `root`: a folder with `.git`, found before going into it. */
const findClones = Effect.fn("PlacementClones.find")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const found: Array<string> = [];
  const pending = [root];
  while (pending.length > 0) {
    const folder = pending.pop()!;
    const names = yield* fs
      .readDirectory(folder)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    if (folder !== root && names.includes(".git")) {
      found.push(folder);
      continue;
    }
    for (const name of names) {
      // A clone still being made, beside the place it moves to when it is done.
      if (name.includes(".cloning-")) continue;
      const child = path.join(folder, name);
      const info = yield* fs.lstat(child).pipe(Effect.option);
      if (Option.isSome(info) && info.value.type === "Directory") pending.push(child);
    }
  }
  return found;
});

/** Bytes on disk; 0 when `du` reports nothing, so an unmeasured clone never pushes others out. */
const diskUsage = Effect.fn("PlacementClones.diskUsage")(function* (root: string) {
  // `du` still prints the total after a file it could not read.
  const result = yield* runWorkspaceCommand({
    operation: "PlacementClones.diskUsage",
    command: "du",
    args: ["-sk", "--", root],
    timeout: "10 minutes",
  });
  const kib = Number.parseInt(result.stdout, 10);
  return Number.isFinite(kib) ? kib * 1024 : 0;
});

/**
 * Whether git status may skip edits: tracked files flagged assume-unchanged or skip-worktree.
 * A list it could not read counts as one.
 */
const hidesTrackedChanges = Effect.fn("PlacementClones.hidesTrackedChanges")(function* (
  root: string,
) {
  const listed = yield* runWorkspaceCommand({
    operation: "PlacementClones.hidesTrackedChanges",
    command: "git",
    args: ["-C", root, "ls-files", "-v", "-z"],
    maxOutputBytes: 64 * 1024 * 1024,
  });
  return (
    listed.code !== 0 ||
    listed.stdoutTruncated ||
    listed.stdout.split("\0").some((entry) => /^[a-zS] /.test(entry))
  );
});

/** Linked worktrees of the clone that are still on disk. */
const linkedWorktrees = Effect.fn("PlacementClones.linkedWorktrees")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const listed = yield* runWorkspaceCommandOrFail({
    operation: "PlacementClones.linkedWorktrees",
    command: "git",
    args: ["-C", root, "worktree", "list", "--porcelain", "-z"],
  });
  const paths = listed
    .split("\0")
    .flatMap((line) => (line.startsWith("worktree ") ? [line.slice("worktree ".length)] : []))
    // The first is the clone itself.
    .slice(1);
  return yield* Effect.filter(paths, (worktree) =>
    fs.exists(worktree).pipe(Effect.orElseSucceed(() => true)),
  );
});

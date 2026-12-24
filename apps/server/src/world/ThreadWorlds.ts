// oxlint-disable effecttsgo/node-builtin-import -- thread worlds are host directories.
/**
 * T3's side of fleet worlds (patches/worlds.md): a project per configured world, a thread world
 * per thread, Claude's checkout hook, the thread's world state, and teardown that never loses
 * work no remote has (patches/worlds.md).
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import {
  CommandId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  type ThreadId,
  type WorldId,
  type WorldListItem,
  type WorldSettings,
  type WorldThreadMember,
  type WorldThreadStatus,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  readShelvedTaskWorldSourceDir,
  shelvedDirFor,
  shelvingAsideDir,
  taskWorldShelfDirFor,
} from "../capsules/shelvedDir.ts";
import { settleShelving } from "../capsules/taskWorldShelf.ts";
import type * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { readSeparateProject, rootsWithPrivateState } from "../project/SeparateProjectRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  deleteIsolatedWorkspace,
  isolatedWorkspacesAvailable,
} from "../workspace/IsolatedWorkspaces.ts";
import { workspaceUse } from "../workspace/ManagedWorkspaces.ts";
import {
  ManagedWorkspaceError,
  runWorkspaceCommand,
  runWorkspaceCommandOrFail,
} from "../workspace/WorkspaceCommand.ts";
import { removeWorkspaceDirectory } from "../workspace/WorkspaceCommand.ts";
import {
  withWorkspaceLease,
  withWorkspaceRemovalReservation,
} from "../workspace/workspaceLease.ts";
import {
  canonicalTaskWorldPath,
  configuredCatalogPath,
  configuredWorldsDir,
  ensureTaskWorldEnvDirs,
  findTaskWorld,
  hasTaskModeWorld,
  isConfinedTaskWorldRoot,
  isT3ManagedTaskWorld,
  isTaskWorld,
  listTaskWorlds as listTaskWorldsCli,
  prepareTaskWorldWorker,
  pushTaskWorldNotes,
  readTaskWorldStatus,
  removeTaskWorld,
  removeTaskWorldWorker,
  shelvedTaskWorldMatch,
  taskWorldCheckouts,
  taskWorldEnv,
  taskWorldInstructions,
  taskWorldLooseFiles,
  taskWorldWorkerAt,
  taskWorldWorkerAtCanonical,
  unpackTaskWorld,
} from "./TaskWorlds.ts";
import { looseFiles, removeEmptyTree } from "./looseFiles.ts";
import {
  type CapsuleResidue,
  forgetThreadWorldState,
  importThreadCapsule,
  keepThreadWorldHomeFile,
  pushThreadWorldNotes,
  registeredThreadKey,
  registerThreadWorld,
  retireMovedThreadWorld,
  stopThreadWorld,
  threadSliceUsage,
  threadWorldHomeChanges,
  threadWorldNotesState,
} from "./ThreadWorldLauncher.ts";
import {
  isInWorlds,
  isWorldProjectRoot,
  threadWorldOf,
  threadWorldRoot,
  worldProjectRoot,
  worldThreadKey,
  worldThreadSlice,
} from "./threadWorldPaths.ts";
import {
  type CheckoutOutcome,
  commandDirectories,
  hookDecision,
  worldDirectories,
} from "./worldHook.ts";
import { worldfsRequest, worldfsSocketPath } from "./WorldfsClient.ts";
import { stopWorldsForRelease, worldUsers } from "./worldfsRelease.ts";
import { checkpointRefPrefixes, mirrorAnchor, writeCheckoutBaselines } from "./worldCheckpoints.ts";
import { decodeWorldCatalog, worldsCacheRoot } from "./worldCatalog.ts";
import {
  decodeDaemonThreadRepos,
  decodeDaemonThreadStatus,
  emptyWorldThreadStatus,
  reposToReopen,
  toWorldThreadStatus,
  worldCheckouts,
} from "./worldStatus.ts";
import { busyReason, rootsToForget, stateExpired, teardownDecision } from "./worldTeardown.ts";
import { WorldThreadHooks } from "./WorldThreadHooks.ts";
import { abandonUndoneTurns } from "./worldTurnHooks.ts";

const STATUS_TIMEOUT_MS = 15_000;
// A checkout past the free 20 waits for the cap's throttle.
const CHECKOUT_TIMEOUT_MS = 120_000;

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const available = isolatedWorkspacesAvailable(platform, environment);
  const context = yield* Effect.context<
    | ProcessRunner.ProcessRunner
    | CheckpointStore.CheckpointStore
    | IdAllocator.IdAllocatorV2
    | Digest.Digest
    | FileSystem.FileSystem
    | Path.Path
  >();
  const fileSystem = yield* FileSystem.FileSystem;

  const settings = settingsService.getSettings.pipe(Effect.orElseSucceed(() => undefined));

  /** The configured thread world containing `cwd`, with its daemon key once registered. */
  const threadWorld = Effect.fn("ThreadWorlds.threadWorld")(function* (cwd: string) {
    const current = yield* settings;
    if (!available || current === undefined) return undefined;
    const world = threadWorldOf(config.baseDir, current.worlds, cwd);
    if (world === undefined) return undefined;
    const thread = yield* registeredThreadKey(world.root).pipe(
      Effect.provide(context),
      Effect.orElseSucceed(() => undefined),
    );
    return { ...world, thread, socket: worldfsSocketPath(environment) };
  });

  // The last failed notes push per thread world, shown on its notes until a push succeeds.
  const notesErrors = new Map<string, string>();
  const notesLocks = new Map<string, Semaphore.Semaphore>();
  // Serializes concurrent lead + worker unshelve calls per canonical Task World root.
  const unshelveLocks = new Map<string, Semaphore.Semaphore>();

  /** The world repo at the thread world's root, as one more repo with work no remote has. */
  const notesRepo = Effect.fn("ThreadWorlds.notesRepo")(function* (
    world: NonNullable<Effect.Success<ReturnType<typeof threadWorld>>>,
  ) {
    if (world.settings.repo === undefined) return [];
    if (!NodeFS.existsSync(NodePath.join(world.root, ".git"))) return [];
    const error = notesErrors.get(world.root);
    const state = yield* threadWorldNotesState(world.root).pipe(
      Effect.provide(context),
      Effect.map((notes) => ({ ...notes, error })),
      Effect.catch((cause) => Effect.succeed({ dirty: 0, ahead: 0, error: cause.message })),
    );
    return [
      {
        repo: world.settings.repo,
        dir: ".",
        checkedOut: true,
        dirty: state.dirty,
        commits: state.ahead,
        branches: [],
        // A state that couldn't be read is never a clean one.
        lostOnTeardown: state.dirty > 0 || state.ahead > 0 || state.error !== undefined,
        ...(state.error === undefined ? {} : { error: state.error }),
      },
    ];
  });

  const readStatus = Effect.fn("ThreadWorlds.readStatus")(function* (
    world: NonNullable<Effect.Success<ReturnType<typeof threadWorld>>>,
  ): Effect.fn.Return<WorldThreadStatus> {
    const thread = world.thread;
    const [daemon, notes, home, usage] = yield* Effect.all(
      [
        readDaemonStatus(world),
        notesRepo(world),
        // A torn-down thread world keeps its home layer for a thread that resumes.
        threadWorldHomeChanges(world.root).pipe(
          Effect.provide(context),
          Effect.orElseSucceed(() => undefined),
        ),
        thread === undefined
          ? Effect.undefined
          : threadSliceUsage(worldThreadSlice(thread)).pipe(
              Effect.provide(context),
              Effect.orElseSucceed(() => undefined),
            ),
      ],
      { concurrency: "unbounded" },
    );
    // Shown when the registration says it; an unreadable one only leaves the address out.
    const address = (yield* Effect.tryPromise({
      try: () => readSeparateProject(world.root, environment.AGENT_EXEC_STATE),
      catch: (cause) =>
        new ManagedWorkspaceError({
          operation: "ThreadWorlds.address",
          detail: "Could not read the thread world's registration.",
          cause,
        }),
    }).pipe(Effect.orElseSucceed(() => undefined)))?.network?.address;
    return {
      ...daemon,
      repos: [...notes, ...daemon.repos],
      ...(home === undefined ? {} : { home }),
      ...(usage === undefined ? {} : { usage }),
      ...(address === undefined ? {} : { address }),
    };
  });

  /** Copies the thread's version of a home file to the host's home (agent-exec `home-keep`). */
  const keepHomeFile = Effect.fn("ThreadWorlds.keepHomeFile")(function* (
    cwd: string,
    path: string,
  ) {
    const world = yield* threadWorld(cwd);
    if (world === undefined) {
      return yield* new ManagedWorkspaceError({
        operation: "ThreadWorlds.keepHomeFile",
        detail: "This thread has no thread world whose home could hold the file.",
      });
    }
    yield* keepThreadWorldHomeFile(world.root, path).pipe(Effect.provide(context));
  });

  /** The repos a registered thread world touched, without the seconds `status` spends on work. */
  const daemonRepos = (socket: string, thread: string) =>
    worldfsRequest(socket, { method: "status", thread, brief: true }, STATUS_TIMEOUT_MS).pipe(
      Effect.flatMap(decodeDaemonThreadRepos),
      Effect.mapError((error) => error.message),
    );

  const readDaemonStatus = Effect.fn("ThreadWorlds.readDaemonStatus")(function* (
    world: NonNullable<Effect.Success<ReturnType<typeof threadWorld>>>,
  ): Effect.fn.Return<WorldThreadStatus> {
    if (world.thread === undefined) return emptyWorldThreadStatus(world.id, world.settings.path);
    return yield* worldfsRequest(
      world.socket,
      { method: "status", thread: world.thread },
      STATUS_TIMEOUT_MS,
    ).pipe(
      Effect.flatMap(decodeDaemonThreadStatus),
      Effect.map((status) => toWorldThreadStatus(status, process.pid)),
      // agent-exec registers a thread world with the daemon when it creates it, so a registered
      // world the daemon doesn't know (`unknown-thread`) is unknown state, never a clean one.
      Effect.catch((error) =>
        Effect.succeed({
          ...emptyWorldThreadStatus(world.id, world.settings.path),
          available: false,
          message: error.message,
        }),
      ),
    );
  });

  const taskWorldAt = (cwd: string | null | undefined) =>
    cwd == null || isInWorlds(config.baseDir, cwd) ? undefined : findTaskWorld(cwd);

  const readTaskStatus = Effect.fn("ThreadWorlds.readTaskStatus")(function* (
    taskWorld: NonNullable<ReturnType<typeof findTaskWorld>>,
    cwd: string,
  ): Effect.fn.Return<WorldThreadStatus> {
    const root = taskWorld.root;
    const area = taskWorld.manifest.area;
    const slug = taskWorld.manifest.slug;
    const canonicalRoot = canonicalTaskWorldPath(root);
    const worker = taskWorldWorkerAtCanonical(
      canonicalRoot,
      canonicalTaskWorldPath(cwd),
      root,
    )?.worker;
    const statusResult = yield* readTaskWorldStatus(root).pipe(
      Effect.provide(context),
      Effect.catch((error) =>
        Effect.succeed<WorldThreadStatus>({
          world: area,
          path: root,
          slug,
          available: false,
          message: error.message,
          repos: [],
          refusals: [],
        }),
      ),
    );
    const attachedThreads = yield* threads.getShellSnapshot().pipe(
      Effect.map((snapshot): ReadonlyArray<WorldThreadMember> => {
        const members: Array<WorldThreadMember> = [];
        for (const shell of [...snapshot.threads, ...snapshot.archivedThreads]) {
          if (shell.move?.state === "moved" || shell.worktreePath === null) continue;
          const canonicalCwd = canonicalTaskWorldPath(shell.worktreePath);
          if (
            canonicalCwd !== canonicalRoot &&
            !canonicalCwd.startsWith(`${canonicalRoot}${NodePath.sep}`)
          ) {
            continue;
          }
          const memberWorker = taskWorldWorkerAtCanonical(
            canonicalRoot,
            canonicalCwd,
            root,
          )?.worker;
          members.push({
            threadId: shell.id,
            title: shell.title,
            ...(memberWorker === undefined ? {} : { worker: memberWorker }),
          });
        }
        return members.toSorted((left, right) => {
          const leftLead = left.worker === undefined ? 0 : 1;
          const rightLead = right.worker === undefined ? 0 : 1;
          if (leftLead !== rightLead) return leftLead - rightLead;
          return left.title.localeCompare(right.title);
        });
      }),
      Effect.orElseSucceed((): ReadonlyArray<WorldThreadMember> => []),
    );
    const notesError = notesErrors.get(root);
    return {
      ...statusResult,
      slug,
      ...(worker === undefined ? {} : { worker }),
      threads: attachedThreads,
      repos:
        notesError === undefined
          ? statusResult.repos
          : statusResult.repos.map((repo) =>
              repo.dir === "agent-notes" && repo.error === undefined
                ? { ...repo, error: notesError, lostOnTeardown: true }
                : repo,
            ),
    };
  });

  const listTaskWorlds = Effect.fn("ThreadWorlds.listTaskWorlds")(function* (
    area: WorldId,
  ): Effect.fn.Return<ReadonlyArray<WorldListItem>> {
    const current = yield* settings;
    const worldSettings = current?.worlds[area];
    if (worldSettings === undefined || worldSettings.mode !== "task") return [];
    const worldsDir = configuredWorldsDir(worldSettings);
    const listed = yield* listTaskWorldsCli(worldsDir).pipe(
      Effect.provide(context),
      Effect.orElseSucceed(() => []),
    );
    const areaWorlds = listed.filter((item) => item.area === area);
    if (areaWorlds.length === 0) return [];
    const snapshot = yield* threads
      .getShellSnapshot()
      .pipe(Effect.orElseSucceed(() => ({ threads: [], archivedThreads: [] })));
    const canonicalActivePaths = [...snapshot.threads, ...snapshot.archivedThreads]
      .filter((shell) => shell.move?.state !== "moved" && shell.worktreePath !== null)
      .map((shell) => canonicalTaskWorldPath(shell.worktreePath!));
    return areaWorlds
      .map((item): WorldListItem => {
        const canonicalRoot = canonicalTaskWorldPath(item.path);
        const prefix = `${canonicalRoot}${NodePath.sep}`;
        const threadCount = canonicalActivePaths.filter(
          (canonicalCwd) => canonicalCwd === canonicalRoot || canonicalCwd.startsWith(prefix),
        ).length;
        return {
          slug: item.slug,
          area,
          path: item.path,
          repos: item.repos,
          threadCount,
        };
      })
      .toSorted((left, right) => {
        if (left.threadCount !== right.threadCount) return right.threadCount - left.threadCount;
        return left.slug.localeCompare(right.slug);
      });
  });

  const status = (cwd: string) => {
    const taskWorld = taskWorldAt(cwd);
    if (taskWorld !== undefined) {
      return readTaskStatus(taskWorld, cwd);
    }
    return threadWorld(cwd).pipe(
      Effect.flatMap((world) => (world === undefined ? Effect.undefined : readStatus(world))),
      Effect.orElseSucceed(() => undefined),
    );
  };

  const checkouts = Effect.fn("ThreadWorlds.checkouts")(function* (cwd: string) {
    const taskWorld = taskWorldAt(cwd);
    if (taskWorld !== undefined) return taskWorldCheckouts(taskWorld, cwd);
    const world = yield* threadWorld(cwd);
    if (world?.thread === undefined) return [];
    return worldCheckouts(yield* daemonRepos(world.socket, world.thread), world.root);
  });

  const prepareRewind = Effect.fn("ThreadWorlds.prepareRewind")(function* (input: {
    readonly threadId: ThreadId;
    readonly cwd: string;
    readonly ordinal: number;
  }) {
    const world = yield* threadWorld(input.cwd);
    if (world?.thread === undefined) return;
    const thread = world.thread;
    const checkedOut = yield* checkouts(input.cwd);
    const { checkpointScopes, checkpoints } = yield* threads
      .getCheckpointContext(input.threadId)
      .pipe(Effect.mapError((error) => error.message));
    const reopen = reposToReopen({
      worldPath: world.settings.path,
      checkedOut: new Set(checkedOut.map((checkout) => checkout.worldPath)),
      scopes: checkpointScopes,
      checkpoints,
      ordinal: input.ordinal,
    });
    // As the host, with the thread's key, the way Claude's hook checks a repo out.
    yield* Effect.forEach(reopen, (path) =>
      worldfsRequest(world.socket, { method: "checkout", thread, path }, CHECKOUT_TIMEOUT_MS).pipe(
        Effect.mapError(
          (error) =>
            `${NodePath.relative(world.settings.path, path)} could not be checked out again to rewind it: ${error.message}`,
        ),
      ),
    );
  });

  const rewound = Effect.fn("ThreadWorlds.rewound")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly cwd: string;
      readonly ordinal: number;
    }) {
      yield* Effect.forEach(
        yield* checkouts(input.cwd),
        (checkout) =>
          abandonUndoneTurns({
            checkout: checkout.path,
            threadId: input.threadId,
            ordinal: input.ordinal,
          }).pipe(
            Effect.provide(context),
            Effect.catchCause((cause) =>
              Effect.logWarning("A rewound world checkout keeps the undone turns' jj changes", {
                checkout: checkout.path,
                cause,
              }),
            ),
          ),
        { discard: true },
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Rewound world checkouts keep the undone turns' jj changes", { cause }),
    ),
  );

  /** Each repo of a world's catalog, with its mirror. */
  const worldMirrors = Effect.fn("ThreadWorlds.worldMirrors")(function* (world: string) {
    const catalog = Option.getOrUndefined(
      decodeWorldCatalog(
        yield* fileSystem
          .readFileString(NodePath.join(yield* worldsCacheRoot, world, "catalog.json"))
          .pipe(Effect.orElseSucceed(() => "")),
      ),
    );
    return new Map(catalog?.repos.map((repo) => [repo.name, repo.mirror]));
  });

  const checkpointCwd = Effect.fn("ThreadWorlds.checkpointCwd")(
    function* (scope: {
      readonly cwd: string;
      readonly repositoryPath?: string | null | undefined;
    }) {
      // The mirror even while the checkout is open: an idle close between two reads of one
      // diff would otherwise lose the second.
      if (scope.repositoryPath == null) return scope.cwd;
      const taskWorld = taskWorldAt(scope.cwd);
      if (taskWorld !== undefined) {
        const candidate = NodePath.resolve(scope.repositoryPath);
        const rel = NodePath.relative(taskWorld.root, candidate);
        if (
          rel !== "" &&
          !rel.startsWith("..") &&
          !NodePath.isAbsolute(rel) &&
          NodeFS.existsSync(candidate)
        ) {
          return candidate;
        }
        return scope.cwd;
      }
      const world = yield* threadWorld(scope.cwd);
      if (world?.thread === undefined) return scope.cwd;
      const repo = (yield* daemonRepos(world.socket, world.thread)).repos?.find(
        (entry) => entry.dir === scope.repositoryPath,
      );
      const mirror =
        repo === undefined ? undefined : (yield* worldMirrors(world.id)).get(repo.repo);
      if (repo === undefined || mirror === undefined) return scope.cwd;
      return yield* mirrorAnchor({
        baseDir: config.baseDir,
        world: world.id,
        repo: repo.repo,
        mirror,
      }).pipe(Effect.provide(context));
    },
    (effect, scope) => effect.pipe(Effect.orElseSucceed(() => scope.cwd)),
  );

  // A world checkout is a jj working copy on a detached HEAD: its branches are the bookmarks on
  // the nearest change of the thread's own that has any, not counting the trunk below them.
  const checkoutBranch = Effect.fn("ThreadWorlds.checkoutBranch")(function* (checkout: string) {
    const output = yield* NodeFS.existsSync(NodePath.join(checkout, ".jj"))
      ? runWorkspaceCommandOrFail({
          operation: "ThreadWorlds.checkoutBranch",
          command: "jj",
          args: [
            "-R",
            checkout,
            "log",
            "--ignore-working-copy",
            "--no-graph",
            "-r",
            "latest((trunk()..@) & bookmarks())",
            "-T",
            'local_bookmarks.map(|b| b.name()).join("\\n")',
          ],
        })
      : runWorkspaceCommandOrFail({
          operation: "ThreadWorlds.checkoutBranch",
          command: "git",
          args: ["-C", checkout, "symbolic-ref", "--quiet", "--short", "HEAD"],
        });
    return output
      .split("\n")
      .map((branch) => branch.trim())
      .filter((branch) => branch !== "");
  });

  const checkoutBranches = Effect.fn("ThreadWorlds.checkoutBranches")(
    function* (cwd: string) {
      const found = yield* Effect.forEach(
        yield* checkouts(cwd),
        (checkout) =>
          checkoutBranch(checkout.path).pipe(
            Effect.provide(context),
            Effect.map((branches) => branches.map((branch) => ({ cwd: checkout.path, branch }))),
            Effect.orElseSucceed(() => []),
          ),
        { concurrency: 4 },
      );
      return found.flat();
    },
    Effect.orElseSucceed(() => []),
  );

  const repositoryFolder = Effect.fn("ThreadWorlds.repositoryFolder")(
    function* (input: { readonly world: WorldId; readonly repository: string }) {
      const wanted = input.repository.toLowerCase();
      const [repo, mirror] =
        [...(yield* worldMirrors(input.world))].find(([name]) => name.toLowerCase() === wanted) ??
        [];
      if (repo === undefined || mirror === undefined) return undefined;
      return yield* mirrorAnchor({
        baseDir: config.baseDir,
        world: input.world,
        repo,
        mirror,
      }).pipe(Effect.provide(context));
    },
    Effect.orElseSucceed(() => undefined),
  );

  /** Each mirror of a repo the thread world touched, with the ref prefixes its threads wrote. */
  const checkpointRefsOf = Effect.fn("ThreadWorlds.checkpointRefsOf")(function* (root: string) {
    const world = yield* threadWorld(root);
    if (world?.thread === undefined) return [];
    const status = yield* daemonRepos(world.socket, world.thread);
    const named = [
      ...(yield* threads.getThreadWorktreePaths({ includeArchived: true })),
      ...(yield* threads.getThreadWorktreePaths({ deleted: true })),
    ];
    const threadIds = [
      ...new Set(
        named.flatMap(({ threadId, worktreePath }) =>
          threadWorldRoot(config.baseDir, worktreePath) === root ? [threadId] : [],
        ),
      ),
    ];
    if (threadIds.length === 0) return [];
    const mirrors = yield* worldMirrors(world.id);
    return yield* Effect.forEach(
      (status.repos ?? []).flatMap((repo) => {
        const mirror = mirrors.get(repo.repo);
        return mirror === undefined || repo.dir === status.path ? [] : [{ mirror, repo }];
      }),
      ({ mirror, repo }) =>
        checkpointRefPrefixes({ threadIds, worldPath: repo.dir }).pipe(
          Effect.map((prefixes) => ({ mirror, prefixes })),
        ),
    );
  });

  const deleteCheckpointRefs = Effect.fn("ThreadWorlds.deleteCheckpointRefs")(function* (
    mirrors: ReadonlyArray<{ readonly mirror: string; readonly prefixes: ReadonlyArray<string> }>,
  ) {
    const runner = yield* ProcessRunner.ProcessRunner;
    yield* Effect.forEach(
      mirrors,
      ({ mirror, prefixes }) =>
        Effect.gen(function* () {
          const listed = yield* runner.run({
            command: "git",
            args: ["--git-dir", mirror, "for-each-ref", "--format=%(refname)", ...prefixes],
            cwd: "/",
            timeout: Duration.seconds(30),
            maxOutputBytes: 16 * 1024 * 1024,
            outputMode: "error",
          });
          const refs = listed.stdout.split("\n").filter((ref) => ref !== "");
          if (refs.length === 0) return;
          yield* runner.run({
            command: "git",
            args: ["--git-dir", mirror, "update-ref", "--stdin"],
            cwd: "/",
            stdin: refs.map((ref) => `delete ${ref}\n`).join(""),
            timeout: Duration.seconds(30),
          });
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("A torn-down thread world's checkpoints stay in a mirror", {
              mirror,
              cause,
            }),
          ),
        ),
      { discard: true },
    );
  });

  // The daemon forgets the thread at teardown, so what it touched is read first. A refused
  // teardown keeps the refs: the thread world is still there and may rewind.
  const tearDown = Effect.fn("ThreadWorlds.tearDown")(function* <E>(
    root: string,
    retire: Effect.Effect<void, E>,
  ) {
    const refs = yield* checkpointRefsOf(root).pipe(
      Effect.provide(context),
      Effect.catchCause((cause) =>
        Effect.logWarning("A thread world's checkpoints will stay in its mirrors", {
          root,
          cause,
        }).pipe(Effect.as([])),
      ),
    );
    yield* retire;
    yield* deleteCheckpointRefs(refs).pipe(Effect.provide(context));
  });

  const ensure = Effect.fn("ThreadWorlds.ensure")(function* (input: {
    readonly threadId: OrchestrationV2ThreadShell["id"];
    readonly cwd: string | null;
  }) {
    if (input.cwd === null) return;
    if (isWorldProjectRoot(config.baseDir, input.cwd)) {
      return yield* Effect.fail(
        "This thread has no world of its own, so it would run on the host. Start a new thread in this world.",
      );
    }
    if (!isInWorlds(config.baseDir, input.cwd)) {
      const currentSettings = yield* settings;
      const worldsRoots = new Set<string>([configuredWorldsDir(undefined)]);
      for (const worldSettings of Object.values(currentSettings?.worlds ?? {})) {
        worldsRoots.add(configuredWorldsDir(worldSettings));
      }
      const worldsRootList = [...worldsRoots];
      const shelvedMatch = shelvedTaskWorldMatch(input.cwd, worldsRootList);
      if (shelvedMatch !== undefined) {
        const shelved = taskWorldShelfDirFor(
          config.baseDir,
          shelvedMatch.slug,
          shelvedMatch.worldRoot,
        );
        const capsuleMetaPath = NodePath.join(shelved, "capsule.json");
        // A crash while this world was shelved may have left it aside.
        const settleAside = settleShelving(config.baseDir, shelvedMatch.worldRoot).pipe(
          Effect.mapError((error) => `The Task World could not be put back: ${error.message}`),
        );
        if (
          !NodeFS.existsSync(capsuleMetaPath) &&
          NodeFS.existsSync(shelvingAsideDir(shelvedMatch.worldRoot))
        ) {
          yield* NodePath.resolve(input.cwd) === shelvedMatch.worldRoot
            ? settleAside
            : withWorkspaceLease(shelvedMatch.worldRoot, settleAside);
        }
        if (NodeFS.existsSync(capsuleMetaPath)) {
          // Only unshelve when the shelf belongs to this exact worldRoot or the thread is shelved.
          const shell = yield* threads
            .getThreadShell(input.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          const shelfSourceDir = readShelvedTaskWorldSourceDir(capsuleMetaPath);
          const shelfMatchesRoot =
            shell?.move?.state === "shelved" ||
            (shelfSourceDir !== undefined &&
              canonicalTaskWorldPath(shelfSourceDir) === shelvedMatch.worldRoot);
          if (shelfMatchesRoot) {
            const unshelveTaskWorld = Effect.gen(function* () {
              yield* settleAside;
              if (!NodeFS.existsSync(capsuleMetaPath)) {
                if (findTaskWorld(shelvedMatch.worldRoot) !== undefined) {
                  yield* Effect.try({
                    try: () => ensureTaskWorldEnvDirs(shelvedMatch.worldRoot),
                    catch: (cause) =>
                      `Could not prepare the Task World's .env directories: ${cause instanceof Error ? cause.message : String(cause)}`,
                  });
                }
                return;
              }
              if (!isConfinedTaskWorldRoot(shelvedMatch.worldRoot, worldsRootList)) {
                return yield* Effect.fail(
                  `Refusing to unshelve Task World outside configured worlds roots: ${shelvedMatch.worldRoot}`,
                );
              }
              let backupDir: string | undefined;
              if (NodeFS.existsSync(shelvedMatch.worldRoot)) {
                const candidateBackup = `${shelvedMatch.worldRoot}.unshelve-old-${NodeCrypto.randomUUID().slice(0, 8)}`;
                yield* Effect.try({
                  try: () => NodeFS.renameSync(shelvedMatch.worldRoot, candidateBackup),
                  catch: (cause) =>
                    `The existing Task World could not be backed up before unshelving: ${cause instanceof Error ? cause.message : String(cause)}`,
                });
                backupDir = candidateBackup;
              }
              yield* Effect.logInfo("Unshelving a Task World", {
                slug: shelvedMatch.slug,
                root: shelvedMatch.worldRoot,
              });
              const unpacked = yield* unpackTaskWorld({
                fromDir: shelved,
                toDir: shelvedMatch.worldRoot,
              }).pipe(Effect.provide(context), Effect.result);
              if (unpacked._tag === "Failure") {
                if (isConfinedTaskWorldRoot(shelvedMatch.worldRoot, worldsRootList)) {
                  yield* removeWorkspaceDirectory(shelvedMatch.worldRoot).pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning(
                        "Could not remove partial Task World after failed unshelve",
                        {
                          root: shelvedMatch.worldRoot,
                          cause,
                        },
                      ),
                    ),
                  );
                }
                let backupNote = "";
                if (backupDir !== undefined && NodeFS.existsSync(backupDir)) {
                  const restored = yield* Effect.try({
                    try: () => NodeFS.renameSync(backupDir!, shelvedMatch.worldRoot),
                    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
                  }).pipe(Effect.result);
                  if (restored._tag === "Failure") {
                    yield* Effect.logWarning(
                      "Could not restore pre-unshelve backup directory after failed unpack",
                      {
                        root: shelvedMatch.worldRoot,
                        backupDir,
                        cause: restored.failure,
                      },
                    );
                    backupNote = ` (previous directory preserved at ${backupDir})`;
                  }
                }
                return yield* Effect.fail(
                  `The shelved Task World could not be unpacked: ${unpacked.failure.message}${backupNote}`,
                );
              }
              if (backupDir !== undefined) {
                // Shelving takes the folder away before the shelf counts, so this came later.
                yield* Effect.logWarning(
                  "A folder stood where a shelved Task World belongs; it is kept beside it",
                  { root: shelvedMatch.worldRoot, backupDir },
                );
              }
              yield* Effect.sync(() => NodeFS.rmSync(shelved, { recursive: true, force: true }));
              yield* Effect.try({
                try: () => ensureTaskWorldEnvDirs(shelvedMatch.worldRoot),
                catch: (cause) =>
                  `Could not prepare the Task World's .env directories: ${cause instanceof Error ? cause.message : String(cause)}`,
              });
            });
            let unshelveLock = unshelveLocks.get(shelvedMatch.worldRoot);
            if (unshelveLock === undefined) {
              unshelveLock = yield* Semaphore.make(1);
              unshelveLocks.set(shelvedMatch.worldRoot, unshelveLock);
            }
            const serializedUnshelve = unshelveLock.withPermits(1)(unshelveTaskWorld);
            if (NodePath.resolve(input.cwd) === shelvedMatch.worldRoot) {
              yield* serializedUnshelve;
            } else {
              yield* withWorkspaceLease(shelvedMatch.worldRoot, serializedUnshelve);
            }
            return;
          }
        }
      }
    }
    const taskWorld = taskWorldAt(input.cwd);
    if (taskWorld !== undefined) {
      yield* Effect.try({
        try: () => ensureTaskWorldEnvDirs(taskWorld.root),
        catch: (cause) =>
          `Could not prepare the Task World's .env directories: ${cause instanceof Error ? cause.message : String(cause)}`,
      });
      return;
    }
    const world = yield* threadWorld(input.cwd);
    if (world === undefined) return;
    // A shelved world comes back from its capsule, with its work and home (patches/capsules.md).
    const shelved = shelvedDirFor(config.baseDir, worldThreadKey(input.threadId));
    const onShelf = NodeFS.existsSync(NodePath.join(shelved, "world", "registration.json"));
    if (world.thread !== undefined && !onShelf) return;
    const shell = yield* threads
      .getThreadShell(input.threadId)
      .pipe(Effect.mapError((error) => error.message));
    if (shell === null) return yield* Effect.fail("The thread no longer exists.");
    if (onShelf) {
      if (world.thread !== undefined) {
        // Shelving packed this world but couldn't remove it; nothing ran in it since.
        yield* retireMovedThreadWorld(world.root).pipe(
          Effect.provide(context),
          Effect.mapError(
            (error) => `The thread's world could not make room for its shelf: ${error.message}`,
          ),
        );
      }
      yield* Effect.logInfo("Unshelving a thread world", { root: world.root });
      yield* importThreadCapsule(world.root, shelved, shell.projectId).pipe(
        Effect.provide(context),
        Effect.mapError(
          (error) => `The thread's shelved world could not be unpacked: ${error.message}`,
        ),
      );
      yield* Effect.sync(() => NodeFS.rmSync(shelved, { recursive: true, force: true }));
      return;
    }
    yield* Effect.logInfo("Recreating a thread world", { root: world.root });
    yield* registerThreadWorld({
      root: world.root,
      world: world.id,
      settings: world.settings,
      threadId: input.threadId,
      projectId: shell.projectId,
    }).pipe(
      Effect.provide(context),
      Effect.mapError((error) => error.message),
    );
  });

  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

  const claudePreToolUse = (cwd: string | null): Effect.Effect<HookCallback | undefined> => {
    if (cwd === null || taskWorldAt(cwd) !== undefined) return Effect.undefined;
    return threadWorld(cwd).pipe(
      Effect.map((world) => {
        if (world?.thread === undefined) return undefined;
        const thread = world.thread;
        const checkout = (path: string) =>
          worldfsRequest(
            world.socket,
            { method: "checkout", thread, path },
            CHECKOUT_TIMEOUT_MS,
          ).pipe(
            Effect.as<CheckoutOutcome>({ ok: true }),
            Effect.catch((error) =>
              Effect.succeed<CheckoutOutcome>({
                ok: false,
                code: error.code,
                message: error.message,
              }),
            ),
          );
        const hook: HookCallback = (input, _toolUseId, options) => {
          if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash") {
            return Promise.resolve({});
          }
          const command = (input.tool_input as { readonly command?: unknown } | null)?.command;
          if (typeof command !== "string") return Promise.resolve({});
          const directories = worldDirectories(
            commandDirectories(command, input.cwd, NodeOS.homedir()),
            world.settings.path,
          );
          return runPromise(
            Effect.forEach(directories, checkout).pipe(
              Effect.map((outcomes) => hookDecision(outcomes) ?? {}),
            ),
            { signal: options.signal },
          );
        };
        return hook;
      }),
      Effect.orElseSucceed(() => undefined),
    );
  };

  const inWorld = (cwd: string) =>
    Effect.succeed(isInWorlds(config.baseDir, cwd) || isTaskWorld(cwd));

  const instructions = Effect.fn("ThreadWorlds.instructions")(function* (cwd: string | null) {
    const taskWorld = taskWorldAt(cwd);
    if (taskWorld === undefined) return undefined;
    const current = yield* settings;
    const catalogPath = configuredCatalogPath(current?.worlds[taskWorld.manifest.area], platform);
    return taskWorldInstructions({ found: taskWorld, catalogPath, cwd });
  });

  const taskWorldArea = (cwd: string | null): Effect.Effect<WorldId | undefined> =>
    Effect.sync(() => {
      if (cwd === null || isInWorlds(config.baseDir, cwd)) return undefined;
      try {
        const real = NodeFS.realpathSync(cwd);
        if (isInWorlds(config.baseDir, real) || !NodeFS.statSync(real).isDirectory()) {
          return undefined;
        }
        return findTaskWorld(real)?.manifest.area;
      } catch {
        return undefined;
      }
    });

  const taskWorldEnvironment = (
    cwd: string | null,
  ): Effect.Effect<Readonly<Record<string, string>>> =>
    Effect.sync(() => {
      const taskWorld = taskWorldAt(cwd);
      if (taskWorld === undefined) return {};
      try {
        return taskWorldEnv(taskWorld);
      } catch {
        return {};
      }
    });

  const prepareWorkerWorkspace = Effect.fn("ThreadWorlds.prepareWorkerWorkspace")(
    function* (input: {
      readonly cwd: string | null;
      readonly worker: string;
      readonly rev?: string | undefined;
    }) {
      const taskWorld = taskWorldAt(input.cwd);
      if (taskWorld === undefined) return undefined;
      const parentWorker = taskWorldWorkerAt(taskWorld, input.cwd);
      const prepared = yield* prepareTaskWorldWorker({
        worldDir: taskWorld.root,
        worker: input.worker,
        ...(input.rev === undefined ? {} : { rev: input.rev }),
        ...(parentWorker === undefined ? {} : { parentWorker: parentWorker.worker }),
      }).pipe(
        Effect.provide(context),
        Effect.mapError((error) => error.message),
      );
      return prepared.path;
    },
  );

  const discardWorkerWorkspace = Effect.fn("ThreadWorlds.discardWorkerWorkspace")(function* (
    workerPath: string,
  ) {
    const taskWorld = taskWorldAt(workerPath);
    if (taskWorld === undefined) return;
    const worker = taskWorldWorkerAt(taskWorld, workerPath);
    if (worker === undefined) return;
    yield* removeTaskWorldWorker({
      worldDir: taskWorld.root,
      worker: worker.worker,
    }).pipe(
      Effect.provide(context),
      Effect.mapError((error) => error.message),
    );
  });

  const pushNotesWith = Effect.fn("ThreadWorlds.pushNotesWith")(function* (
    root: string,
    push: (dir: string) => Effect.Effect<void, ManagedWorkspaceError, ProcessRunner.ProcessRunner>,
  ) {
    let lock = notesLocks.get(root);
    if (lock === undefined) {
      lock = yield* Semaphore.make(1);
      notesLocks.set(root, lock);
    }
    yield* lock.withPermits(1)(
      push(root).pipe(
        Effect.provide(context),
        Effect.tap(() => Effect.sync(() => notesErrors.delete(root))),
        Effect.catch((error) =>
          Effect.sync(() => notesErrors.set(root, error.message)).pipe(
            Effect.andThen(
              Effect.logWarning("Could not push a thread world's notes", {
                root,
                reason: error.message,
              }),
            ),
          ),
        ),
      ),
    );
  });

  const pushNotes = (root: string) => pushNotesWith(root, pushThreadWorldNotes);

  const turnEnded = Effect.fn("ThreadWorlds.turnEnded")(
    function* (input: {
      readonly threadId: OrchestrationV2ThreadShell["id"];
      readonly cwd: string;
      readonly ordinal: number;
      readonly requestedAt: DateTime.Utc;
    }) {
      const taskWorld = taskWorldAt(input.cwd);
      if (taskWorld !== undefined) {
        if (NodeFS.existsSync(NodePath.join(taskWorld.root, "agent-notes", ".git"))) {
          yield* pushNotesWith(taskWorld.root, pushTaskWorldNotes).pipe(Effect.forkDetach);
        }
        yield* writeCheckoutBaselines({
          threadId: input.threadId,
          checkouts: taskWorldCheckouts(taskWorld, input.cwd),
          ordinal: input.ordinal,
          requestedAt: input.requestedAt,
        }).pipe(Effect.provide(context));
        return;
      }
      const world = yield* threadWorld(input.cwd);
      if (world?.thread === undefined) return;
      // Pushing waits on the network, so the turn's checkpoint doesn't wait for it.
      if (
        world.settings.repo !== undefined &&
        NodeFS.existsSync(NodePath.join(world.root, ".git"))
      ) {
        yield* pushNotes(world.root).pipe(Effect.forkDetach);
      }
      yield* writeCheckoutBaselines({
        threadId: input.threadId,
        checkouts: yield* checkouts(input.cwd),
        ordinal: input.ordinal,
        requestedAt: input.requestedAt,
      }).pipe(Effect.provide(context));
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("A thread world's turn end left its checkouts as they were", { cause }),
    ),
  );

  const followRelease = Effect.fn("ThreadWorlds.followRelease")(
    function* (
      record: (threadId: ThreadId, residue: ReadonlyArray<CapsuleResidue>) => Effect.Effect<void>,
    ) {
      if (!available) return;
      yield* stopWorldsForRelease({
        usersByRoot: worldUsers(
          config.baseDir,
          yield* threads.getThreadWorktreePaths({ includeArchived: true }),
        ),
        keyOf: (root) =>
          registeredThreadKey(root).pipe(
            Effect.provide(context),
            Effect.orElseSucceed(() => undefined),
          ),
        stop: (root) => stopThreadWorld(root).pipe(Effect.provide(context)),
        record,
      });
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not stop thread worlds for worldfs's release", { cause }),
    ),
  );

  return {
    available,
    status,
    checkouts,
    checkpointCwd,
    checkoutBranches,
    repositoryFolder,
    ensure,
    inWorld,
    claudePreToolUse,
    instructions,
    taskWorldArea,
    environment: taskWorldEnvironment,
    prepareWorkerWorkspace,
    listTaskWorlds,
    discardWorkerWorkspace,
    readStatus,
    keepHomeFile,
    threadWorld,
    turnEnded,
    prepareRewind,
    rewound,
    tearDown,
    followRelease,
  };
});

/** Provides `WorldThreadHooks` to provider adapters, VCS status and the MCP tools. */
export const layer = Layer.effect(
  WorldThreadHooks,
  make.pipe(
    Effect.map((worlds) => ({
      ensure: worlds.ensure,
      inWorld: worlds.inWorld,
      status: worlds.status,
      checkouts: worlds.checkouts,
      checkpointCwd: worlds.checkpointCwd,
      checkoutBranches: worlds.checkoutBranches,
      repositoryFolder: worlds.repositoryFolder,
      claudePreToolUse: worlds.claudePreToolUse,
      instructions: worlds.instructions,
      taskWorldArea: worlds.taskWorldArea,
      environment: worlds.environment,
      prepareWorkerWorkspace: worlds.prepareWorkerWorkspace,
      listTaskWorlds: worlds.listTaskWorlds,
      discardWorkerWorkspace: worlds.discardWorkerWorkspace,
      turnEnded: worlds.turnEnded,
      prepareRewind: worlds.prepareRewind,
      rewound: worlds.rewound,
      tearDown: worlds.tearDown,
      keepHomeFile: ({ cwd, path }: { readonly cwd: string; readonly path: string }) =>
        worlds.keepHomeFile(cwd, path).pipe(Effect.mapError((error) => error.message)),
      followRelease: worlds.followRelease,
    })),
  ),
).pipe(Layer.provide(Layer.merge(ProcessRunner.layer, IdAllocator.layer)));

const WORLD_SWEEP_INTERVAL = "10 minutes";

/**
 * Keeps a project for every configured world, and tears down thread worlds whose threads are
 * settled, archived or deleted once nothing in them would be lost.
 */
export const layerBackground = Layer.effectDiscard(
  Effect.gen(function* () {
    const worlds = yield* make;
    const config = yield* ServerConfig.ServerConfig;
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const projects = yield* ProjectService.ProjectService;
    const threads = yield* ProjectionStore.ProjectionStoreV2;
    const context = yield* Effect.context<ProcessRunner.ProcessRunner>();
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const agentExecState = (yield* HostProcess.Environment).AGENT_EXEC_STATE;

    const reconcileProjects = Effect.gen(function* () {
      const current = yield* settingsService.getSettings;
      if (!worlds.available && !hasTaskModeWorld(current.worlds)) return;
      for (const [id, world] of Object.entries(current.worlds)) {
        if (!worlds.available && world.mode !== "task") continue;
        yield* reconcileWorld(id, world).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not reconcile a world's project", { world: id, cause }),
          ),
        );
      }
    });

    const reconcileWorld = Effect.fn("ThreadWorlds.reconcileWorld")(function* (
      id: WorldId,
      world: WorldSettings,
    ) {
      const root = worldProjectRoot(config.baseDir, id);
      NodeFS.mkdirSync(root, { recursive: true });
      const existing = yield* projects.getByWorkspaceRoot(root);
      if (Option.isNone(existing)) {
        yield* projects.create({
          commandId: CommandId.make(`world:${NodeCrypto.randomUUID()}`),
          projectId: ProjectId.make(NodeCrypto.randomUUID()),
          title: world.title,
          workspaceRoot: root,
          createWorkspaceRootIfMissing: true,
          world: id,
        });
        yield* Effect.logInfo("Created the project for a world", { world: id });
      } else if (existing.value.title !== world.title) {
        yield* projects.update({
          commandId: CommandId.make(`world:${NodeCrypto.randomUUID()}`),
          projectId: existing.value.id,
          title: world.title,
        });
      }
    });

    /** The world repo's tracked files, when the thread world's root is one. */
    const worldRepoFiles = Effect.fn("ThreadWorlds.worldRepoFiles")(function* (root: string) {
      if (!NodeFS.existsSync(NodePath.join(root, ".git"))) return {};
      const unlisted = (cause?: unknown) =>
        new ManagedWorkspaceError({
          operation: "ThreadWorlds.worldRepoFiles",
          detail: "Could not list the world repo's files.",
          ...(cause === undefined ? {} : { cause }),
        });
      const result = yield* runWorkspaceCommand({
        operation: "ThreadWorlds.worldRepoFiles",
        command: "git",
        args: ["-C", root, "ls-files", "-z"],
        timeout: "30 seconds",
      }).pipe(Effect.provide(context), Effect.mapError(unlisted));
      if (result.code !== 0 || result.stdoutTruncated) {
        return yield* unlisted({
          code: result.code,
          stdoutTruncated: result.stdoutTruncated,
          stderr: result.stderr,
        });
      }
      // Untrimmed: a file name may start or end with a space.
      return { tracked: new Set(result.stdout.split("\0").filter(Boolean)) };
    });

    // By path, not settings: a world removed from settings still has threads that may resume.
    const threadsByRoot = Effect.gen(function* () {
      const snapshot = yield* threads.getShellSnapshot();
      const usersByRoot = new Map<string, Array<OrchestrationV2ThreadShell>>();
      for (const shell of [...snapshot.threads, ...snapshot.archivedThreads]) {
        const root =
          shell.worktreePath === null
            ? undefined
            : threadWorldRoot(config.baseDir, shell.worktreePath);
        if (root === undefined) continue;
        const users = usersByRoot.get(root);
        if (users === undefined) usersByRoot.set(root, [shell]);
        else users.push(shell);
      }
      return usersByRoot;
    });

    /** Removes the private state of every torn-down root whose threads won't resume soon. */
    const forgetStale = Effect.fn("ThreadWorlds.forgetStale")(function* (
      tornDown: ReadonlyArray<string>,
    ) {
      const deleted = (yield* threads.getThreadWorktreePaths({ deleted: true })).flatMap(
        ({ worktreePath }) => threadWorldRoot(config.baseDir, worktreePath) ?? [],
      );
      const usersByRoot = yield* threadsByRoot;
      const candidates = [...deleted, ...tornDown, ...usersByRoot.keys()];
      const withState = rootsWithPrivateState(candidates, agentExecState);
      const due = rootsToForget({
        nowMs: DateTime.toEpochMillis(yield* DateTime.now),
        candidates,
        users: new Map(
          [...usersByRoot].map(([root, users]) => [root, users.map(workspaceUse)] as const),
        ),
        hasState: (root) => withState.has(root),
        onDisk: (root) => NodeFS.existsSync(root),
      });
      for (const root of due) {
        // Turn startup in any workspace under the root waits for this, so no thread resumes
        // between the second look and forget-state.
        const outcome = yield* withWorkspaceRemovalReservation(
          fileSystem,
          path,
          root,
          Effect.gen(function* () {
            // Every thread again: a side chat started meanwhile names the root without a turn.
            const uses = ((yield* threadsByRoot).get(root) ?? []).map(workspaceUse);
            if (
              NodeFS.existsSync(root) ||
              !stateExpired(DateTime.toEpochMillis(yield* DateTime.now), uses)
            ) {
              return undefined;
            }
            const { outcomes, errors } = yield* forgetThreadWorldState([root]).pipe(
              Effect.provide(context),
            );
            if (errors !== "") {
              yield* Effect.logWarning("A torn-down thread world keeps its private state", {
                root,
                reason: errors,
              });
            }
            return outcomes[root];
          }),
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning("A torn-down thread world keeps its private state", {
              root,
              reason: error.message,
            }).pipe(Effect.as(undefined)),
          ),
        );
        if (outcome === "removed") {
          yield* Effect.logInfo("Removed the private state of a torn-down thread world", { root });
        }
      }
    });

    const sweepTaskWorlds = Effect.gen(function* () {
      const current = yield* settingsService.getSettings;
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const readActiveUsers = Effect.gen(function* () {
        const snapshot = yield* threads.getShellSnapshot();
        const projectRoots = new Map<ProjectId, string | null>();
        const byRoot = new Map<string, Array<OrchestrationV2ThreadShell>>();
        for (const shell of [...snapshot.threads, ...snapshot.archivedThreads]) {
          let cwd = shell.worktreePath;
          if (cwd === null) {
            if (!projectRoots.has(shell.projectId)) {
              const project = yield* projects.getById(shell.projectId);
              projectRoots.set(
                shell.projectId,
                Option.isSome(project) ? project.value.workspaceRoot : null,
              );
            }
            cwd = projectRoots.get(shell.projectId) ?? null;
          }
          if (cwd === null || isInWorlds(config.baseDir, cwd)) {
            continue;
          }
          const found = findTaskWorld(cwd);
          if (found === undefined) continue;
          const list = byRoot.get(found.root);
          if (list === undefined) byRoot.set(found.root, [shell]);
          else list.push(shell);
        }
        return byRoot;
      });
      const usersByRoot = yield* readActiveUsers;
      const deletedRoots = (yield* threads.getThreadWorktreePaths({ deleted: true })).flatMap(
        ({ worktreePath }) => {
          if (worktreePath === null || isInWorlds(config.baseDir, worktreePath)) return [];
          const found = findTaskWorld(worktreePath);
          return found === undefined ? [] : [found.root];
        },
      );
      const candidateRoots = new Set(deletedRoots);
      for (const root of candidateRoots) {
        // Keep Task Worlds referenced by any live or archived thread so resumes never lose cwd,
        // and never touch human CLI-created worlds (which carry no .env/t3-managed.json marker).
        if ((usersByRoot.get(root)?.length ?? 0) > 0) continue;
        const found = findTaskWorld(root);
        if (found === undefined || found.root !== root || !isT3ManagedTaskWorld(root)) continue;
        const areaWorldsDir = NodePath.resolve(
          configuredWorldsDir(current.worlds[found.manifest.area]),
        );
        if (NodePath.dirname(root) !== areaWorldsDir) continue;
        const stat = yield* Effect.try({
          try: () => NodeFS.statSync(root, { throwIfNoEntry: false }),
          catch: () => undefined,
        }).pipe(Effect.orElseSucceed(() => undefined));
        if (stat === undefined) continue;
        const createdMs = stat.ctimeMs;
        if (busyReason({ nowMs, createdMs, threads: [] }) !== undefined) {
          continue;
        }
        const decision = teardownDecision({
          nowMs,
          createdMs,
          threads: [],
          status: yield* worlds.status(root),
          looseFiles: taskWorldLooseFiles(
            root,
            found.manifest.repos.map((r) => r.dir),
          ),
        });
        if (!decision.teardown) {
          yield* Effect.logDebug("Keeping a Task World", { root, reason: decision.reason });
          continue;
        }
        yield* withWorkspaceLease(
          root,
          Effect.gen(function* () {
            const freshUsers = (yield* readActiveUsers).get(root) ?? [];
            if (freshUsers.length > 0 || !isT3ManagedTaskWorld(root)) return;
            const freshFound = findTaskWorld(root);
            if (freshFound === undefined || freshFound.root !== root) return;
            const freshLoose = taskWorldLooseFiles(
              root,
              freshFound.manifest.repos.map((r) => r.dir),
            );
            if (freshLoose.length > 0) return;
            yield* removeTaskWorld(root, false).pipe(Effect.provide(context));
            yield* Effect.logInfo("Tore down a Task World", { root });
          }),
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning("A Task World stays", { root, reason: error.message }),
          ),
        );
      }
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("Task World sweep failed", { cause })));

    const sweep = Effect.gen(function* () {
      yield* sweepTaskWorlds;
      if (!worlds.available) return;
      const current = yield* settingsService.getSettings;
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const usersByRoot = yield* threadsByRoot;
      const tornDown: Array<string> = [];
      for (const id of Object.keys(current.worlds)) {
        const parent = worldProjectRoot(config.baseDir, id);
        const names = NodeFS.existsSync(parent)
          ? NodeFS.readdirSync(parent, { withFileTypes: true }).filter((entry) =>
              entry.isDirectory(),
            )
          : [];
        for (const entry of names) {
          const root = NodePath.join(parent, entry.name);
          const world = yield* worlds.threadWorld(root);
          if (world === undefined) continue;
          const users = usersByRoot.get(root) ?? [];
          const createdMs = NodeFS.statSync(root).ctimeMs;
          if (busyReason({ nowMs, createdMs, threads: users.map(workspaceUse) }) !== undefined) {
            continue;
          }
          // A world whose files can't be listed stays; the sweep goes on with the next one.
          const tracked = yield* worldRepoFiles(root).pipe(
            Effect.catch((error) =>
              Effect.logWarning("A thread world stays", {
                root,
                reason: error.message,
                cause: error.cause,
              }).pipe(Effect.as(null)),
            ),
          );
          if (tracked === null) continue;
          const decision = teardownDecision({
            nowMs,
            createdMs,
            threads: users.map(workspaceUse),
            status:
              world.thread === undefined
                ? emptyWorldThreadStatus(world.id, world.settings.path)
                : yield* worlds.readStatus(world),
            looseFiles: looseFiles(root, {
              includeRepos: world.thread === undefined,
              ...tracked,
            }),
          });
          if (!decision.teardown) {
            yield* Effect.logDebug("Keeping a thread world", { root, reason: decision.reason });
            continue;
          }
          // Turn startup holds the same lease, so no thread resumes between this check and retire.
          yield* withWorkspaceLease(
            root,
            Effect.gen(function* () {
              const fresh = yield* Effect.forEach(users, (user) => threads.getThreadShell(user.id));
              const busyNow = busyReason({
                nowMs: DateTime.toEpochMillis(yield* DateTime.now),
                createdMs,
                threads: fresh.flatMap((shell) => (shell === null ? [] : [workspaceUse(shell)])),
              });
              if (busyNow !== undefined) return;
              // An unregistered world goes only while empty, so a file written meanwhile keeps it.
              yield* world.thread === undefined
                ? removeEmptyTree(root)
                : worlds.tearDown(
                    root,
                    deleteIsolatedWorkspace(root).pipe(Effect.provide(context)),
                  );
              yield* Effect.logInfo("Tore down a thread world", { root });
              tornDown.push(root);
            }),
          ).pipe(
            Effect.catch((error) =>
              Effect.logWarning("A thread world stays", { root, reason: error.message }),
            ),
          );
        }
      }
      yield* forgetStale(tornDown).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Torn-down thread worlds keep their private state", {
            reason: error.message,
          }),
        ),
      );
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Thread world sweep failed", { cause })),
    );

    const changes = yield* settingsService.subscribeChanges;
    yield* forkParked(reconcileProjects);
    yield* forkParked(Stream.runForEach(changes, () => reconcileProjects).pipe(Effect.ignoreCause));
    yield* forkParked(
      sweep.pipe(Effect.delay("1 minute"), Effect.repeat(Schedule.spaced(WORLD_SWEEP_INTERVAL))),
    );
  }),
).pipe(Layer.provide(Layer.merge(ProcessRunner.layer, IdAllocator.layer)));

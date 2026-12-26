// oxlint-disable effecttsgo/node-builtin-import -- workspace kinds are recognised from on-disk markers.
/**
 * The fork's workspaces next to upstream's Git worktrees (patches/workspaces.md). jj repositories
 * get a jj workspace; Git projects and plain directories keep upstream's worktrees and task
 * folders. Isolated workspaces from earlier versions keep resuming and are retired on deletion.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { type GitCommandError, type VcsRemoveWorktreeInput } from "@t3tools/contracts/git";
import { type ManagedWorkspaceLaunchStrategy } from "@t3tools/contracts/workspace";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type TaskFolderError } from "@t3tools/contracts/workspaceFolders";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { taskWorldHeld } from "../capsules/shelvedDir.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  deleteIsolatedWorkspace,
  findIsolatedWorkspace,
  isRegistered,
} from "./IsolatedWorkspaces.ts";
import { findRepositoryMarker } from "../vcs/RepositoryMarker.ts";
import {
  configuredWorldsDir,
  createTaskWorld,
  findTaskWorld,
  isT3ManagedTaskWorld,
  markT3ManagedTaskWorld,
  removeTaskWorld,
  removeTaskWorldWorker,
  taskWorldLooseFiles,
  taskWorldWorkerAt,
} from "../world/TaskWorlds.ts";
import { removeEmptyTree } from "../world/looseFiles.ts";
import type { WorldThreadUse } from "../world/worldTeardown.ts";
import { registerThreadWorld } from "../world/ThreadWorldLauncher.ts";
import { WorldThreadHooks } from "../world/WorldThreadHooks.ts";
import {
  isInWorlds,
  isWorldProjectRoot,
  threadWorldOf,
  worldOfProjectRoot,
  worldThreadKey,
} from "../world/threadWorldPaths.ts";
import { createJjWorkspace, deleteJjWorkspace, listJjWorkspaces } from "./JjWorkspaces.ts";
import * as TaskFolders from "./TaskFolders.ts";
import { ManagedWorkspaceError, removeWorkspaceDirectory } from "./WorkspaceCommand.ts";
import {
  fallbackWorkspaceSeed,
  slug,
  withWorkspaceReservation,
  type WorkspaceNameError,
} from "./WorkspaceNaming.ts";

/** `git` is upstream's path: Git worktrees, task folders, or upstream's refusal. */
type WorkspaceBackend = "git" | "jj" | "world";

/** The launch strategy for a new managed workspace, inside `ThreadLaunchService`. */
export type ManagedWorkspaceStrategy = ManagedWorkspaceLaunchStrategy & {
  readonly branch?: undefined;
};

type LaunchWorkspaceStrategy =
  | { readonly type: "root"; readonly branch?: string | undefined }
  | {
      readonly type: "existing_worktree";
      readonly worktreePath: string;
      readonly branch?: string | undefined;
    }
  | {
      readonly type: "worktree";
      readonly baseRef: string;
      readonly branch?: string | undefined;
      readonly startFromOrigin?: boolean | undefined;
      readonly repositories?: ReadonlyArray<{ readonly path: string }> | undefined;
      readonly discoveredOptional?: boolean | undefined;
    }
  | ManagedWorkspaceStrategy;

/** A launch's backend, with the plan that upstream's worktrees (`git`) are provisioned from. */
export interface LaunchBackend {
  readonly backend: WorkspaceBackend;
  /** Null unless `git` gives the project a task folder. */
  readonly taskPlan: TaskFolders.TaskFolderPlan | null;
}

export interface CreateManagedWorkspaceInput {
  readonly projectId: ProjectId;
  readonly projectRoot: string;
  readonly threadId: ThreadId;
  /** Semantic seed for the directory name; a first message yields a generated title. */
  readonly title: string;
  readonly message?: {
    readonly text: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
  };
  readonly baseRef?: string | undefined;
  readonly startFromOrigin?: boolean | undefined;
}

export class ManagedWorkspaces extends Context.Service<
  ManagedWorkspaces,
  {
    readonly backendFor: (projectRoot: string) => Effect.Effect<WorkspaceBackend>;
    /**
     * The backend a new thread workspace gets, which launches and handoffs share: `backendFor`,
     * with the task-folder plan upstream's path (`git`) provisions a plain directory from.
     * Callers provision from the returned plan, so the folders cannot change in between.
     */
    readonly launchBackendFor: (input: {
      readonly projectId: ProjectId;
      readonly projectRoot: string;
      readonly repositories?: ReadonlyArray<{ readonly path: string }> | undefined;
      readonly uncapped?: boolean | undefined;
      readonly discoveredOptional?: boolean | undefined;
    }) => Effect.Effect<LaunchBackend, TaskFolderError>;
    /** Whether threads in the project at `projectRoot` each get their own thread world. */
    readonly isWorldProject: (projectRoot: string) => Effect.Effect<boolean>;
    /** Whether `path` lies inside an agent-exec registration (isolated workspace or separate project). */
    readonly isIsolated: (path: string) => Effect.Effect<boolean, ManagedWorkspaceError>;
    /**
     * New workspaces that `launchBackendFor` gives a managed backend become `workspace`
     * launches; a `workspace` launch it gives upstream's worktrees becomes a `worktree` launch
     * from the given or current branch. `taskPlan` is the task folder a `worktree` result gets.
     */
    readonly resolveLaunchStrategy: <S extends LaunchWorkspaceStrategy>(input: {
      readonly projectId: ProjectId;
      readonly projectRoot: string;
      readonly strategy: S;
      readonly uncapped?: boolean | undefined;
    }) => Effect.Effect<
      {
        readonly strategy:
          | S
          | Extract<LaunchWorkspaceStrategy, { readonly type: "worktree" }>
          | ManagedWorkspaceStrategy;
        readonly taskPlan: TaskFolders.TaskFolderPlan | null;
      },
      ManagedWorkspaceError | TaskFolderError
    >;
    readonly create: (
      input: CreateManagedWorkspaceInput,
    ) => Effect.Effect<
      { readonly worktreePath: string; readonly backend: WorkspaceBackend },
      ManagedWorkspaceError | WorkspaceNameError
    >;
    /** Removes a workspace this server just created for a cancelled launch. */
    readonly discard: (path: string) => Effect.Effect<void, ManagedWorkspaceError>;
    /**
     * Explicit deletion. Managed workspaces refuse while an active or running
     * thread uses them; other paths go to `otherwise`, upstream's removal, which
     * defaults to its Git worktree removal.
     */
    readonly removeWorktree: (
      input: VcsRemoveWorktreeInput,
      otherwise?: Effect.Effect<void, GitCommandError>,
    ) => Effect.Effect<void, ManagedWorkspaceError | GitCommandError>;
  }
>()("t3/workspace/ManagedWorkspaces") {}

const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);

function isInside(candidate: string, parent: string): boolean {
  const relative = NodePath.relative(parent, candidate);
  return relative === "" || (!relative.startsWith("..") && !NodePath.isAbsolute(relative));
}

/** Settlement and archiving hide a workspace; neither releases files a running turn uses. */
function keepsWorkspace(thread: OrchestrationV2ThreadShell): boolean {
  return (
    (thread.archivedAt === null && thread.settledOverride !== "settled") ||
    ACTIVE_RUN_STATUSES.has(thread.activityRunStatus ?? "")
  );
}

/** A thread's hold on the files it works in, for the sweeps that remove idle ones (`busyReason`). */
export function workspaceUse(thread: OrchestrationV2ThreadShell): WorldThreadUse {
  return {
    active: keepsWorkspace(thread),
    lastActivityMs: Math.max(
      ...[thread.updatedAt, thread.settledAt, thread.archivedAt, thread.latestRunCompletedAt]
        .filter((value) => value != null)
        .map((value) => DateTime.toEpochMillis(value)),
    ),
  };
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const git = yield* GitWorkflowService.GitWorkflowService;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const sql = yield* SqlClient.SqlClient;
  const context = yield* Effect.context<ProcessRunner.ProcessRunner>();
  const workspacesRoot = NodePath.join(config.baseDir, "workspaces");

  const fail = (operation: string, detail: string, cause?: unknown) =>
    new ManagedWorkspaceError({ operation, detail, ...(cause === undefined ? {} : { cause }) });

  const isIsolated: ManagedWorkspaces["Service"]["isIsolated"] = (path) =>
    isRegistered(path).pipe(Effect.provide(context));

  const worlds = serverSettings.getSettings.pipe(
    Effect.map((settings) => settings.worlds),
    Effect.orElseSucceed(() => ({})),
  );

  const worldOf = (projectRoot: string) =>
    worlds.pipe(Effect.map((all) => worldOfProjectRoot(config.baseDir, all, projectRoot)));

  // By path, not settings: a world removed from settings keeps its threads out of the host root.
  const isWorldProject: ManagedWorkspaces["Service"]["isWorldProject"] = (projectRoot) =>
    Effect.succeed(isWorldProjectRoot(config.baseDir, projectRoot));

  const backendFor: ManagedWorkspaces["Service"]["backendFor"] = Effect.fn(
    "ManagedWorkspaces.backendFor",
  )(function* (projectRoot) {
    if (yield* isWorldProject(projectRoot)) return "world";
    return findRepositoryMarker(projectRoot)?.kind === "jj" ? "jj" : "git";
  });

  const launchBackendFor: ManagedWorkspaces["Service"]["launchBackendFor"] = Effect.fn(
    "ManagedWorkspaces.launchBackendFor",
  )(function* (input) {
    const backend = yield* backendFor(input.projectRoot);
    if (backend !== "git") return { backend, taskPlan: null };
    const taskPlan = yield* taskFolders.plan({
      projectId: input.projectId,
      repositories: input.repositories,
      uncapped: input.uncapped,
      discoveredOptional: input.discoveredOptional,
    });
    return { backend, taskPlan };
  });

  const strategyBackend = (input: {
    readonly projectId: ProjectId;
    readonly projectRoot: string;
    readonly strategy: LaunchWorkspaceStrategy & { readonly type: "worktree" | "workspace" };
    readonly uncapped?: boolean | undefined;
  }) =>
    launchBackendFor({
      projectId: input.projectId,
      projectRoot: input.projectRoot,
      repositories: input.strategy.type === "worktree" ? input.strategy.repositories : undefined,
      uncapped: input.uncapped,
      discoveredOptional:
        input.strategy.type === "worktree" ? input.strategy.discoveredOptional : undefined,
    });

  const resolveLaunchStrategy: ManagedWorkspaces["Service"]["resolveLaunchStrategy"] = Effect.fn(
    "ManagedWorkspaces.resolveLaunchStrategy",
  )(function* (input) {
    const strategy: LaunchWorkspaceStrategy = input.strategy;
    if (strategy.type !== "worktree" && strategy.type !== "workspace")
      return { strategy: input.strategy, taskPlan: null };
    const { backend, taskPlan } = yield* strategyBackend({ ...input, strategy });
    if (backend !== "git") {
      return {
        strategy: {
          type: "workspace" as const,
          baseRef: strategy.baseRef,
          ...(strategy.startFromOrigin === undefined
            ? {}
            : { startFromOrigin: strategy.startFromOrigin }),
        } satisfies ManagedWorkspaceStrategy,
        taskPlan: null,
      };
    }
    if (strategy.type === "worktree") return { strategy: input.strategy, taskPlan };
    const isRepo = findRepositoryMarker(input.projectRoot) !== null;
    if (!isRepo && taskPlan === null) {
      return yield* fail(
        "ManagedWorkspaces.resolveLaunchStrategy",
        "This folder is not a Git repository and tracks no Git folders, so a thread can only work in the folder itself.",
      );
    }
    const baseRef =
      strategy.baseRef ??
      (isRepo
        ? yield* git.localStatus({ cwd: input.projectRoot }).pipe(
            Effect.map((status) => status.refName ?? undefined),
            Effect.mapError((cause) =>
              fail(
                "ManagedWorkspaces.resolveLaunchStrategy",
                "Could not read the current branch.",
                cause,
              ),
            ),
          )
        : // `HEAD` starts each repository of a plain folder from its own default branch.
          "HEAD");
    if (baseRef === undefined) {
      return yield* fail(
        "ManagedWorkspaces.resolveLaunchStrategy",
        "Select a base branch for the new worktree.",
      );
    }
    return {
      strategy: {
        type: "worktree" as const,
        baseRef,
        ...(strategy.startFromOrigin === undefined
          ? {}
          : { startFromOrigin: strategy.startFromOrigin }),
      },
      taskPlan,
    };
  });

  /** Every non-deleted thread shell, active and archived. */
  const allThreads = Effect.suspend(() =>
    Effect.all([
      projections.getShellSnapshot(),
      projections.getShellSnapshot({ location: "archive" }),
    ]),
  ).pipe(
    Effect.map((snapshots) => [
      ...new Map(
        snapshots
          .flatMap((snapshot) => [...snapshot.threads, ...snapshot.archivedThreads])
          .map((thread) => [thread.id, thread] as const),
      ).values(),
    ]),
  );

  /** Paths any thread or legacy workspace record still names, even if the directory is gone. */
  const referencedPaths = Effect.gen(function* () {
    const threads = yield* allThreads;
    const legacy = yield* sql<{ readonly checkoutPath: string }>`
      SELECT checkout_path AS "checkoutPath" FROM projection_thread_workspace_roots
    `.pipe(Effect.orElseSucceed(() => []));
    // A thread of a project in a subfolder names `<workspace>/<subfolder>`; the workspace stays
    // taken, since storage cleanup may remove it while the thread can still resume there.
    return new Set(
      [
        ...threads.flatMap((thread) =>
          thread.worktreePath === null ? [] : [NodePath.resolve(thread.worktreePath)],
        ),
        ...legacy.map((row) => NodePath.resolve(row.checkoutPath)),
      ].flatMap((path) => {
        const [project, name] = NodePath.relative(workspacesRoot, path).split(NodePath.sep);
        return isInside(path, workspacesRoot) && project && name && project !== ".."
          ? [path, NodePath.join(workspacesRoot, project, name)]
          : [path];
      }),
    );
  }).pipe(
    Effect.mapError((cause) =>
      fail("ManagedWorkspaces.referencedPaths", "Could not read existing workspaces.", cause),
    ),
  );

  /** A generated title names the workspace; failures and slow models fall back to the launch title. */
  const nameSeed = Effect.fn("ManagedWorkspaces.nameSeed")(function* (
    input: CreateManagedWorkspaceInput,
  ) {
    const title = input.title.trim() === "New thread" ? "" : input.title.trim();
    const message = input.message;
    if (message === undefined) return title;
    const generated = yield* Effect.gen(function* () {
      const settings = resolveProjectSettings(
        yield* serverSettings.getSettings,
        input.projectId,
      ).settings;
      return yield* textGeneration.generateThreadTitle({
        cwd: input.projectRoot,
        message: message.text,
        attachments: message.attachments,
        modelSelection: settings.textGenerationModelSelection,
      });
    }).pipe(
      Effect.timeoutOption("5 seconds"),
      Effect.catchCause((cause) =>
        Effect.logWarning("Workspace name generation failed", { cause }).pipe(
          Effect.as(Option.none()),
        ),
      ),
    );
    const generatedTitle = Option.match(generated, {
      onNone: () => "",
      onSome: (result) => result.title.trim(),
    });
    return generatedTitle.length > 0 && generatedTitle !== "New thread" ? generatedTitle : title;
  });

  const workspaceParent = (projectRoot: string) =>
    NodePath.join(workspacesRoot, slug(NodePath.basename(projectRoot)));

  const taskWorldSlugCandidates = (input: {
    readonly worldsDir: string;
    readonly seed: string;
    readonly fallback: string;
    readonly unavailablePaths: ReadonlySet<string>;
  }): ReadonlyArray<string> => {
    const cleaned = slug(input.seed)
      .slice(0, 56)
      .replace(/^-+|-+$/g, "");
    const base = /^[a-zA-Z0-9]/.test(cleaned) ? cleaned : input.fallback;
    const candidates: Array<string> = [];
    for (let suffix = 1; suffix <= 99; suffix += 1) {
      const candidate = suffix === 1 ? base : `${base.slice(0, 58)}-${suffix}`;
      const fullPath = NodePath.resolve(NodePath.join(input.worldsDir, candidate));
      if (
        !input.unavailablePaths.has(fullPath) &&
        taskWorldHeld(config.baseDir, fullPath) === undefined
      ) {
        candidates.push(candidate);
      }
    }
    if (!candidates.includes(input.fallback)) candidates.push(input.fallback);
    return candidates;
  };

  const create: ManagedWorkspaces["Service"]["create"] = Effect.fn("ManagedWorkspaces.create")(
    function* (input) {
      const backend = yield* backendFor(input.projectRoot);
      if (backend === "git") {
        return yield* fail("ManagedWorkspaces.create", "Git projects use worktrees.");
      }
      if (backend === "world") {
        const world = yield* worldOf(input.projectRoot);
        if (world === undefined) {
          return yield* fail(
            "ManagedWorkspaces.create",
            "This world is not configured on this server. Add it to the server's worlds settings.",
          );
        }
        if (world.settings.mode === "task") {
          const worldsDir = configuredWorldsDir(world.settings);
          const seed = yield* nameSeed(input);
          const candidates = taskWorldSlugCandidates({
            worldsDir,
            seed,
            fallback: worldThreadKey(input.threadId),
            unavailablePaths: yield* referencedPaths,
          });
          let lastError: ManagedWorkspaceError | undefined;
          for (const candidate of candidates) {
            const attempt = yield* Effect.result(
              createTaskWorld({
                slug: candidate,
                area: world.id,
                notesRepo: world.settings.repo,
                worldsDir,
              }),
            );
            if (attempt._tag === "Success") {
              yield* Effect.try({
                try: () => markT3ManagedTaskWorld(attempt.success.path, input.threadId),
                catch: (cause) =>
                  fail("ManagedWorkspaces.create", "Could not mark Task World ownership.", cause),
              });
              return { worktreePath: attempt.success.path, backend };
            }
            lastError = attempt.failure;
            if (!attempt.failure.message.toLowerCase().includes("already exists")) {
              return yield* attempt.failure;
            }
          }
          return yield* (
            lastError ??
            fail("ManagedWorkspaces.create", "Could not allocate a unique Task World slug.")
          );
        }
        // Named by the daemon's key, so a retried preparation or a resume finds the same world.
        const root = NodePath.join(input.projectRoot, worldThreadKey(input.threadId));
        yield* registerThreadWorld({
          root,
          world: world.id,
          settings: world.settings,
          threadId: input.threadId,
          projectId: input.projectId,
        });
        return { worktreePath: root, backend };
      }
      const seed = yield* nameSeed(input);
      const marker = findRepositoryMarker(input.projectRoot);
      const unavailableNames = new Set(
        marker === null ? [] : (yield* listJjWorkspaces(marker.root)).map((entry) => entry.name),
      );
      const worktreePath = yield* withWorkspaceReservation(
        {
          parentPath: workspaceParent(input.projectRoot),
          seed,
          fallbackSeed: fallbackWorkspaceSeed(input.threadId),
          unavailableNames,
          unavailablePaths: yield* referencedPaths,
        },
        (reservation) =>
          createJjWorkspace({
            projectRoot: input.projectRoot,
            destination: reservation.path,
            name: reservation.name,
            description: `wip: ${seed || reservation.name}`,
            baseRef: input.baseRef,
            startFromOrigin: input.startFromOrigin,
          }).pipe(
            // The reservation means nobody else owns this path, so a failed or
            // cancelled creation can remove whatever it left behind.
            Effect.onError(() =>
              deleteManaged(reservation.path, input.projectRoot).pipe(Effect.ignore),
            ),
          ),
      );
      return { worktreePath, backend };
    },
    Effect.provide(context),
  );

  /** The managed workspace directory that contains `path`, if any. */
  const managedRootOf = Effect.fn("ManagedWorkspaces.managedRootOf")(function* (path: string) {
    const resolved = NodePath.resolve(path);
    if (isInside(resolved, workspacesRoot) && resolved !== workspacesRoot) {
      const [project, name] = NodePath.relative(workspacesRoot, resolved).split(NodePath.sep);
      if (project !== undefined && name !== undefined) {
        return NodePath.join(workspacesRoot, project, name);
      }
    }
    const allWorlds = yield* worlds;
    const threadWorld = threadWorldOf(config.baseDir, allWorlds, resolved);
    if (threadWorld !== undefined) return threadWorld.root;
    if (!isInWorlds(config.baseDir, resolved)) {
      const taskWorld = findTaskWorld(resolved);
      if (taskWorld !== undefined) {
        const worker = taskWorldWorkerAt(taskWorld, resolved);
        if (worker !== undefined) return worker.root;
        if (isT3ManagedTaskWorld(taskWorld.root)) {
          const worldSettings = Object.entries(allWorlds).find(
            ([id]) => id === taskWorld.manifest.area,
          )?.[1];
          const parentDir = NodePath.resolve(configuredWorldsDir(worldSettings));
          if (NodePath.dirname(taskWorld.root) === parentDir) {
            return taskWorld.root;
          }
        }
      }
    }
    return yield* findIsolatedWorkspace(resolved).pipe(Effect.provide(context));
  });

  const deleteManaged = Effect.fn("ManagedWorkspaces.deleteManaged")(function* (
    root: string,
    projectRoot: string,
  ) {
    const isolatedRoot = yield* findIsolatedWorkspace(root);
    if (isolatedRoot !== null) {
      return yield* (yield* WorldThreadHooks).tearDown(
        isolatedRoot,
        deleteIsolatedWorkspace(isolatedRoot).pipe(Effect.provide(context)),
      );
    }
    if (!isInWorlds(config.baseDir, root)) {
      const taskWorld = findTaskWorld(root);
      if (taskWorld !== undefined) {
        const worker = taskWorldWorkerAt(taskWorld, root);
        if (worker !== undefined && worker.root === NodePath.resolve(root)) {
          return yield* removeTaskWorldWorker({
            worldDir: taskWorld.root,
            worker: worker.worker,
          });
        }
        if (taskWorld.root === NodePath.resolve(root) && isT3ManagedTaskWorld(taskWorld.root)) {
          const loose = taskWorldLooseFiles(
            taskWorld.root,
            taskWorld.manifest.repos.map((r) => r.dir),
          );
          if (loose.length > 0) {
            return yield* fail(
              "ManagedWorkspaces.delete",
              `Task World holds loose files outside checked-out repos (${loose.slice(0, 3).join(", ")}), so it was kept.`,
            );
          }
          return yield* removeTaskWorld(taskWorld.root, false);
        }
      }
    }
    if (!NodeFS.existsSync(root)) return;
    // Without a registration agent-exec can't ask the daemon, so only an empty one goes.
    if (isWorldProjectRoot(config.baseDir, NodePath.dirname(root))) {
      return yield* removeEmptyTree(root).pipe(
        Effect.mapError(() =>
          fail(
            "ManagedWorkspaces.delete",
            "This thread world is not registered and is not an empty folder, so its contents were kept.",
          ),
        ),
      );
    }
    if (NodeFS.statSync(NodePath.join(root, ".jj"), { throwIfNoEntry: false })?.isDirectory()) {
      return yield* deleteJjWorkspace(root);
    }
    // Workspaces from older versions include detached Git worktrees.
    if (NodeFS.statSync(NodePath.join(root, ".git"), { throwIfNoEntry: false })?.isFile()) {
      yield* git.removeWorktree({ cwd: projectRoot, path: root, force: true }).pipe(Effect.ignore);
    }
    yield* removeWorkspaceDirectory(root);
  }, Effect.provide(context));

  const discard: ManagedWorkspaces["Service"]["discard"] = Effect.fn("ManagedWorkspaces.discard")(
    function* (path) {
      const root = yield* managedRootOf(path);
      if (root === null) return;
      yield* deleteManaged(root, path);
    },
  );

  const assertUnused = Effect.fn("ManagedWorkspaces.assertUnused")(function* (root: string) {
    const threads = yield* allThreads.pipe(
      Effect.mapError((cause) =>
        fail("ManagedWorkspaces.removeWorktree", "Could not check the workspace's threads.", cause),
      ),
    );
    const projectRoots = new Map<ProjectId, string | null>();
    for (const thread of threads) {
      if (!keepsWorkspace(thread)) continue;
      let effectivePath = thread.worktreePath;
      if (effectivePath === null && Option.isSome(projects)) {
        if (!projectRoots.has(thread.projectId)) {
          const project = yield* projects.value
            .get(thread.projectId)
            .pipe(
              Effect.mapError((cause) =>
                fail(
                  "ManagedWorkspaces.removeWorktree",
                  "Could not check the project root of an active thread.",
                  cause,
                ),
              ),
            );
          projectRoots.set(
            thread.projectId,
            Option.isSome(project) ? project.value.workspaceRoot : null,
          );
        }
        effectivePath = projectRoots.get(thread.projectId) ?? null;
      }
      if (effectivePath !== null && isInside(NodePath.resolve(effectivePath), root)) {
        return yield* fail(
          "ManagedWorkspaces.removeWorktree",
          "An active thread still uses this workspace. Settle or archive its threads before deleting it.",
        );
      }
    }
  });

  const removeWorktree: ManagedWorkspaces["Service"]["removeWorktree"] = Effect.fn(
    "ManagedWorkspaces.removeWorktree",
  )(function* (input, otherwise) {
    const root = yield* managedRootOf(input.path);
    if (root === null) return yield* otherwise ?? git.removeWorktree(input);
    yield* assertUnused(root);
    yield* deleteManaged(root, input.cwd);
  });

  return ManagedWorkspaces.of({
    isWorldProject,
    backendFor,
    launchBackendFor,
    isIsolated,
    resolveLaunchStrategy,
    create,
    discard,
    removeWorktree,
  });
});

export const layer = Layer.effect(ManagedWorkspaces, make).pipe(Layer.provide(ProcessRunner.layer));

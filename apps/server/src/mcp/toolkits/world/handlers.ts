// oxlint-disable effecttsgo/node-builtin-import -- task world roots are plain host directories.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ServerConfig from "../../../config.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import {
  addTaskWorldRepo,
  configuredWorldsDir,
  defaultWorldsDir,
  ensureTaskWorldWorkerRepo,
  findTaskWorld,
  listTaskWorlds,
  readTaskWorldStatus,
  taskWorldWorkerAt,
} from "../../../world/TaskWorlds.ts";
import { isInWorlds } from "../../../world/threadWorldPaths.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { WorldToolkit } from "./tools.ts";

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const orchestrationError = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

const realpathOrResolve = (dir: string): string => {
  try {
    return NodeFS.realpathSync(dir);
  } catch {
    return NodePath.resolve(dir);
  }
};

const configuredRoots = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => undefined));
  const roots = new Set<string>([realpathOrResolve(defaultWorldsDir())]);
  for (const world of Object.values(settings?.worlds ?? {})) {
    roots.add(realpathOrResolve(configuredWorldsDir(world)));
  }
  return roots;
});

const findNonLegacyTaskWorld = Effect.fn("WorldToolkit.findNonLegacyTaskWorld")(function* (
  cwd: string | null | undefined,
) {
  if (!cwd) return undefined;
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  if (Option.isSome(serverConfig) && isInWorlds(serverConfig.value.baseDir, cwd)) {
    return undefined;
  }
  return findTaskWorld(cwd);
});

const callerThreadCwd = Effect.fn("WorldToolkit.callerThreadCwd")(function* (
  threadId: NonNullable<McpInvocationContext.McpInvocationScope["thread"]>["threadId"],
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const shell = yield* projections
    .getThreadShell(threadId)
    .pipe(Effect.mapError((cause) => orchestrationError(cause.message)));
  if (shell === null) {
    return yield* invalidRequest("The calling thread no longer exists.");
  }
  if (shell.worktreePath !== null) {
    return { shell, cwd: shell.worktreePath };
  }
  const projects = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  if (Option.isSome(projects)) {
    const project = yield* projects.value
      .get(shell.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(project)) {
      return { shell, cwd: project.value.workspaceRoot };
    }
  }
  return { shell, cwd: null };
});

const resolveTargetTaskWorld = Effect.fn("WorldToolkit.resolveTargetTaskWorld")(function* (
  explicitWorldDir: string | undefined,
  mode: "read" | "write",
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread !== undefined) {
    const { shell, cwd } = yield* callerThreadCwd(scope.thread.threadId);
    if (
      mode === "write" &&
      (shell.interactionMode === "plan" || shell.runtimeMode === "approval-required")
    ) {
      return yield* invalidRequest(
        "world_add requires write access (not plan or approval-required mode).",
      );
    }
    const callerWorld = yield* findNonLegacyTaskWorld(cwd);
    if (explicitWorldDir === undefined) {
      if (callerWorld === undefined) {
        return yield* invalidRequest("This thread is not running inside a Task World.");
      }
      return callerWorld;
    }
    const explicitWorld = yield* findNonLegacyTaskWorld(explicitWorldDir);
    if (explicitWorld === undefined) {
      return yield* invalidRequest(`No Task World (world.toml) found at ${explicitWorldDir}.`);
    }
    if (mode === "write") {
      if (callerWorld === undefined || explicitWorld.root !== callerWorld.root) {
        return yield* invalidRequest("A thread may only call world_add on its own Task World.");
      }
    }
    return explicitWorld;
  }
  if (mode === "write") {
    const ceiling = McpInvocationContext.clientModeCeiling(scope.client);
    if (ceiling.interactionMode === "plan" || ceiling.runtimeMode === "approval-required") {
      return yield* invalidRequest(
        "world_add requires write access above plan/approval-required mode.",
      );
    }
  }
  if (explicitWorldDir === undefined) {
    return yield* invalidRequest("Pass `worldDir` when calling outside a Task World thread.");
  }
  const found = yield* findNonLegacyTaskWorld(explicitWorldDir);
  if (found === undefined) {
    return yield* invalidRequest(`No Task World (world.toml) found at ${explicitWorldDir}.`);
  }
  if (mode === "write") {
    const stat = yield* Effect.try({
      try: () => NodeFS.lstatSync(found.root),
      catch: () => invalidRequest(`Could not inspect Task World at ${found.root}.`),
    });
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return yield* invalidRequest(`Refusing symlinked or non-directory Task World ${found.root}.`);
    }
    const realRoot = yield* Effect.try({
      try: () => NodeFS.realpathSync(found.root),
      catch: () => invalidRequest(`Could not resolve Task World path ${found.root}.`),
    });
    const allowedRoots = yield* configuredRoots;
    if (!allowedRoots.has(NodePath.dirname(realRoot))) {
      return yield* invalidRequest(
        `Task World ${found.root} is outside this server's configured worlds directories.`,
      );
    }
    return { ...found, root: realRoot };
  }
  return found;
});

const handlers = {
  world_add: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const found = yield* resolveTargetTaskWorld(input.worldDir, "write");
        const added = yield* addTaskWorldRepo({
          worldDir: found.root,
          repo: input.repo,
          ...(input.dir === undefined ? {} : { dir: input.dir }),
        }).pipe(Effect.mapError((error) => orchestrationError(error.message)));
        // When a worker thread calls world_add, also materialize its own jj workspace for the repo.
        if (scope.thread !== undefined) {
          const { cwd } = yield* callerThreadCwd(scope.thread.threadId);
          const worker = taskWorldWorkerAt(found, cwd);
          if (worker !== undefined) {
            const workerRepoPath = yield* ensureTaskWorldWorkerRepo({
              worldDir: found.root,
              worker: worker.worker,
              repo: added.dir,
            }).pipe(Effect.mapError((error) => orchestrationError(error.message)));
            return { ...added, path: workerRepoPath };
          }
        }
        return added;
      }),
    { linkedCallers: { refused: "check out repositories in a Task World" } },
  ),
  world_status: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const found = yield* resolveTargetTaskWorld(input.worldDir, "read");
      const status = yield* readTaskWorldStatus(found.root).pipe(
        Effect.mapError((error) => orchestrationError(error.message)),
      );
      return {
        slug: found.manifest.slug,
        area: found.manifest.area,
        path: status.path,
        lostOnTeardown: status.repos.some((r) => r.lostOnTeardown),
        repos: status.repos.map((r) => ({
          repo: r.repo,
          dir: r.dir,
          dirty: r.dirty,
          commits: r.commits,
          ...(r.worktrees === undefined ? {} : { worktrees: [...r.worktrees] }),
          lostOnTeardown: r.lostOnTeardown,
          ...(r.error === undefined ? {} : { error: r.error }),
        })),
      };
    }),
  ),
  world_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const roots = yield* configuredRoots;
      const listed = yield* Effect.forEach(
        [...roots].filter((dir) => NodeFS.existsSync(dir)),
        (dir) =>
          listTaskWorlds(dir).pipe(Effect.mapError((error) => orchestrationError(error.message))),
      );
      const seen = new Set<string>();
      const worlds = listed.flat().filter((entry) => {
        if (input.area !== undefined && entry.area !== input.area) return false;
        if (seen.has(entry.path)) return false;
        seen.add(entry.path);
        return true;
      });
      return { worlds };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof WorldToolkit.tools>;

export const layer = McpToolAccess.toLayer(WorldToolkit, handlers);

// oxlint-disable effecttsgo/node-builtin-import -- builds real source projects on disk and hashes record names like the launcher.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type VcsStatusLocalResult } from "@t3tools/contracts/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it, vi } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ManagedWorkspaces from "./ManagedWorkspaces.ts";
import * as TaskFolders from "./TaskFolders.ts";

const projectId = ProjectId.make("project:workspaces");
const tempDir = (prefix: string) =>
  NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
const run = (command: string, args: ReadonlyArray<string>, cwd: string) =>
  NodeChildProcess.execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      JJ_USER: "T3 Test",
      JJ_EMAIL: "t3@example.com",
      GIT_AUTHOR_NAME: "T3 Test",
      GIT_AUTHOR_EMAIL: "t3@example.com",
      GIT_COMMITTER_NAME: "T3 Test",
      GIT_COMMITTER_EMAIL: "t3@example.com",
    },
  });
const jjWorkspaceNames = (repository: string) =>
  run("jj", ["--ignore-working-copy", "workspace", "list", "-T", 'name ++ "\\n"'], repository)
    .split("\n")
    .filter((name) => name.length > 0);

function jjProject(): string {
  const root = NodePath.join(tempDir("t3-jj-source-"), "studienbuch");
  NodeFS.mkdirSync(root);
  run("jj", ["git", "init", "--colocate"], root);
  NodeFS.writeFileSync(NodePath.join(root, "README.md"), "hello\n");
  run("jj", ["commit", "-m", "init"], root);
  return root;
}

function directoryProject(): string {
  const root = NodePath.join(tempDir("t3-dir-source-"), "notes");
  NodeFS.mkdirSync(NodePath.join(root, "drafts"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "drafts", "plan.md"), "plan\n");
  return root;
}

let threadCounter = 0;
function shell(
  worktreePath: string,
  overrides: Partial<
    Pick<OrchestrationV2ThreadShell, "archivedAt" | "settledOverride" | "activityRunStatus">
  > = {},
): OrchestrationV2ThreadShell {
  return {
    id: ThreadId.make(`thread:shell-${++threadCounter}`),
    worktreePath,
    archivedAt: null,
    settledOverride: null,
    activityRunStatus: null,
    ...overrides,
  } as unknown as OrchestrationV2ThreadShell;
}

function harness(
  options: {
    readonly environment?: NodeJS.ProcessEnv;
    readonly taskFolderPlan?: TaskFolders.TaskFolderPlan;
  } = {},
) {
  const baseDir = tempDir("t3-workspaces-base-");
  const threads: Array<OrchestrationV2ThreadShell> = [];
  const removeWorktree = vi.fn(() => Effect.void);
  const plan = vi.fn(() => Effect.succeed(options.taskFolderPlan ?? null));
  const localStatus = vi.fn((input: { readonly cwd: string }) => {
    const isRepo = NodeFS.existsSync(NodePath.join(input.cwd, ".git"));
    return Effect.succeed({
      isRepo,
      refName: isRepo ? "main" : null,
    } as unknown as VcsStatusLocalResult);
  });
  const layer = ManagedWorkspaces.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), baseDir),
        Layer.mock(GitWorkflowService.GitWorkflowService)({ removeWorktree, localStatus }),
        Layer.mock(TaskFolders.TaskFolders)({ plan }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getShellSnapshot: (snapshotOptions) =>
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 0,
              threads:
                snapshotOptions?.location === "archive"
                  ? []
                  : threads.filter((thread) => thread.archivedAt === null),
              archivedThreads:
                snapshotOptions?.location === "archive"
                  ? threads.filter((thread) => thread.archivedAt !== null)
                  : [],
            }),
        }),
        ServerSettings.layerTest(),
        Layer.mock(TextGeneration.TextGeneration)({
          generateThreadTitle: () => Effect.succeed({ title: "Fix login redirect" }),
        }),
        SqlitePersistence.layerMemory,
      ),
    ),
    Layer.provide(NodeServices.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, "linux"),
        Layer.succeed(HostProcess.Environment, {
          ...process.env,
          T3CODE_EXECUTION_LAUNCHER: undefined,
          ...options.environment,
        }),
      ),
    ),
  );
  return { baseDir, threads, removeWorktree, localStatus, layer };
}

const create = (projectRoot: string, threadId: string) =>
  Effect.gen(function* () {
    const workspaces = yield* ManagedWorkspaces.ManagedWorkspaces;
    return yield* workspaces.create({
      projectId,
      projectRoot,
      threadId: ThreadId.make(threadId),
      title: "Please fix the login redirect",
      message: { text: "Please fix the login redirect", attachments: [] },
    });
  });

describe("ManagedWorkspaces", () => {
  it.effect("adds jj workspaces to the project's repository instead of Git worktrees", () => {
    const test = harness();
    return Effect.gen(function* () {
      const workspaces = yield* ManagedWorkspaces.ManagedWorkspaces;
      const project = jjProject();
      assert.deepEqual(
        (yield* workspaces.resolveLaunchStrategy({
          projectId,
          projectRoot: project,
          strategy: { type: "worktree", baseRef: "main" },
        })).strategy,
        { type: "workspace", baseRef: "main" },
      );

      const first = yield* create(project, "thread:jj-1");
      const second = yield* create(project, "thread:jj-2");
      const parent = NodePath.join(test.baseDir, "workspaces", "studienbuch");
      assert.deepEqual(first, {
        worktreePath: NodePath.join(parent, "fix-login-redirect"),
        backend: "jj",
      });
      assert.equal(second.worktreePath, NodePath.join(parent, "fix-login-redirect-2"));
      assert.equal(
        NodeFS.readFileSync(NodePath.join(first.worktreePath, "README.md"), "utf8"),
        "hello\n",
      );
      assert.includeMembers(jjWorkspaceNames(project), [
        "fix-login-redirect",
        "fix-login-redirect-2",
      ]);
      // The project is colocated, so its workspaces are too.
      assert.isTrue(NodeFS.existsSync(NodePath.join(first.worktreePath, ".git")));

      yield* workspaces.removeWorktree({ cwd: project, path: first.worktreePath });
      yield* workspaces.discard(second.worktreePath);
      assert.isFalse(NodeFS.existsSync(first.worktreePath));
      assert.isFalse(NodeFS.existsSync(second.worktreePath));
      assert.deepEqual(jjWorkspaceNames(project), ["default"]);
      assert.equal(test.removeWorktree.mock.calls.length, 0);
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("keeps a workspace taken while a thread names a folder inside it", () => {
    const test = harness();
    return Effect.gen(function* () {
      const project = jjProject();
      const parent = NodePath.join(test.baseDir, "workspaces", "studienbuch");
      // Storage cleanup removed the folder; its thread works in a subfolder and may resume.
      test.threads.push(shell(NodePath.join(parent, "fix-login-redirect", "app")));
      const created = yield* create(project, "thread:jj-again");
      assert.equal(created.worktreePath, NodePath.join(parent, "fix-login-redirect-2"));
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("refuses to delete a workspace an active or running thread uses", () => {
    const test = harness();
    return Effect.gen(function* () {
      const workspaces = yield* ManagedWorkspaces.ManagedWorkspaces;
      const created = yield* create(jjProject(), "thread:guard");
      const remove = workspaces.removeWorktree({ cwd: "/unused", path: created.worktreePath });

      test.threads.push(shell(created.worktreePath));
      assert.include((yield* Effect.flip(remove)).message, "An active thread still uses");

      test.threads.splice(0, 1, shell(created.worktreePath, { settledOverride: "settled" }));
      test.threads.push(
        shell(NodePath.join(created.worktreePath, "docs"), {
          archivedAt: DateTime.makeUnsafe("2026-10-01T00:00:00.000Z"),
          activityRunStatus: "running",
        }),
      );
      assert.include((yield* Effect.flip(remove)).message, "An active thread still uses");
      assert.isTrue(NodeFS.existsSync(created.worktreePath));

      test.threads.splice(1, 1);
      yield* remove;
      assert.isFalse(NodeFS.existsSync(created.worktreePath));
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("leaves Git projects and their worktrees to upstream", () => {
    const test = harness();
    return Effect.gen(function* () {
      const workspaces = yield* ManagedWorkspaces.ManagedWorkspaces;
      const project = tempDir("t3-git-project-");
      run("git", ["init", "-q"], project);
      // A given base needs no status read, which fails while another process holds the index.
      assert.deepEqual(
        (yield* workspaces.resolveLaunchStrategy({
          projectId,
          projectRoot: project,
          strategy: { type: "workspace", baseRef: "release" },
        })).strategy,
        { type: "worktree", baseRef: "release" },
      );
      assert.equal(test.localStatus.mock.calls.length, 0);
      assert.deepEqual(
        (yield* workspaces.resolveLaunchStrategy({
          projectId,
          projectRoot: project,
          strategy: { type: "workspace", startFromOrigin: true },
        })).strategy,
        { type: "worktree", baseRef: "main", startFromOrigin: true },
      );
      const root = { type: "root" } as const;
      assert.equal(
        (yield* workspaces.resolveLaunchStrategy({
          projectId,
          projectRoot: project,
          strategy: root,
        })).strategy,
        root,
      );
      yield* workspaces.removeWorktree({ cwd: project, path: "/elsewhere/feature" });
      assert.equal(test.removeWorktree.mock.calls.length, 1);
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("leaves a plain folder without task folders to upstream", () => {
    const test = harness();
    return Effect.gen(function* () {
      const workspaces = yield* ManagedWorkspaces.ManagedWorkspaces;
      const folder = directoryProject();
      assert.deepEqual(yield* workspaces.launchBackendFor({ projectId, projectRoot: folder }), {
        backend: "git",
        taskPlan: null,
      });
      // A `workspace` launch from an older client fails before Git is asked for a worktree.
      const refused = yield* Effect.flip(
        workspaces.resolveLaunchStrategy({
          projectId,
          projectRoot: folder,
          strategy: { type: "workspace" },
        }),
      );
      assert.include(refused.message, "not a Git repository");
      assert.isFalse(NodeFS.existsSync(NodePath.join(test.baseDir, "workspaces")));
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("gives a plain folder that tracks Git folders upstream's task folder", () => {
    const folder = directoryProject();
    const taskFolderPlan = {
      projectId,
      projectRoot: folder,
      projectIsRepository: false,
      anchor: folder,
      repositories: [{ name: "api", path: NodePath.join(folder, "api") }],
      trackedRepositories: [NodePath.join(folder, "api")],
      laysOutFolder: false,
    };
    const test = harness({ taskFolderPlan });
    return Effect.gen(function* () {
      const workspaces = yield* ManagedWorkspaces.ManagedWorkspaces;
      const worktree = {
        type: "worktree",
        baseRef: "main",
        repositories: [{ path: NodePath.join(folder, "api") }],
      } as const;
      // Provisioning uses the plan the routing read.
      assert.deepEqual(
        yield* workspaces.resolveLaunchStrategy({
          projectId,
          projectRoot: folder,
          strategy: worktree,
        }),
        { strategy: worktree, taskPlan: taskFolderPlan },
      );
      // Each repository then starts from its own default branch.
      assert.deepEqual(
        (yield* workspaces.resolveLaunchStrategy({
          projectId,
          projectRoot: folder,
          strategy: { type: "workspace" },
        })).strategy,
        { type: "worktree", baseRef: "HEAD" },
      );
      assert.equal(
        (yield* workspaces.launchBackendFor({ projectId, projectRoot: folder })).backend,
        "git",
      );
      // jj projects keep their jj workspaces.
      assert.deepEqual(
        (yield* workspaces.resolveLaunchStrategy({
          projectId,
          projectRoot: jjProject(),
          strategy: worktree,
        })).strategy,
        { type: "workspace", baseRef: "main" },
      );
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("creates no isolated workspaces and retires those from earlier versions", () => {
    const state = tempDir("t3-agent-exec-state-");
    const log = NodePath.join(state, "calls.log");
    const launcher = NodePath.join(state, "agent-exec");
    NodeFS.writeFileSync(
      launcher,
      `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.argv[2] === "retire") fs.rmSync(process.argv[3], { recursive: true, force: true });
`,
      { mode: 0o755 },
    );
    const register = (root: string, record: object) => {
      const path = NodePath.join(
        state,
        "projects",
        `${NodeCrypto.createHash("sha256").update(root).digest("hex").slice(0, 20)}.json`,
      );
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      NodeFS.writeFileSync(path, JSON.stringify({ version: 1, root, ...record }));
    };
    const test = harness({
      environment: { T3CODE_EXECUTION_LAUNCHER: launcher, AGENT_EXEC_STATE: state },
    });
    return Effect.gen(function* () {
      const workspaces = yield* ManagedWorkspaces.ManagedWorkspaces;
      // A separate project's threads stay registered; its new workspaces are plain jj workspaces.
      const separate = jjProject();
      register(separate, {});
      assert.isTrue(yield* workspaces.isIsolated(separate));
      const created = yield* create(separate, "thread:separate");
      assert.equal(created.backend, "jj");
      assert.isFalse(yield* workspaces.isIsolated(created.worktreePath));

      const isolated = NodePath.join(
        test.baseDir,
        "workspaces",
        "notes",
        "draft-the-release-notes",
      );
      NodeFS.mkdirSync(NodePath.join(isolated, "drafts"), { recursive: true });
      register(isolated, {
        workspace: {
          id: "workspace:thread:isolated",
          ready: true,
          visibleRoot: "/home/agent/notes",
        },
      });
      assert.isTrue(yield* workspaces.isIsolated(NodePath.join(isolated, "drafts")));
      yield* workspaces.removeWorktree({ cwd: "/unused", path: isolated });
      assert.isFalse(NodeFS.existsSync(isolated));
      assert.deepEqual(
        NodeFS.readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as ReadonlyArray<string>),
        [["retire", isolated, "--remove-checkout"]],
      );
    }).pipe(Effect.provide(test.layer));
  });
});

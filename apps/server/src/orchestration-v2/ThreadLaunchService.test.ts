import { assert, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  EnvironmentId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TaskFolderError } from "@t3tools/contracts/workspaceFolders";
import { WorldId } from "@t3tools/contracts/world";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import type * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as LocalPlacement from "../placement/LocalPlacement.ts";
import { PlacementNoRoom } from "../placement/PlacementNoRoom.ts";
import * as ManagedWorkspaces from "../workspace/ManagedWorkspaces.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";

const projectId = ProjectId.make("project:launch-test");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};

interface LaunchFixtureOptions {
  readonly workspaceRoot: string;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly decorateTaskFolders?: (
    taskFolders: TaskFolders.TaskFolders["Service"],
  ) => TaskFolders.TaskFolders["Service"];
  readonly managedWorkspaces?: Partial<ManagedWorkspaces.ManagedWorkspaces["Service"]>;
  /** Present when the launch was placed here, as on a fleet host. */
  readonly localPlacement?: Partial<LocalPlacement.LocalPlacement["Service"]>;
  /** Marks the project as a fleet world's project. */
  readonly projectWorld?: string;
}

const makeLaunchFixture = (options: LaunchFixtureOptions) => {
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: options.workspaceRoot,
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
    ...(options.projectWorld === undefined ? {} : { world: WorldId.make(options.projectWorld) }),
  } as const;

  const setupCalls: Array<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput> = [];
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-launch-test-",
    name: "thread-launch",
    baseDir: options.workspaceRoot,
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([codexAdapter]),
    ...(options.serverSettings === undefined ? {} : { settings: options.serverSettings }),
  });
  const layerProjectTaskFolders =
    options.taskFolders ??
    layerTaskFoldersWithGit({
      workspaceRoot: options.workspaceRoot,
      trackedFolders: [],
      thread: null,
    }).pipe(Layer.orDie);
  const decorateTaskFolders = options.decorateTaskFolders;
  const layerTaskFolders =
    decorateTaskFolders === undefined
      ? layerProjectTaskFolders
      : Layer.effect(
          TaskFolders.TaskFolders,
          Effect.map(TaskFolders.TaskFolders, (taskFolders) =>
            TaskFolders.TaskFolders.of(decorateTaskFolders(taskFolders)),
          ),
        ).pipe(Layer.provide(layerProjectTaskFolders));
  // Routes like a Git project: upstream's worktrees, provisioned from the plan read here.
  const layerManagedWorkspaces = Layer.effect(
    ManagedWorkspaces.ManagedWorkspaces,
    Effect.gen(function* () {
      const taskFolders = yield* TaskFolders.TaskFolders;
      const launchBackendFor: ManagedWorkspaces.ManagedWorkspaces["Service"]["launchBackendFor"] = (
        input,
      ) =>
        taskFolders
          .plan(input)
          .pipe(Effect.map((taskPlan) => ({ backend: "git" as const, taskPlan })));
      return ManagedWorkspaces.ManagedWorkspaces.of({
        backendFor: () => Effect.succeed("git"),
        launchBackendFor,
        isWorldProject: () => Effect.succeed(false),
        isIsolated: () => Effect.succeed(false),
        resolveLaunchStrategy: (input) =>
          input.strategy.type === "worktree"
            ? launchBackendFor({
                ...input,
                repositories: input.strategy.repositories,
                discoveredOptional: input.strategy.discoveredOptional,
              }).pipe(Effect.map(({ taskPlan }) => ({ strategy: input.strategy, taskPlan })))
            : Effect.succeed({ strategy: input.strategy, taskPlan: null }),
        create: () => Effect.die("unused managed workspace"),
        discard: () => Effect.void,
        removeWorktree: () => Effect.die("unused managed workspace"),
        ...options.managedWorkspaces,
      });
    }),
  ).pipe(Layer.provide(layerTaskFolders));
  const localPlacement = options.localPlacement;
  const layerLocalPlacement =
    localPlacement === undefined
      ? Layer.empty
      : Layer.succeed(
          LocalPlacement.LocalPlacement,
          LocalPlacement.LocalPlacement.of({
            report: () => Effect.die("unused placement report"),
            drain: () => Effect.void,
            drainingSince: Effect.undefined,
            endDrain: Effect.void,
            admit: (placement) => Effect.succeed({ placement, release: Effect.void }),
            awaitRoom: () => Effect.void,
            startNow: () => Effect.void,
            projectPeakBytes: () => Effect.undefined,
            hydrate: () => Effect.die("unused placement hydrate"),
            admitStarts: Effect.succeed([]),
            admittedStarts: Effect.succeed([]),
            waitingTurns: Effect.succeed({ starts: [], note: "unused" }),
            admitArrival: () => Effect.die("unused placement arrival"),
            startArrival: () => Effect.void,
            ...localPlacement,
          }),
        );
  const overrides = Layer.mergeAll(
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (service) =>
        ProjectService.ProjectService.of({
          ...service,
          getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
          getByWorkspaceRoot: () => Effect.succeedSome(project),
        }),
      ),
    ),
    Layer.succeed(
      ProjectSetupScriptRunner.ProjectSetupScriptRunner,
      ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
        runForThread: (input) => {
          setupCalls.push(input);
          return options.runSetup?.(input) ?? Effect.succeed({ status: "no-script" as const });
        },
      }),
    ),
    Layer.effect(
      TextGeneration.TextGeneration,
      Effect.map(TextGeneration.TextGeneration, (service) =>
        TextGeneration.TextGeneration.of({
          ...service,
          generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
          generateBranchName:
            options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
        }),
      ),
    ),
    layerTaskFolders,
    layerManagedWorkspaces,
    layerLocalPlacement,
    Layer.effect(
      ManagedProjectFolders.ManagedProjectFolders,
      Effect.map(ManagedProjectFolders.ManagedProjectFolders, (service) =>
        ManagedProjectFolders.ManagedProjectFolders.of({
          ...service,
          scratchRoot: Effect.succeedNone,
          settledScratchRoot: Effect.succeedNone,
          isScratchProject: () => Effect.succeed(false),
          folderForThread: () => Effect.succeedNone,
          namedProjectsRoot: "/projects",
        }),
      ),
    ),
  ).pipe(Layer.provideMerge(base));
  const layerLaunch = Layer.fresh(ThreadLaunch.layer).pipe(Layer.provideMerge(overrides));
  return {
    setupCalls,
    layer: Layer.merge(layerLaunch, EffectOutbox.layer.pipe(Layer.provide(overrides))),
  };
};

const makeGitRepo = Effect.fn("launchTest.makeGitRepo")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  const repo = path.join(tmp, "repo");
  yield* fs.makeDirectory(repo);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "launch@example.test"],
    ["config", "user.name", "Launch"],
    ["commit", "--allow-empty", "-m", "initial"],
  ]) {
    yield* git.execute({ operation: "launch-test", cwd: repo, args });
  }
  return { tmp, repo, git };
});

const withGitRepo = <A, E>(
  prefix: string,
  run: (ctx: {
    readonly tmp: string;
    readonly repo: string;
    readonly git: GitVcsDriver.GitVcsDriver["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const ctx = yield* makeGitRepo(prefix);
    return yield* run(ctx);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );

function launchInput(options: {
  readonly command: string;
  readonly thread?: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"];
}): ThreadLaunch.ThreadLaunchInput {
  return {
    commandId: CommandId.make(options.command),
    ...(options.thread === undefined ? {} : { threadId: ThreadId.make(options.thread) }),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: options.workspace ?? { type: "root" },
    ...(options.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${options.command}:message`),
            text: options.message,
            attachments: [],
          },
        }),
    createdBy: "user",
    creationSource: "web",
  };
}

const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const initial = yield* threads.getThreadProjection(threadId);
    const initialStatus = initial.runs[0]?.status;
    if (
      initialStatus === "starting" ||
      initialStatus === "failed" ||
      initialStatus === "cancelled"
    ) {
      return initial;
    }
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter((stored) => {
        if (stored.event.type !== "run.updated") return false;
        const status = stored.event.payload.status;
        return status === "starting" || status === "failed" || status === "cancelled";
      }),
      Stream.take(1),
      Stream.runDrain,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.live("bounds concurrent first launches to one thread per command and replays idempotently", () =>
  withGitRepo("launch-concurrent-", ({ repo }) =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const reviewPullRequest = {
          host: "github.com",
          repository: "acme/app",
          number: 42,
          url: "https://github.com/acme/app/pull/42",
        };
        const request = {
          reviewPullRequest,
          ...launchInput({
            command: "command:launch:concurrent",
            message: "Race me",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        };
        const results = yield* Effect.all(
          [launches.launch(request).pipe(Effect.exit), launches.launch(request).pipe(Effect.exit)],
          { concurrency: "unbounded" },
        );
        const winner = results.find(Exit.isSuccess);
        assert.isDefined(winner);
        const threadId = winner!.value.threadId;
        for (const result of results) {
          if (Exit.isSuccess(result)) {
            assert.equal(result.value.threadId, threadId);
            continue;
          }
          const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
          assert.equal(error._tag, "ThreadLaunchError");
          const retried = yield* launches.launch(request);
          assert.equal(retried.threadId, threadId);
        }

        const replayed = yield* launches.launch(request);
        assert.equal(replayed.threadId, threadId);

        const listed = yield* threads.listProjectThreads({
          projectId,
          includeSubagents: false,
        });
        assert.equal(listed.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(projection.thread.pullRequests, [
          {
            ...reviewPullRequest,
            source: "agent",
            reviewTarget: true,
            linkedAt: DateTime.formatIso(projection.thread.createdAt),
            snapshot: null,
            stack: null,
          },
        ]);
        assert.equal(projection.messages.length, 1);
        assert.equal(projection.runs.length, 1);
        yield* Deferred.await(setupEntered);
        assert.equal(fixture.setupCalls.length, 1);
        yield* Deferred.succeed(allowSetup, undefined);
        const settled = yield* preparationSettled(threadId);
        assert.equal(settled.runs[0]?.status, "starting");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a client without a base can launch in a plain folder but must choose a branch in a Git repository",
  () =>
    withGitRepo("launch-check-project-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const plain = (yield* Path.Path).join(tmp, "plain");
        yield* fs.makeDirectory(plain);
        const request = { projectId, workspaceStrategy: { type: "worktree" } } as const;
        const resolve = Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy(request),
        );
        assert.deepEqual(
          yield* resolve.pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: plain }).layer)),
          { type: "root" },
        );
        // Folders that get a managed workspace or task folder keep the request
        // (patches/workspaces.md); scheduled tasks store what this resolves to.
        const taskPlan = {
          projectId,
          projectRoot: plain,
          projectIsRepository: false,
          anchor: plain,
          repositories: [{ name: "api", path: `${plain}/api` }],
          trackedRepositories: [`${plain}/api`],
          laysOutFolder: false,
        };
        for (const launch of [
          { backend: "jj", taskPlan: null },
          { backend: "git", taskPlan },
        ] as const) {
          const managed = makeLaunchFixture({
            workspaceRoot: plain,
            managedWorkspaces: { launchBackendFor: () => Effect.succeed(launch) },
          }).layer;
          assert.deepEqual(yield* resolve.pipe(Effect.provide(managed)), {
            type: "worktree",
            baseRef: "HEAD",
          });
        }
        // A jj folder without Git gets a jj workspace, so its base needs no repository.
        const base = Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.checkWorktreeBase({
            projectId,
            workspaceStrategy: {
              type: "worktree",
              baseRef: "origin/master",
              startFromOrigin: true,
            },
          }),
        );
        assert.instanceOf(
          yield* base.pipe(
            Effect.provide(makeLaunchFixture({ workspaceRoot: plain }).layer),
            Effect.flip,
          ),
          ThreadLaunch.ThreadLaunchNotRepositoryError,
        );
        yield* base.pipe(
          Effect.provide(
            makeLaunchFixture({
              workspaceRoot: plain,
              managedWorkspaces: {
                launchBackendFor: () => Effect.succeed({ backend: "jj", taskPlan: null }),
              },
            }).layer,
          ),
        );
        const error = yield* resolve.pipe(
          Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer),
          Effect.flip,
        );
        assert.instanceOf(error, ThreadLaunch.ThreadLaunchBaseRefRequiredError);
        const selected = yield* Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy({
            projectId,
            workspaceStrategy: {
              type: "worktree",
              plainProjectBaseRef: "release",
              repositories: [{ path: repo }],
            },
          }),
        ).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: tmp }).layer));
        assert.deepEqual(selected, {
          type: "worktree",
          baseRef: "release",
          repositories: [{ path: repo }],
        });
      }),
    ),
);

it.live("an agent's launch never starts work above the modes it asks for", () =>
  withGitRepo("launch-mode-ceiling-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const created = yield* launches.launch(
        launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
      );
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:narrowed-retry",
            thread: "thread:narrowed",
            message: "Run this",
          }),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ThreadLaunchError");
      if (failed._tag === "ThreadLaunchError") {
        assert.equal(failed.operation, "dispatch-message");
      }
      const projection = yield* threads.getThreadProjection(created.threadId);
      assert.equal(projection.runs.length, 0);
      assert.equal(projection.messages.length, 0);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a run asked for a result stores what its agent submits once it fits the schema", () =>
  withGitRepo("launch-output-schema-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo, runSetup: () => Effect.never });
    const outputSchema = {
      type: "object",
      properties: { verdict: { enum: ["merge", "fix-first"] } },
      required: ["verdict"],
    };
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:output:launch",
        thread: "thread:output",
        message: "Review it",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, outputSchema },
      });
      const submit = (command: string, json: string) =>
        threads.submitRunOutput({
          threadId: launched.threadId,
          commandId: CommandId.make(command),
          json,
        });

      const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
      assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
      const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
      assert.include(unparsed.message, "not valid JSON");

      const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
      const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
        (run) => run.id === accepted.runId,
      );
      assert.deepStrictEqual(stored?.outputSchema, outputSchema);
      assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

      // Asking for a structured result queues instead of steering into an active run.
      const next = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:output:next"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:next"),
        text: "Review it again",
        attachments: [],
        mode: "steer",
        outputSchema,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(next.delivery, "queued");
      assert.deepStrictEqual(next.run.outputSchema, outputSchema);
      assert.isUndefined(next.run.output);

      const unusable = yield* threads
        .sendToThread({
          projectId,
          commandId: CommandId.make("command:output:unusable"),
          threadId: launched.threadId,
          messageId: MessageId.make("message:output:unusable"),
          text: "Review it again",
          attachments: [],
          mode: "queue",
          outputSchema: { $ref: "#/$defs/Missing" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(unusable));
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "a worktree launch runs setup scripts and layout commands only with full-access permission",
  () =>
    withGitRepo("launch-layout-auth-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ran = path.join(tmp, "ran");
        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
            },
          }),
        );
        const state: TaskFoldersTestState = {
          workspaceRoot: repo,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "t3-launch-layout-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );
        const readRan = fs.readFileString(ran).pipe(Effect.orElseSucceed(() => ""));

        yield* Effect.gen(function* () {
          yield* approveLayoutCommands;
          const fixture = makeLaunchFixture({
            workspaceRoot: repo,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const threads = yield* ThreadManagement.ThreadManagementService;

            // Link below full access is refused before running the layout command.
            const limitedLink = yield* launches.launch({
              ...launchInput({
                command: "launch:limited-link",
                thread: "thread:limited-link",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-link" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "auto-accept-edits",
              },
            });
            const limitedResult = yield* preparationSettled(limitedLink.threadId);
            assert.equal(limitedResult.runs[0]?.status, "failed");
            assert.isNull(limitedResult.thread.worktreePath);
            assert.equal(yield* readRan, "");

            // Agent asker below full access is also refused even when requesting full-access child.
            const askerId = ThreadId.make("thread:asker-auto");
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("asker:auto"),
              threadId: askerId,
              projectId,
              title: "Asker",
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const belowInput = launchInput({
              command: "launch:below-asker",
              thread: "thread:below-asker",
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: "feature/below-asker" },
            });
            const below = yield* launches.launch({
              ...belowInput,
              initialMessage: { ...belowInput.initialMessage!, senderThreadId: askerId },
              createdBy: "agent",
              creationSource: "mcp",
            });
            assert.equal((yield* preparationSettled(below.threadId)).runs[0]?.status, "failed");
            assert.equal(yield* readRan, "");

            // Full-access link runs both the approved layout command and setup script.
            const full = yield* launches.launch({
              ...launchInput({
                command: "launch:full",
                thread: "thread:full",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/full" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "full-access",
              },
            });
            const fullSettled = yield* preparationSettled(full.threadId);
            assert.equal(fullSettled.runs[0]?.status, "starting");
            assert.equal(yield* readRan, "create\n");
            assert.equal(fixture.setupCalls.length, 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("a plain worktree checkout skips project setup scripts for links below full access", () =>
  withGitRepo("launch-plain-setup-auth-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const limited = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-limited",
          thread: "thread:plain-limited",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-limited" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      });
      assert.equal((yield* preparationSettled(limited.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 0);

      const full = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-full",
          thread: "thread:plain-full",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-full" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "full-access",
        },
      });
      assert.equal((yield* preparationSettled(full.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 1);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "cancels tracked worktree setup before provider work is released and cleans up the worktree",
  () =>
    withGitRepo("launch-cancel-setup-", ({ repo, git }) =>
      Effect.gen(function* () {
        const setupEntered = yield* Deferred.make<void>();
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          runSetup: () =>
            Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const input = launchInput({
            command: "command:launch:cancel-setup",
            thread: "thread:cancel-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          });
          const launched = yield* launches.launch(input);
          yield* Deferred.await(setupEntered);
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
          assert.isTrue(yield* tracker.cancel(launched.threadId));
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(projection.runs[0]?.status, "failed");
          assert.isNull(projection.thread.worktreePath);
          assert.isEmpty(
            yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)),
          );
          assert.notInclude(yield* git.listLocalBranchNames(repo), "generated-branch");
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live.each([
  // The agent already works in the worktree, so its packages must still finish installing.
  {
    name: "leaves a background setup script running",
    holdsAgent: false,
    expected: { phase: "done", script: "done", keepsWorktree: true },
  },
  {
    name: "cancels a setup script the agent waits for",
    holdsAgent: true,
    expected: { phase: "cancelled", script: "skipped", keepsWorktree: false },
  },
])("Stop $name", ({ holdsAgent, expected }) =>
  withGitRepo("launch-stop-setup-", ({ repo }) =>
    Effect.gen(function* () {
      const scriptStarted = yield* Deferred.make<void>();
      const scriptExited = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: ({ worktreePath }) =>
          Effect.succeed({
            status: "started" as const,
            scriptId: "install",
            scriptName: "Install",
            scriptCommand: "npm install",
            terminalId: "setup-install",
            cwd: worktreePath,
            async: !holdsAgent,
            completion: Deferred.succeed(scriptStarted, undefined).pipe(
              Effect.andThen(Deferred.await(scriptExited)),
              Effect.as({ exitCode: 0, durationMs: 0 }),
            ),
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId, projection } = yield* launches.launch(
          launchInput({
            command: "command:launch:stop-setup",
            thread: "thread:stop-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* Deferred.await(scriptStarted);
        if (!holdsAgent) {
          assert.equal((yield* preparationSettled(threadId)).runs[0]?.status, "starting");
        }
        yield* threads.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:stop-setup"),
          threadId,
          runId: projection.runs[0]!.id,
        });
        yield* threads.streamStoredEventsFrom({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              (event.payload.status === "interrupted" || event.payload.status === "cancelled"),
          ),
          Stream.runHead,
        );
        if (!holdsAgent) yield* Deferred.succeed(scriptExited, undefined);
        const setup = yield* tracker.stream({ threadId }).pipe(
          Stream.filter((snapshot) => snapshot !== null && snapshot.phase !== "running"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        yield* tracker.awaitWorkspaceRelease(threadId);
        const { thread } = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(
          {
            phase: setup!.phase,
            script: setup!.stages.find((stage) => stage.id === "setup-script")!.status,
            keepsWorktree: thread.worktreePath !== null,
          },
          expected,
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

const launchInExistingTaskFolder = <E>(
  prefix: string,
  run: (folder: {
    readonly projectPath: string;
    readonly api: string;
    readonly branch: string;
    readonly current: (cwd: string) => Effect.Effect<string>;
  }) => Effect.Effect<
    void,
    E,
    ThreadLaunch.ThreadLaunchService | ThreadManagement.ThreadManagementService
  >,
) =>
  withGitRepo(prefix, ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({ operation: "launch-test", cwd: repo, args: ["clone", repo, "api"] });
      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const folders = yield* TaskFolders.TaskFolders;
        const branch = "t3/aaaa1111";
        const plan = yield* folders.plan({ projectId });
        assert(plan !== null);
        const { taskFolder } = yield* folders.create({
          plan,
          branch,
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        const current = (cwd: string) =>
          git.execute({ operation: "launch-test", cwd, args: ["branch", "--show-current"] }).pipe(
            Effect.map(({ stdout }) => stdout.trim()),
            Effect.orDie,
          );
        yield* run({
          projectPath: taskFolder.projectPath,
          api: taskFolder.repositories[0]!.worktreePath,
          branch,
          current,
        });
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

it.live("an existing task folder moves every checkout and its threads to the new branch", () =>
  launchInExistingTaskFolder("launch-existing-folder-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const siblingId = ThreadId.make("thread:api-sibling");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("sibling:create"),
        threadId: siblingId,
        projectId,
        title: "API",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch,
        worktreePath: api,
        createdBy: "user",
        creationSource: "web",
      });
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-folder",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: projectPath, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(projectPath), "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(
        (yield* threads.getThreadProjection(siblingId)).thread.branch,
        "generated-branch",
      );
    }),
  ),
);

it.live("a thread on one checkout of a task folder renames only that checkout", () =>
  launchInExistingTaskFolder("launch-existing-nested-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-nested",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: api, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(yield* current(projectPath), branch);
    }),
  ),
);

it.live("a chosen thread or task title names the branch without asking a model", () =>
  withGitRepo("launch-title-branch-", ({ repo }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const workspace = { type: "worktree", baseRef: "main" } as const;
      const launch = Effect.fnUntraced(function* (name: string, title: string) {
        const launched = yield* launches.launch({
          ...launchInput({
            command: `command:launch:${name}`,
            thread: `thread:${name}`,
            message: "Fix the login redirect",
            workspace,
          }),
          title,
          titleRenamed: true,
        });
        return yield* preparationSettled(launched.threadId);
      });
      const parent = yield* launch("first", "Expired sessions");
      assert.equal(parent.thread.branch, "t3/expired-sessions");
      assert.equal(
        (yield* launch("second", "Expired sessions")).thread.branch,
        "t3/expired-sessions-1",
      );
      // The start of the prompt was not chosen, so the model still names it.
      assert.equal((yield* launch("prompt", "Fix the login")).thread.branch, "generated-branch");

      const delegate = Effect.fnUntraced(function* (name: string, title?: string) {
        const run = parent.runs[0]!;
        const commandId = CommandId.make(`command:delegate:${name}`);
        const { storedEvents } = yield* threads.dispatch({
          type: "delegated_task.request",
          commandId,
          parentThreadId: parent.thread.id,
          parentRunId: run.id,
          parentNodeId: run.rootNodeId!,
          task: "Check how long a session lasts",
          ...(title === undefined ? {} : { title }),
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: workspace,
          createdBy: "agent",
          creationSource: "mcp",
        });
        const child = storedEvents.flatMap(({ event }) =>
          event.type === "run.created" ? [event.payload] : [],
        )[0]!;
        yield* launches.prepareRun({ commandId, threadId: child.threadId, runId: child.id });
        return (yield* preparationSettled(child.threadId)).thread.branch;
      });
      assert.equal(yield* delegate("titled", "Session length"), "t3/session-length");
      assert.equal(yield* delegate("untitled"), "generated-branch-1");
    }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer)),
  ),
);

it.live("a custom generated branch name that is taken gets a free suffix", () =>
  withGitRepo("launch-custom-taken-", ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({
        operation: "launch-test",
        cwd: repo,
        args: ["branch", "generated-branch"],
      });
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        serverSettings: { branchNamingMode: "custom" },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:custom-taken",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        const settled = yield* preparationSettled(launched.threadId);
        assert.equal(settled.runs[0]?.status, "starting");
        assert.equal(settled.thread.branch, "generated-branch-1");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("refuses a new worktree whose explicit branch already exists", () =>
  withGitRepo("launch-branch-exists-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
      const command = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "launch-test", cwd: repo, args });
      yield* command(["branch", "feature/idle"]);
      yield* command(["branch", temporaryBranch]);
      yield* command(["tag", "refs/heads/feature/tagged"]);
      yield* command(["worktree", "add", "-b", "feature/taken", `${tmp}/taken`]);

      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const check = (branch: string, baseRef = "main") =>
          launches
            .checkWorktreeBase({
              projectId,
              workspaceStrategy: { type: "worktree", baseRef, branch },
            })
            .pipe(
              Effect.match({
                onSuccess: () => [branch, "accepted"],
                onFailure: (error) => [branch, error._tag],
              }),
            );
        assert.deepEqual(
          yield* Effect.forEach(
            ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
            (branch) => check(branch),
          ),
          [
            ["feature/idle", "ThreadLaunchBranchExistsError"],
            ["feature/taken", "ThreadLaunchBranchExistsError"],
            [temporaryBranch, "ThreadLaunchBranchExistsError"],
            ["feature/fresh", "accepted"],
            ["feature/tagged", "accepted"],
          ],
        );
        assert.deepEqual(yield* check("feature/taken", ":/initial"), [
          "feature/taken",
          "ThreadLaunchBranchExistsError",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a worktree child of a thread at the root of a plain folder with more than 8 repositories gets a checkout",
  () =>
    withGitRepo("launch-child-many-repos-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: 9 }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: repositories.map((repository) => ({
            path: repository,
            name: path.basename(repository),
          })),
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-many-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            // delegate_task has no way to name repositories, so a parent at the project root
            // must still get a worktree child that holds some of them.
            const exit = yield* Effect.exit(
              launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
            assert.isTrue(Exit.isSuccess(exit), String(exit));
            assert.deepStrictEqual(
              Exit.isSuccess(exit) ? exit.value?.map((repository) => repository.path) : null,
              repositories,
            );
            // A layout command chooses its own checkouts from an empty selection.
            yield* fs.writeFileString(
              path.join(umbrella, "t3.json"),
              JSON.stringify({ worktreeLayout: { create: "true" } }),
            );
            assert.isUndefined(
              yield* launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live(
  "a worktree child of a root thread with more than 8 discovered repositories skips a broken one",
  () =>
    withGitRepo("launch-child-broken-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const count = 9;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: count }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        // Make one auto-discovered nested repository unable to create a worktree.
        yield* fs.writeFileString(path.join(repositories.at(-1)!, ".git", "worktrees"), "");
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-broken-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const taskFolders = yield* TaskFolders.TaskFolders;
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, taskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const childRepositories = yield* launches.childWorktreeRepositories({
              projectId,
              parentWorktreePath: null,
            });
            const launched = yield* launches.launch({
              ...launchInput({
                command: "launch:child-broken",
                thread: "thread:child-broken",
                message: "Start",
                workspace: {
                  type: "worktree",
                  baseRef: "HEAD",
                  // As delegate_task passes them for a parent at the project root.
                  ...(childRepositories === undefined
                    ? {}
                    : { repositories: childRepositories, discoveredOptional: true }),
                },
              }),
              createdBy: "agent",
              creationSource: "mcp",
            });
            const settled = yield* preparationSettled(launched.threadId);
            assert.equal(settled.runs[0]?.status, "starting");
            const worktreePath = settled.thread.worktreePath;
            assert(worktreePath !== null);
            const createdFolder = yield* taskFolders.find(worktreePath);
            assert.lengthOf(createdFolder?.repositories ?? [], count - 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

const worktreeStrategy = { type: "worktree", baseRef: "main" } as const;

const placementFor = (
  overrides: Partial<NonNullable<ThreadLaunch.ThreadLaunchInput["placement"]>> = {},
): NonNullable<ThreadLaunch.ThreadLaunchInput["placement"]> => ({
  decidedBy: { environmentId: EnvironmentId.make("srv-1"), label: "srv-1" },
  environmentId: EnvironmentId.make("dev-hauke"),
  label: "dev-hauke",
  reason: "1 free agent slot",
  candidates: [],
  decidedAt: "2026-11-24T12:00:00.000Z",
  waitingSince: null,
  ...overrides,
});

const noRoom = new PlacementNoRoom({
  environmentId: EnvironmentId.make("dev-hauke"),
  label: "dev-hauke",
  note: "at its limit of 2 agents",
});

// patches/fleet-placement.md: a launch placed where nothing has room waits for room here.
it.live("holds a placed launch's workspace until its machine has room", () =>
  withGitRepo("launch-placement-wait-", ({ repo }) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const room = yield* Deferred.make<void>();
      let plans = 0;
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        decorateTaskFolders: (taskFolders) => ({
          ...taskFolders,
          plan: (input) =>
            Effect.suspend(() => {
              plans += 1;
              return taskFolders.plan(input);
            }),
        }),
        localPlacement: {
          awaitRoom: () =>
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(room))),
        },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const decidedAt = "2026-11-24T12:00:00.000Z";
        const launched = yield* launches.launch({
          ...launchInput({
            command: "command:launch:waiting",
            thread: "thread:launch:waiting",
            message: "Build the feature",
            workspace: worktreeStrategy,
          }),
          placement: placementFor({ reason: "no machine has room", waitingSince: decidedAt }),
        });
        yield* Deferred.await(entered);
        const waiting = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(waiting.runs[0]?.status, "preparing");
        assert.isNull(waiting.thread.worktreePath);
        assert.deepEqual(waiting.thread.placement?.waitingSince, decidedAt);
        // The workspace is routed once room frees up, from folders as they are then.
        assert.equal(plans, 0);

        yield* Deferred.succeed(room, undefined);
        const started = yield* preparationSettled(launched.threadId);
        assert.equal(started.runs[0]?.status, "starting");
        assert.isNotNull(started.thread.worktreePath);
        assert.equal(plans, 1);

        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:launch:waiting:ended"),
          threadId: launched.threadId,
          placementWaitEnded: true,
        });
        const shell = yield* threads.getThreadShell(launched.threadId);
        assert.equal(shell?.placement?.waitingSince, null);
        assert.equal(shell?.placement?.label, "dev-hauke");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("waits when a retried launch, or one into an empty draft, finds no room", () =>
  withGitRepo("launch-placement-retry-", ({ repo }) =>
    Effect.gen(function* () {
      const waiting = yield* Queue.unbounded<ThreadId>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        localPlacement: {
          awaitRoom: (threadId) =>
            Queue.offer(waiting, threadId).pipe(Effect.andThen(Effect.never)),
        },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const decidedAt = "2026-11-24T12:00:00.000Z";
        const input = launchInput({
          command: "command:launch:retried",
          thread: "thread:launch:retried",
          message: "Build the feature",
          workspace: worktreeStrategy,
        });
        // The first attempt created the thread with room, then failed before its message.
        const { initialMessage: _message, ...firstAttempt } = input;
        yield* launches.launch({ ...firstAttempt, placement: placementFor() });
        const retried = yield* launches.launch({
          ...input,
          placement: placementFor({ waitingSince: decidedAt }),
        });
        assert.equal(yield* Queue.take(waiting), retried.threadId);
        assert.equal(
          (yield* threads.getThreadShell(retried.threadId))?.placement?.waitingSince,
          decidedAt,
        );

        const draft = ThreadId.make("thread:launch:draft-waits");
        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("command:create:draft-waits"),
          threadId: draft,
          projectId,
          title: "Draft",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* launches.launch({
          ...launchInput({
            command: "command:launch:draft-waits",
            thread: draft,
            message: "Build the feature",
            workspace: worktreeStrategy,
          }),
          reuseExistingThread: true,
          placement: placementFor({ reason: "no machine has room", waitingSince: decidedAt }),
        });
        assert.equal(yield* Queue.take(waiting), draft);
        assert.equal((yield* threads.getThreadShell(draft))?.placement?.waitingSince, decidedAt);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("replays a retry that arrives while its first attempt is still starting here", () =>
  withGitRepo("launch-placement-replay-", ({ repo }) =>
    Effect.gen(function* () {
      const bounces: Array<boolean | undefined> = [];
      const firstAdmitting = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        localPlacement: {
          // The first attempt holds the last slot; a check while it does finds no room.
          admit: (placement, options) =>
            Effect.gen(function* () {
              bounces.push(options?.bounce);
              if (bounces.length === 1) {
                yield* Deferred.succeed(firstAdmitting, undefined);
                yield* Deferred.await(release);
                return { placement, release: Effect.void };
              }
              if (options?.bounce === true) return yield* noRoom;
              return { placement, release: Effect.void };
            }),
        },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const input = {
          ...launchInput({
            command: "command:launch:answer-lost",
            thread: "thread:launch:answer-lost",
            message: "Build the feature",
            workspace: worktreeStrategy,
          }),
          placement: placementFor(),
          placementBounces: true,
        };
        // Its decider lost the answer to the first attempt and sent the launch again.
        const first = yield* launches.launch(input).pipe(Effect.forkChild);
        yield* Deferred.await(firstAdmitting);
        const retry = yield* launches
          .launch(input)
          .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
        yield* Deferred.succeed(release, undefined);
        const started = yield* Fiber.join(first);
        const retried = yield* Fiber.join(retry);
        assert.isTrue(Exit.isSuccess(retried));
        assert.equal(Exit.isSuccess(retried) ? retried.value.threadId : null, started.threadId);
        assert.deepEqual(bounces, [true, false]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("refuses a delayed attempt of a launch it refused, which started elsewhere", () =>
  withGitRepo("launch-placement-delayed-", ({ repo }) =>
    Effect.gen(function* () {
      let admissions = 0;
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        localPlacement: {
          // Full for the first attempt; a slot frees up before the delayed one arrives.
          admit: (placement, options) =>
            Effect.suspend(() => {
              admissions += 1;
              return admissions === 1 && options?.bounce === true
                ? Effect.fail(noRoom)
                : Effect.succeed({ placement, release: Effect.void });
            }),
        },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const input = {
          ...launchInput({
            command: "command:launch:delayed",
            thread: "thread:launch:delayed",
            message: "Build the feature",
            workspace: worktreeStrategy,
          }),
          placement: placementFor({ decidedAt: "2026-12-06T12:00:00.000Z" }),
          placementBounces: true,
        };
        assert.isTrue(Exit.isFailure(yield* launches.launch(input).pipe(Effect.exit)));
        // The decider started it on another machine; the original request arrives late.
        assert.isTrue(Exit.isFailure(yield* launches.launch(input).pipe(Effect.exit)));
        assert.equal(admissions, 1);
        assert.isNull(yield* threads.getThreadShell(ThreadId.make("thread:launch:delayed")));
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

// patches/workspaces.md: jj and directory projects get managed workspaces, not Git worktrees.
it.live("binds a managed workspace instead of creating a Git worktree", () =>
  withGitRepo("launch-managed-workspace-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const created: Array<ManagedWorkspaces.CreateManagedWorkspaceInput> = [];
      const workspace = `${tmp}/workspaces/build-the-feature`;
      yield* (yield* FileSystem.FileSystem).makeDirectory(workspace, { recursive: true });
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        managedWorkspaces: {
          resolveLaunchStrategy: () =>
            Effect.succeed({ strategy: { type: "workspace", baseRef: "main" }, taskPlan: null }),
          create: (input) =>
            Effect.sync(() => {
              created.push(input);
              return { worktreePath: workspace, backend: "jj" as const };
            }),
        },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:managed-workspace",
            thread: "thread:launch:managed-workspace",
            message: "Build the feature",
            workspace: worktreeStrategy,
          }),
        );
        const projection = yield* preparationSettled(launched.threadId);
        assert.equal(projection.thread.worktreePath, workspace);
        assert.isNull(projection.thread.branch);
        assert.deepEqual(yield* git.listLocalBranchNames(repo), ["main"]);
        assert.lengthOf(created, 1);
        assert.deepInclude(created[0], {
          projectRoot: repo,
          baseRef: "main",
          message: { text: "Build the feature", attachments: [] },
        });
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("provisions a plain folder's task folder from the plan its routing read", () =>
  withGitRepo("launch-plan-once-", ({ repo, git }) =>
    Effect.gen(function* () {
      let plans = 0;
      let creates = 0;
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        decorateTaskFolders: (taskFolders) => ({
          ...taskFolders,
          // The folder's last tracked repository is gone by the time anything reads the plan again.
          plan: () =>
            Effect.succeed(
              plans++ === 0
                ? {
                    projectId,
                    projectRoot: repo,
                    projectIsRepository: false,
                    anchor: repo,
                    repositories: [{ name: "api", path: `${repo}/api` }],
                    trackedRepositories: [`${repo}/api`],
                    laysOutFolder: false,
                  }
                : null,
            ),
          create: () =>
            Effect.suspend(() => {
              creates += 1;
              return Effect.fail(
                new TaskFolderError({ operation: "create", detail: "stop after routing" }),
              );
            }),
        }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:plan-once",
            thread: "thread:launch:plan-once",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main", branch: "feature/plan-once" },
          }),
        );
        const projection = yield* preparationSettled(launched.threadId);
        assert.equal(projection.runs[0]?.status, "failed");
        assert.equal(creates, 1);
        assert.notInclude(yield* git.listLocalBranchNames(repo), "feature/plan-once");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

// patches/worlds.md: no thread in a world runs at the project root.
it.live("gives a local launch in a world project its own thread world", () =>
  withGitRepo("launch-world-", ({ tmp, repo }) =>
    Effect.gen(function* () {
      const world = `${tmp}/worlds/buildlinx/fix-it`;
      yield* (yield* FileSystem.FileSystem).makeDirectory(world, { recursive: true });
      let creates = 0;
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        projectWorld: "buildlinx",
        managedWorkspaces: {
          create: () =>
            Effect.sync(() => {
              creates += 1;
              return { worktreePath: world, backend: "world" as const };
            }),
        },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:world",
            thread: "thread:launch:world",
            message: "Fix it",
          }),
        );
        const projection = yield* preparationSettled(launched.threadId);
        assert.equal(projection.thread.worktreePath, world);
        assert.equal(creates, 1);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

// patches/fleet-placement.md: a delegated task's commit base comes from its parent's machine.
it.live("fetches a base commit another machine names, and refuses one no remote has", () =>
  withGitRepo("launch-commit-base-", ({ tmp, git }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const elsewhere = `${tmp}/elsewhere`;
      const remote = `${tmp}/remote.git`;
      const cwd = `${tmp}/clone`;
      const command = (at: string, args: Array<string>) =>
        git.execute({ operation: "launch-test", cwd: at, args });
      const head = (at: string, revision = "HEAD") =>
        command(at, ["rev-parse", revision]).pipe(Effect.map((result) => result.stdout.trim()));
      yield* fs.makeDirectory(elsewhere);
      yield* command(elsewhere, ["init", "-b", "main"]);
      yield* command(elsewhere, ["config", "user.name", "Test"]);
      yield* command(elsewhere, ["config", "user.email", "test@example.test"]);
      yield* command(elsewhere, ["commit", "--allow-empty", "-m", "initial"]);
      yield* command(tmp, ["init", "--bare", remote]);
      yield* command(elsewhere, ["remote", "add", "origin", remote]);
      yield* command(elsewhere, ["push", "-u", "origin", "main"]);
      yield* command(tmp, ["clone", remote, cwd]);
      // The other machine pushes the parent's commit, and one more, after this clone.
      yield* command(elsewhere, ["commit", "--allow-empty", "-m", "the parent's commit"]);
      yield* command(elsewhere, ["commit", "--allow-empty", "-m", "later"]);
      yield* command(elsewhere, ["push", "origin", "main"]);
      const base = yield* head(elsewhere, "HEAD~1");
      // Only the other machine has this one.
      yield* command(elsewhere, ["commit", "--allow-empty", "-m", "unpushed"]);
      const unpushed = yield* head(elsewhere);

      const fixture = makeLaunchFixture({ workspaceRoot: cwd });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const refused = yield* launches
          .checkWorktreeBase({
            projectId,
            workspaceStrategy: { type: "worktree", baseRef: unpushed, startFromOrigin: true },
          })
          .pipe(Effect.flip);
        assert.instanceOf(refused, ThreadLaunch.ThreadLaunchBaseRefError);

        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:commit-base",
            thread: "thread:launch:commit-base",
            message: "Review it",
            workspace: { type: "worktree", baseRef: base, startFromOrigin: true },
          }),
        );
        const projection = yield* preparationSettled(launched.threadId);
        assert.equal(projection.runs[0]?.status, "starting");
        assert.equal(yield* head(projection.thread.worktreePath!), base);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

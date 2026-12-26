import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { type OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, beforeEach, vi } from "vite-plus/test";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { roomWaitMessageId } from "../orchestration-v2/delegatedTaskRoomWait.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { ThreadSliceMemory } from "../resourceTelemetry/HostPressure.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import { worldThreadKey } from "../world/threadWorldPaths.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { fakeWorldfsDaemon } from "../world/WorldfsClient.testkit.ts";
import * as LocalPlacement from "./LocalPlacement.ts";

const idle: HostResourcesSnapshot = {
  sampledAt: 0,
  cpuUtilization: 0,
  cpuCount: 16,
  availableMemoryBytes: 64 * 1024 ** 3,
  totalMemoryBytes: 64 * 1024 ** 3,
  loadAverage: 0,
};

interface Setup {
  /** Each call to `read` takes the next entry; the last one repeats. `"fail"` dies. */
  readonly resources?: ReadonlyArray<HostResourcesSnapshot | "fail">;
  readonly waitingSince?: string | null;
  /** The size the waiting thread's placement gave it. */
  readonly threadMemoryBytes?: number;
  readonly endWaitFails?: boolean;
  readonly placementAgentLimit?: number | null;
  /** What the agents slice's thread slices hold. */
  readonly slices?: ReadonlyArray<ThreadSliceMemory>;
  /** Stored peer links reported when testing `linkedEnvironments`. */
  readonly peerLinks?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly expiresAt: DateTime.Utc;
  }>;
}

// Each test asks a daemon of its own, or none, never the one this machine may run.
beforeEach(() => {
  vi.stubEnv("WORLDFS_SOCKET", "/nonexistent/worldfs/ctl.sock");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const layerFor = (
  setup: Setup,
  endedWaits: Ref.Ref<number>,
  reads: Ref.Ref<number>,
  hidden: Ref.Ref<ReadonlyArray<ProjectId>>,
  projects: Ref.Ref<ReadonlyArray<unknown>>,
  host: Ref.Ref<HostResourcesSnapshot | undefined>,
  commands: Ref.Ref<ReadonlyArray<OrchestrationV2ServerCommand>>,
) =>
  LocalPlacement.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({
          placementAgentLimit:
            setup.placementAgentLimit === undefined ? 1 : setup.placementAgentLimit,
        }),
        ...(setup.peerLinks === undefined
          ? []
          : [
              Layer.mock(PeerLinks.PeerLinks)({
                disabled: undefined,
                stored: Effect.succeed(setup.peerLinks as never),
              }),
            ]),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("env-here"),
            label: "here",
          } as never),
        }),
        Layer.mock(HostResources.HostResources)({
          threadSlices: Effect.succeed(setup.slices ?? []),
          read: Ref.getAndUpdate(reads, (count) => count + 1).pipe(
            Effect.zip(Ref.get(host)),
            Effect.flatMap(([count, set]) => {
              if (set !== undefined) return Effect.succeed(set);
              const resources = setup.resources ?? [idle];
              const next = resources[Math.min(count, resources.length - 1)];
              return next === "fail" || next === undefined
                ? Effect.die("no host resources")
                : Effect.succeed(next);
            }),
          ),
        }),
        Layer.mock(ProjectService.ProjectService)({
          listPage: () =>
            Ref.get(projects).pipe(
              Effect.map((all) => ({ projects: all, nextCursor: null }) as never),
            ),
          getByWorkspaceRoot: () => Effect.succeedNone,
          create: (input) =>
            Ref.update(hidden, (ids) =>
              input.archived === true ? [...ids, input.projectId] : ids,
            ).pipe(Effect.as({ id: input.projectId } as never)),
        }),
        SourceControlRepositoryService.layer.pipe(
          Layer.provide(
            Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
              resolveLink: () => Effect.undefined,
            }),
          ),
          Layer.provide(GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer))),
          Layer.provide(NodeCrypto.layer),
        ),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        NodeCrypto.layer,
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (threadId) =>
            Effect.succeed({
              activeRunId: `${threadId}-run`,
              placement: {
                waitingSince:
                  setup.waitingSince === undefined
                    ? "2026-11-24T12:00:00.000Z"
                    : setup.waitingSince,
                threadMemoryBytes: setup.threadMemoryBytes,
              },
            } as never),
          dispatch: (command) =>
            setup.endWaitFails === true
              ? Effect.fail("not committed" as never)
              : Ref.update(commands, (all) => [...all, command]).pipe(
                  Effect.andThen(
                    "placementWaitEnded" in command
                      ? Ref.update(endedWaits, (count) => count + 1)
                      : Effect.void,
                  ),
                  Effect.as({} as never),
                ),
        }),
      ),
    ),
    Layer.provideMerge(EffectOutbox.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-local-placement-" })),
    Layer.provideMerge(NodeServices.layer),
  );

const withPlacement = <A, E>(
  setup: Setup,
  body: (
    placement: LocalPlacement.LocalPlacement["Service"],
    state: {
      readonly endedWaits: Ref.Ref<number>;
      readonly reads: Ref.Ref<number>;
      /** Projects placement created hidden. */
      readonly hidden: Ref.Ref<ReadonlyArray<ProjectId>>;
      /** What `listPage` lists. */
      readonly projects: Ref.Ref<ReadonlyArray<unknown>>;
      /** Once set, what every read of the host's resources returns. */
      readonly host: Ref.Ref<HostResourcesSnapshot | undefined>;
      /** Every command placement dispatched. */
      readonly commands: Ref.Ref<ReadonlyArray<OrchestrationV2ServerCommand>>;
    },
  ) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof layerFor>>>,
) =>
  Effect.gen(function* () {
    const endedWaits = yield* Ref.make(0);
    const reads = yield* Ref.make(0);
    const hidden = yield* Ref.make<ReadonlyArray<ProjectId>>([]);
    const projects = yield* Ref.make<ReadonlyArray<unknown>>([]);
    const host = yield* Ref.make<HostResourcesSnapshot | undefined>(undefined);
    const commands = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
    return yield* Effect.gen(function* () {
      return yield* body(yield* LocalPlacement.LocalPlacement, {
        endedWaits,
        reads,
        hidden,
        projects,
        host,
        commands,
      });
    }).pipe(Effect.provide(layerFor(setup, endedWaits, reads, hidden, projects, host, commands)));
  });

const insertRun = (threadId: string, ordinal: number, status: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES (${`${threadId}-run-${ordinal}`}, ${threadId}, ${ordinal}, 'codex', ${status},
        '2026-11-24T12:00:00.000Z', '{}')
    `;
  });

/** A run waiting to start, answering a message with that provenance. */
const queueStart = (
  thread: string,
  message: Record<string, unknown>,
  messageId = `${thread}-message`,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runId = RunId.make(`${thread}-run`);
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES (${runId}, ${thread}, 1, 'codex', 'starting', '2026-12-14T12:00:00.000Z',
        ${JSON.stringify({ userMessageId: messageId })})
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (${messageId}, ${thread}, ${runId}, 'user', 0, '2026-12-14T12:00:00.000Z',
        '2026-12-14T12:00:00.000Z', ${JSON.stringify(message)})
    `;
    yield* (yield* EffectOutbox.EffectOutboxV2).enqueue([
      {
        id: `effect:${thread}`,
        commandId: CommandId.make(`command:${thread}`),
        threadId: ThreadId.make(thread),
        request: { type: "provider-turn.start", runId },
      },
    ]);
    return runId;
  });

const typedMessage = { createdBy: "user", creationSource: "web" };
const wakeMessage = { createdBy: "agent", creationSource: "mcp" };
const bufferedWakeMessage = { createdBy: "agent", creationSource: "provider" };

const memoryFor = (agents: number): HostResourcesSnapshot => ({
  ...idle,
  // An agent is sized at 1.4 GiB at least.
  availableMemoryBytes: Math.round((agents * 1.4 + 0.2) * GiB),
});

it.effect("starts the turn the user typed before an agent's wake, once memory frees", () =>
  withPlacement({}, (placement, { host }) =>
    Effect.gen(function* () {
      yield* Ref.set(host, memoryFor(0));
      const wake = yield* queueStart("thread-wake", wakeMessage);
      yield* TestClock.adjust("1 second");
      // A schedule Hauke made sends its prompt as his, but nobody typed it.
      yield* queueStart("thread-scheduled", { ...typedMessage, scheduledTaskId: "task-1" });
      yield* TestClock.adjust("1 second");
      const typed = yield* queueStart("thread-typed", typedMessage);
      assert.deepEqual(yield* placement.admitStarts, []);
      assert.equal((yield* placement.report()).waiting, 3);
      // Memory for one agent: the typed turn goes first, and its start holds that memory.
      yield* Ref.set(host, memoryFor(1));
      assert.deepEqual(yield* placement.admitStarts, [typed]);
      assert.deepEqual(yield* placement.admitStarts, [typed]);
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const claimed = yield* outbox.claimNext({ workerId: "test", admittedTurnStarts: [typed] });
      assert.equal(Option.getOrUndefined(claimed)?.threadId, "thread-typed");
      // Its agent had time to show what it holds; the next fits by what the host measures.
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(yield* placement.admitStarts, [wake]);
    }),
  ),
);

it.effect("starts a parent told that its task waits before the task itself", () =>
  withPlacement({}, (placement, { host }) =>
    Effect.gen(function* () {
      yield* Ref.set(host, memoryFor(0));
      const task = yield* queueStart("thread-task", wakeMessage);
      yield* TestClock.adjust("1 second");
      const parent = yield* queueStart(
        "thread-parent",
        wakeMessage,
        roomWaitMessageId(ThreadId.make("thread-parent"), task),
      );
      assert.deepEqual(yield* placement.admitStarts, []);
      yield* Ref.set(host, memoryFor(1));
      assert.deepEqual(yield* placement.admitStarts, [parent]);
    }),
  ),
);

it.effect("starts several turns at once where each leaves room for one agent's peak", () =>
  withPlacement({}, (placement, { host }) =>
    Effect.gen(function* () {
      yield* Ref.set(host, {
        ...idle,
        availableMemoryBytes: 17.7 * GiB,
        agents: { running: 1, memoryCurrentBytes: 1 * GiB, threadPeakBytes: 10.7 * GiB },
      });
      yield* insertRun("thread-busy", 1, "running");
      const starts: Array<RunId> = [];
      for (const thread of ["thread-1", "thread-2", "thread-3", "thread-4"]) {
        starts.push(yield* queueStart(thread, wakeMessage));
        yield* TestClock.adjust("1 millis");
      }
      assert.deepEqual(yield* placement.admitStarts, starts.slice(0, 3));
    }),
  ),
);

it.effect("shows a waiting turn why, and starts it anyway on request", () =>
  withPlacement({ waitingSince: null }, (placement, { host, commands }) =>
    Effect.gen(function* () {
      yield* Ref.set(host, memoryFor(0));
      const wake = yield* queueStart("thread-wake", wakeMessage);
      yield* TestClock.adjust("1 second");
      const later = yield* queueStart("thread-later", wakeMessage);
      yield* TestClock.adjust("2 seconds");
      const shown = (yield* Ref.get(commands)).flatMap((command) =>
        command.type === "thread.metadata.update" && command.roomWait != null
          ? [command.roomWait]
          : [],
      );
      // The mock never records it, so every check writes it again.
      assert.deepEqual(
        [...new Set(shown.map(({ runId, label, reason }) => `${runId} ${label} ${reason}`))],
        [
          `${wake} here has 0.2 GiB free for agents, 1.4 per thread`,
          `${later} here 1 ahead in line; has 0.2 GiB free for agents, 1.4 per thread`,
        ],
      );
      yield* placement.startNow(ThreadId.make("thread-wake"));
      assert.deepEqual(yield* placement.admitStarts, [wake]);
      const last = (yield* Ref.get(commands)).at(-1);
      assert.deepEqual(last?.type === "thread.metadata.update" ? last.roomWait : undefined, null);
    }),
  ),
);

it.effect("lets Start anyway on a placed thread start its run without a second wait", () =>
  withPlacement({}, (placement, { host }) =>
    Effect.gen(function* () {
      yield* Ref.set(host, memoryFor(0));
      const threadId = ThreadId.make("thread-placed");
      const waiter = yield* placement.awaitRoom(threadId, 0).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* placement.startNow(threadId);
      yield* Fiber.join(waiter);
      // Its workspace is ready; the same run's agent starts although memory is still short.
      const run = yield* queueStart("thread-placed", typedMessage);
      assert.deepEqual(yield* placement.admitStarts, [run]);
    }),
  ),
);

it.effect("counts a preparing run the room check read, not a waiter that joined after it", () =>
  withPlacement({}, (placement) =>
    Effect.gen(function* () {
      yield* insertRun("thread-starting", 1, "preparing");
      // A waiter whose run is not in the table yet must not cancel out the preparing one.
      const waiter = yield* placement
        .awaitRoom(ThreadId.make("thread-waiting"), 0)
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      const load = yield* placement.report();
      assert.equal(load.launchesInFlight, 1);
      assert.equal(load.waiting, 1);
      yield* Fiber.interrupt(waiter);
    }),
  ),
);

it.effect("lets a thread start when start anyway ended its wait before it registered", () =>
  withPlacement({ waitingSince: null }, (placement) =>
    Effect.gen(function* () {
      yield* insertRun("thread-busy", 1, "running");
      const waiter = yield* placement
        .awaitRoom(ThreadId.make("thread-started"), 0)
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(waiter);
    }),
  ),
);

it.effect("keeps a thread waiting while the end of its wait cannot be recorded", () =>
  withPlacement({ endWaitFails: true }, (placement) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-waiting");
      const waiter = yield* placement.awaitRoom(threadId, 0).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      assert.isUndefined(waiter.pollUnsafe());
      const startNow = yield* placement.startNow(threadId).pipe(Effect.flip);
      assert.equal(startNow._tag, "PlacementError");
      assert.isUndefined(waiter.pollUnsafe());
      yield* Fiber.interrupt(waiter);
    }),
  ),
);

it.effect("keeps checking for room after a load read fails", () =>
  withPlacement({ resources: ["fail", idle] }, (placement, { endedWaits, reads }) =>
    Effect.gen(function* () {
      const waiter = yield* placement
        .awaitRoom(ThreadId.make("thread-waiting"), 0)
        .pipe(Effect.forkChild);
      // The first scheduled check reads nothing and must not end the checks.
      yield* TestClock.adjust("10 seconds");
      assert.isAbove(yield* Ref.get(reads), 1);
      yield* Fiber.join(waiter);
      assert.equal(yield* Ref.get(endedWaits), 1);
    }),
  ),
);

it.effect("reports updating while a release keeps asking, and takes work once it stops", () =>
  withPlacement({}, (placement) =>
    Effect.gen(function* () {
      assert.isFalse((yield* placement.report()).updating);
      yield* placement.drain();
      yield* TestClock.adjust("14 minutes");
      assert.isTrue((yield* placement.report()).updating);
      // Each retry of the waiting release renews the drain.
      yield* placement.drain();
      yield* TestClock.adjust("14 minutes");
      assert.isTrue((yield* placement.report()).updating);
      yield* TestClock.adjust("1 minute");
      assert.isFalse((yield* placement.report()).updating);
    }),
  ),
);

it.effect("takes placed threads again an hour into a drain, while newer releases keep asking", () =>
  withPlacement({}, (placement, { endedWaits }) =>
    Effect.gen(function* () {
      yield* placement.drain();
      const waiter = yield* placement
        .awaitRoom(ThreadId.make("thread-waiting"), 0)
        .pipe(Effect.forkChild);
      // A host whose deploy retries every 2 minutes.
      for (let minute = 2; minute < 60; minute += 2) {
        yield* TestClock.adjust("2 minutes");
        yield* placement.drain();
      }
      assert.isTrue((yield* placement.report()).updating);
      assert.isUndefined(waiter.pollUnsafe());
      yield* TestClock.adjust("2 minutes");
      yield* placement.drain();
      assert.isFalse((yield* placement.report()).updating);
      yield* TestClock.adjust("3 seconds");
      yield* Fiber.join(waiter);
      assert.equal(yield* Ref.get(endedWaits), 1);
      // Retries past the hour leave the host available.
      yield* TestClock.adjust("117 seconds");
      yield* placement.drain();
      assert.isFalse((yield* placement.report()).updating);
      // Once nothing has asked for 15 minutes, the next call starts a new hour.
      yield* TestClock.adjust("15 minutes");
      yield* placement.drain();
      assert.isTrue((yield* placement.report()).updating);
    }),
  ),
);

it.effect("leaves draining to a host that began first, and ends its own drain for it", () =>
  withPlacement({}, (placement) =>
    Effect.gen(function* () {
      yield* placement.drain({ start: false });
      assert.isFalse((yield* placement.report()).updating);
      assert.isUndefined((yield* placement.report()).drainingSince);
      yield* placement.drain();
      const since = (yield* placement.report()).drainingSince;
      assert.isDefined(since);
      // Renewing keeps when it began, which peers compare.
      yield* TestClock.adjust("5 minutes");
      yield* placement.drain();
      assert.equal((yield* placement.report()).drainingSince, since);
      yield* placement.endDrain;
      assert.isFalse((yield* placement.report()).updating);
      assert.isUndefined((yield* placement.report()).drainingSince);
    }),
  ),
);

const GiB = 1024 ** 3;
const insertThread = (
  threadId: string,
  projectId: string,
  parentThreadId: string | null = null,
  delegatedFrom?: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const lineage = JSON.stringify({
      parentThreadId,
      relationshipToParent: parentThreadId === null ? null : "subagent",
      rootThreadId: parentThreadId ?? threadId,
    });
    const delegated =
      delegatedFrom === undefined
        ? ""
        : `,"delegatedFrom":{"environmentId":"env-there","threadId":"${delegatedFrom}","title":"Parent"}`;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
         created_at, updated_at, payload_json)
      VALUES (${threadId}, ${projectId}, 'A thread', 'codex', 'full-access', 'default',
        '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z',
        ${`{"lineage":${lineage}${delegated}}`})
    `;
  });
const sliceOf = (threadId: string, currentGiB: number, peakGiB: number): ThreadSliceMemory => ({
  key: worldThreadKey(ThreadId.make(threadId)).slice("t3-".length),
  currentBytes: currentGiB * GiB,
  peakBytes: peakGiB * GiB,
});

it.effect("learns what a project's threads need from their slices, delegated tasks included", () =>
  withPlacement(
    {
      slices: [
        sliceOf("first", 1, 2),
        sliceOf("first-delegate", 3, 3),
        sliceOf("second", 2, 2),
        sliceOf("third", 1, 6),
        sliceOf("other", 9, 9),
        sliceOf("remote-delegate-1", 1, 1),
        sliceOf("remote-delegate-2", 1, 1),
      ],
    },
    (placement) =>
      Effect.gen(function* () {
        // A peak from before the 14 days counts no more, though the family is sampled again.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO placement_family_peaks (family_thread_id, project_id, peak_bytes, updated_at)
          VALUES ('second', 't3code', ${9 * GiB}, '1969-12-01T00:00:00.000Z')
        `;
        yield* insertThread("first", "t3code");
        yield* insertThread("first-delegate", "t3code", "first");
        yield* insertThread("second", "t3code");
        yield* insertThread("third", "t3code");
        yield* insertThread("other", "notes");
        // Tasks another host delegated count as one family, that host's thread.
        yield* insertThread("remote-delegate-1", "notes", null, "parent-there");
        yield* insertThread("remote-delegate-2", "notes", null, "parent-there");
        yield* TestClock.adjust("1 minute");
        // Families of 4 (with the delegate), 2 and 6 GiB: the 75th percentile is 6.
        assert.equal(yield* placement.projectPeakBytes(ProjectId.make("t3code")), 6 * GiB);
        // Two families, one of them two delegated tasks, are too few to go by.
        assert.isUndefined(yield* placement.projectPeakBytes(ProjectId.make("notes")));
      }),
  ),
);

it.effect("keeps a thread waiting while a release waits for the host", () =>
  withPlacement({}, (placement, { endedWaits }) =>
    Effect.gen(function* () {
      yield* placement.drain();
      const waiter = yield* placement
        .awaitRoom(ThreadId.make("thread-waiting"), 0)
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("10 minutes");
      assert.isUndefined(waiter.pollUnsafe());
      yield* TestClock.adjust("6 minutes");
      yield* Fiber.join(waiter);
      assert.equal(yield* Ref.get(endedWaits), 1);
    }),
  ),
);

it.effect("copies a peer's files only inside the new clone, never into .git", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const root = "/clones/repo";
    assert.equal(LocalPlacement.pathInside(path, root, ".env"), "/clones/repo/.env");
    assert.equal(
      LocalPlacement.pathInside(path, root, "apps/web/.env.local"),
      "/clones/repo/apps/web/.env.local",
    );
    // A folder whose name starts with two dots is still inside.
    assert.equal(
      LocalPlacement.pathInside(path, root, "..cache/.env"),
      "/clones/repo/..cache/.env",
    );
    for (const escape of ["../.env", "/etc/passwd", "apps/../../.env", ".git/config", ".", ""]) {
      assert.isUndefined(LocalPlacement.pathInside(path, root, escape), escape);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

/** A repository with a committed `linked` symlink to a folder outside it. */
const repositoryWithOutsideLink = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "t3-placement-clone-" });
  const source = path.join(scratch, "source");
  const outside = path.join(scratch, "outside");
  yield* fs.makeDirectory(outside);
  yield* fs.makeDirectory(source);
  yield* fs.symlink(outside, path.join(source, "linked"));
  yield* fs.writeFileString(path.join(source, ".env"), "TRACKED=1");
  yield* fs.writeFileString(path.join(source, ".env.Shared"), "TRACKED=1");
  // The repository's own rules can unignore an env file; such a file must never be copied in.
  yield* fs.writeFileString(path.join(source, ".gitignore"), "!.env.unignored\n.env.dev\n");
  const runner = yield* ProcessRunner.ProcessRunner;
  const git = (...args: ReadonlyArray<string>) =>
    runner.run({ command: "git", args: ["-C", source, ...args] }).pipe(
      Effect.orDie,
      Effect.flatMap((result) =>
        result.code === 0 ? Effect.void : Effect.die(`git ${args[0]} failed: ${result.stderr}`),
      ),
    );
  yield* git("init", "-q");
  yield* git("add", "-f", "linked", ".env", ".env.Shared", ".gitignore");
  yield* git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.com",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-qm",
    "init",
  );
  return { source, outside };
}).pipe(Effect.provide(ProcessRunner.layer));

it.effect("refuses a project folder that a symlink in the clone leads outside of it", () =>
  withPlacement({}, (placement) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { source, outside } = yield* repositoryWithOutsideLink;
      const result = yield* placement
        .hydrate({
          repository: "example.com/acme/linked",
          path: "linked",
          remoteUrl: source,
          title: "linked",
          files: [{ path: "nested/.env", contents: Buffer.from("SECRET=1").toString("base64") }],
        })
        .pipe(Effect.flip);
      // Refused before the clone is moved into place, so no later launch reuses it.
      assert.equal(result.message, "example.com/acme/linked has no folder linked.");
      const { baseDir } = yield* ServerConfig.ServerConfig;
      assert.isFalse(
        yield* fs.exists(path.join(baseDir, "placement", "repos", "example.com", "acme", "linked")),
      );
      assert.deepEqual(yield* fs.readDirectory(outside), []);
      assert.isFalse(yield* fs.exists(path.join(outside, "nested")));
    }).pipe(Effect.scoped),
  ),
);

it.effect("does not take a folder that is not a clone of the repository as one", () =>
  withPlacement({}, (placement) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(
        path.join(baseDir, "placement", "repos", "example.com", "acme", "app"),
        {
          recursive: true,
        },
      );
      const result = yield* placement
        .hydrate({
          repository: "example.com/acme/app",
          path: "",
          remoteUrl: "https://example.com/acme/app.git",
          title: "app",
          files: [],
        })
        .pipe(Effect.flip);
      assert.equal(
        result.message,
        "This machine's folder for example.com/acme/app is not a clone of it.",
      );
    }),
  ),
);

it.effect("does not take a linked worktree, whose git folder is elsewhere, as a clone", () =>
  withPlacement({}, (placement) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { source } = yield* repositoryWithOutsideLink;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const remoteUrl = "https://example.com/acme/worktree.git";
      const repoRoot = path.join(baseDir, "placement", "repos", "example.com", "acme", "worktree");
      const runner = yield* ProcessRunner.ProcessRunner;
      const git = (...args: ReadonlyArray<string>) =>
        runner.run({ command: "git", args: ["-C", source, ...args] }).pipe(
          Effect.orDie,
          Effect.flatMap((result) =>
            result.code === 0 ? Effect.void : Effect.die(`git ${args[0]} failed: ${result.stderr}`),
          ),
        );
      yield* git("remote", "add", "origin", remoteUrl);
      yield* git("worktree", "add", "-q", "--detach", repoRoot);
      const result = yield* placement
        .hydrate({
          repository: "example.com/acme/worktree",
          path: "",
          remoteUrl,
          title: "w",
          files: [],
        })
        .pipe(Effect.flip);
      assert.equal(
        result.message,
        "This machine's folder for example.com/acme/worktree is not a clone of it.",
      );
    }).pipe(Effect.scoped, Effect.provide(ProcessRunner.layer)),
  ),
);

it.effect("does not take a folder whose .git is a symlink to another repository", () =>
  withPlacement({}, (placement) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { source } = yield* repositoryWithOutsideLink;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const remoteUrl = "https://example.com/acme/linkedgit.git";
      const runner = yield* ProcessRunner.ProcessRunner;
      const git = (...args: ReadonlyArray<string>) =>
        runner.run({ command: "git", args }).pipe(
          Effect.orDie,
          Effect.flatMap((result) =>
            result.code === 0 ? Effect.void : Effect.die(`git ${args[0]} failed: ${result.stderr}`),
          ),
        );
      yield* git("-C", source, "remote", "add", "origin", remoteUrl);
      const repoRoot = path.join(baseDir, "placement", "repos", "example.com", "acme", "linkedgit");
      yield* fs.makeDirectory(repoRoot, { recursive: true });
      yield* fs.symlink(path.join(source, ".git"), path.join(repoRoot, ".git"));
      const result = yield* placement
        .hydrate({
          repository: "example.com/acme/linkedgit",
          path: "",
          remoteUrl,
          title: "l",
          files: [],
        })
        .pipe(Effect.flip);
      assert.equal(
        result.message,
        "This machine's folder for example.com/acme/linkedgit is not a clone of it.",
      );
    }).pipe(Effect.scoped, Effect.provide(ProcessRunner.layer)),
  ),
);

it.effect("copies only new, ignored env files into a clone, never over its tracked files", () =>
  withPlacement({}, (placement) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // Only the clone's own rules decide what is ignored, not this machine's global ones, which
      // here ignore `.env.local` and could stop doing so later.
      const globalGit = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-global-" });
      yield* fs.writeFileString(path.join(globalGit, "ignore"), ".env.local\n");
      yield* fs.writeFileString(
        path.join(globalGit, "config"),
        `[core]\n\texcludesFile = ${path.join(globalGit, "ignore")}\n`,
      );
      vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(globalGit, "config"));
      vi.stubEnv("XDG_CONFIG_HOME", yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-xdg-" }));
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      const { source } = yield* repositoryWithOutsideLink;
      const file = (name: string, text: string) => ({
        path: name,
        contents: Buffer.from(text).toString("base64"),
      });
      yield* placement.hydrate({
        repository: "example.com/acme/tracked",
        path: "",
        remoteUrl: source,
        title: "tracked",
        files: [
          file(".env", "FROM_PEER=1"),
          file(".env.local", "LOCAL=1"),
          // Ignored by this branch's .gitignore, which another branch may not have.
          file(".env.dev", "DEV=1"),
          file(".env.unignored", "WOULD_BE_COMMITTED=1"),
          // As an exclude rule, the line break would unignore the .env.local copied before it.
          file("nested/.env.x\n!/.env.local", "SPLIT=1"),
          file("notes.txt", "not an env file"),
        ],
      });
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const clone = path.join(baseDir, "placement", "repos", "example.com", "acme", "tracked");
      assert.equal(yield* fs.readFileString(path.join(clone, ".env")), "TRACKED=1");
      assert.equal(yield* fs.readFileString(path.join(clone, ".env.local")), "LOCAL=1");
      assert.isFalse(yield* fs.exists(path.join(clone, "notes.txt")));
      assert.isFalse(yield* fs.exists(path.join(clone, ".env.unignored")));
      // What was copied stays out of `git add -A`, which checkpoints use.
      const status = yield* ProcessRunner.ProcessRunner.pipe(
        Effect.flatMap((runner) =>
          runner.run({
            command: "git",
            args: ["-C", clone, "status", "--porcelain", "--ignored=no"],
          }),
        ),
        Effect.provide(ProcessRunner.layer),
        Effect.orDie,
      );
      assert.isFalse(status.timedOut);
      assert.equal(status.code, 0);
      assert.equal(status.stdout.trim(), "");
      // Windows has no owner, group and other bits to check.
      if (HostProcess.Platform.defaultValue() !== "win32") {
        const copied = yield* fs.stat(path.join(clone, ".env.local"));
        assert.equal(copied.mode & 0o777, 0o600);
      }
      const excluded = yield* fs.readFileString(path.join(clone, ".git", "info", "exclude"));
      assert.include(excluded, "/.env.local\n");
      assert.include(excluded, "/.env.dev\n");
      assert.equal(yield* fs.readFileString(path.join(clone, ".env.dev")), "DEV=1");
      // A tracked path missing from a reused clone stays the repository's, never the peer's copy:
      // `.env` is gone from disk, and `.env.Shared` from the index too, tracked only in HEAD.
      yield* fs.remove(path.join(clone, ".env"));
      yield* ProcessRunner.ProcessRunner.pipe(
        Effect.flatMap((runner) =>
          runner.run({
            command: "git",
            args: ["-C", clone, "rm", "-q", "--cached", ".env.Shared"],
          }),
        ),
        Effect.provide(ProcessRunner.layer),
        Effect.orDie,
        Effect.flatMap((result) =>
          result.code === 0 ? Effect.void : Effect.die(`git rm failed: ${result.stderr}`),
        ),
      );
      yield* fs.remove(path.join(clone, ".env.Shared"));
      yield* placement.hydrate({
        repository: "example.com/acme/tracked",
        path: "",
        remoteUrl: source,
        title: "tracked",
        // On a case-insensitive checkout `.env.shared` would land on tracked `.env.Shared`.
        files: [file(".env", "FROM_PEER=1"), file(".env.shared", "FROM_PEER=1")],
      });
      assert.isFalse(yield* fs.exists(path.join(clone, ".env")));
      assert.isFalse(yield* fs.exists(path.join(clone, ".env.shared")));
    }).pipe(Effect.scoped),
  ),
);

it.effect("clones as a hidden project that borrows the objects of the mirror worldfs names", () =>
  withPlacement({}, (placement, { hidden }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runner = yield* ProcessRunner.ProcessRunner;
      const { source } = yield* repositoryWithOutsideLink;
      // Not /var/lib/worlds: the cache is wherever the daemon serves it from.
      const cache = yield* fs.makeTempDirectoryScoped({ prefix: "t3-worlds-cache-" });
      const mirror = path.join(cache, "w", "mirrors", "example.com", "acme", "mirrored.git");
      const mirrored = yield* runner
        .run({ command: "git", args: ["clone", "-q", "--bare", source, mirror] })
        .pipe(Effect.orDie);
      assert.equal(mirrored.code, 0);
      yield* fs.writeFileString(
        path.join(cache, "w", "catalog.json"),
        JSON.stringify({ repos: [{ name: "example.com/acme/mirrored", mirror }] }),
      );
      vi.stubEnv("WORLDFS_SOCKET", yield* fakeWorldfsDaemon({ ok: true, cache }));
      const { projectId } = yield* placement.hydrate({
        repository: "example.com/acme/mirrored",
        path: "",
        remoteUrl: source,
        title: "mirrored",
        files: [],
      });
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const clone = path.join(baseDir, "placement", "repos", "example.com", "acme", "mirrored");
      const alternates = yield* fs.readFileString(
        path.join(clone, ".git", "objects", "info", "alternates"),
      );
      assert.equal(alternates.trim(), path.join(mirror, "objects"));
      assert.deepEqual(yield* Ref.get(hidden), [projectId]);
    }).pipe(Effect.scoped, Effect.provide(ProcessRunner.layer)),
  ),
);

it.effect("starts threads in a hidden clone, until its files are removed for room", () =>
  withPlacement({}, (placement, { projects }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const clone = path.join(baseDir, "placement", "repos", "example.com", "acme", "app");
      yield* fs.makeDirectory(clone, { recursive: true });
      const project = (id: string, workspaceRoot: string) => ({
        id,
        workspaceRoot,
        archivedAt: "2026-11-24T12:00:00.000Z",
        world: null,
        repositoryIdentity: { canonicalKey: "example.com/acme/app", rootPath: workspaceRoot },
      });
      // Archived by its user, it stays out of placement; archived by placement, it is the cache.
      yield* Ref.set(projects, [project("archived", "/home/u/app"), project("cached", clone)]);
      const match = { kind: "repo", repository: "example.com/acme/app", path: "" } as const;
      assert.equal((yield* placement.report(match)).projectId, "cached");
      yield* fs.remove(clone, { recursive: true });
      assert.isNull((yield* placement.report(match)).projectId);
    }),
  ),
);

it.effect("admits a placed thread by the size its decider gave it, when smaller", () =>
  withPlacement(
    {
      placementAgentLimit: null,
      resources: [
        {
          ...idle,
          agents: {
            running: 1,
            memoryCurrentBytes: 1.1 * GiB,
            memoryMaxBytes: 5 * GiB,
            threadPeakBytes: 4.5 * GiB,
          },
        },
      ],
    },
    (placement) =>
      Effect.gen(function* () {
        yield* insertRun("thread-busy", 1, "running");
        const placed = {
          decidedBy: { environmentId: EnvironmentId.make("srv-2"), label: "srv-2" },
          environmentId: EnvironmentId.make("env-here"),
          label: "here",
          reason: "1 free agent slot",
          candidates: [],
          decidedAt: "2026-12-07T12:00:00.000Z",
          waitingSince: null,
        };
        const refused = yield* placement.admit(placed, { bounce: true }).pipe(Effect.flip);
        assert.equal(refused.note, "has 3.9 GiB free for agents, 4.5 per thread");
        const admitted = yield* placement.admit(
          { ...placed, threadMemoryBytes: 1.5 * GiB },
          { bounce: true },
        );
        assert.isNull(admitted.placement.waitingSince);
        yield* admitted.release;
      }),
  ),
);

it.effect("starts a waiting thread once there is room for the size its placement gave it", () =>
  withPlacement(
    {
      threadMemoryBytes: 1.5 * GiB,
      resources: [
        {
          ...idle,
          agents: {
            running: 1,
            memoryCurrentBytes: 1.1 * GiB,
            memoryMaxBytes: 5 * GiB,
            threadPeakBytes: 4.5 * GiB,
          },
        },
      ],
    },
    (placement, { endedWaits }) =>
      Effect.gen(function* () {
        const waiter = yield* placement
          .awaitRoom(ThreadId.make("thread-waiting"), 0)
          .pipe(Effect.forkChild);
        yield* TestClock.adjust("3 seconds");
        yield* Fiber.join(waiter);
        assert.equal(yield* Ref.get(endedWaits), 1);
      }),
  ),
);

const budgetOutgrownByIdleWorld = (running: number): HostResourcesSnapshot => ({
  ...idle,
  availableMemoryBytes: 6.2 * GiB,
  agents: {
    running,
    memoryCurrentBytes: 192_237_568,
    budget: { limitBytes: 8_053_063_680, usedBytes: 95_576_064 },
    threadPeakBytes: 7_980_040_192,
  },
});

it.effect("starts one turn on an idle host its heaviest world outgrew, and holds the next", () =>
  withPlacement({}, (placement, { host }) =>
    Effect.gen(function* () {
      yield* Ref.set(host, budgetOutgrownByIdleWorld(0));
      const first = yield* queueStart("thread-first", typedMessage);
      yield* TestClock.adjust("1 second");
      yield* queueStart("thread-second", typedMessage);
      assert.deepEqual(yield* placement.admitStarts, [first]);
      assert.equal((yield* placement.report()).waiting, 1);
    }),
  ),
);

// Tower on 24 Dec: no turn ran, one idle session's process lived on, and six starts waited for good.
const towerWithIdleSession: HostResourcesSnapshot = {
  ...idle,
  availableMemoryBytes: 6.9 * GiB,
  agents: { running: 1, memoryCurrentBytes: 458_702_848, threadPeakBytes: 8_037_322_752 },
};

it.effect("starts work beside an idle session, whose finished wake needs no room", () =>
  withPlacement({}, (placement, { host }) =>
    Effect.gen(function* () {
      yield* Ref.set(host, towerWithIdleSession);
      const heavy = yield* queueStart("thread-heavy", wakeMessage);
      assert.deepEqual(yield* placement.admitStarts, [heavy]);
      // Admitted here, it is no longer a turn that could move.
      assert.deepEqual((yield* placement.waitingTurns).starts, []);
      const next = yield* queueStart("thread-next", wakeMessage);
      const buffered = yield* queueStart("thread-idle", bufferedWakeMessage);
      const memoryPressure = { someAvg10: 30, someAvg60: 30 };
      yield* Ref.set(host, { ...towerWithIdleSession, memoryPressure });
      assert.deepEqual(yield* placement.admitStarts, [heavy]);
      yield* Ref.set(host, towerWithIdleSession);
      assert.deepEqual(yield* placement.admitStarts, [heavy, buffered]);
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      for (const admitted of [heavy, buffered]) {
        yield* outbox.claimNext({ workerId: "test", admittedTurnStarts: [admitted] });
      }
      // The burst still waits: an agent runs now.
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(yield* placement.admitStarts, []);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        UPDATE orchestration_v2_projection_runs SET status = 'completed'
        WHERE run_id IN (${heavy}, ${buffered})
      `;
      assert.deepEqual(yield* placement.admitStarts, [next]);
    }),
  ),
);

it.effect("takes a turn from another host into the slot beside an idle session, as its own", () =>
  withPlacement({ placementAgentLimit: null }, (placement, { host }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* Ref.set(host, towerWithIdleSession);
      const project = ProjectId.make("project");
      const offered = sql`
        INSERT INTO capsule_moves (move_id, role, thread_id, peer_environment_id, peer_label,
          root, world, state, detail_json, error, created_at, updated_at)
        VALUES ('arriving', 'target', 'thread-arriving', 'env-there', 'there', '/worlds/arriving',
          'schnau', 'offered', '{"trigger":"waiting"}', NULL,
          '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z')
      `.pipe(Effect.orDie, Effect.asVoid);
      assert.isNull(yield* placement.admitArrival(project, offered));
      // One slot: neither a second arrival nor a turn sent here meanwhile gets it too.
      assert.isNotNull(yield* placement.admitArrival(project, Effect.die("it was admitted")));
      yield* queueStart("thread-here", wakeMessage);
      assert.deepEqual(yield* placement.admitStarts, []);
      yield* insertRun("thread-arriving", 1, "queued");
      yield* placement.startArrival(ThreadId.make("thread-arriving"), "arriving");
      assert.deepEqual(yield* placement.admittedStarts, [RunId.make("thread-arriving-run-1")]);
    }),
  ),
);

it.effect("takes no room from a turn here for one that arrives over an hour late", () =>
  withPlacement({ placementAgentLimit: null }, (placement, { host }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* Ref.set(host, towerWithIdleSession);
      const project = ProjectId.make("project");
      const offered = sql`
        INSERT INTO capsule_moves (move_id, role, thread_id, peer_environment_id, peer_label,
          root, world, state, detail_json, error, created_at, updated_at)
        VALUES ('arriving', 'target', 'thread-arriving', 'env-there', 'there', '/worlds/arriving',
          'schnau', 'offered', '{"trigger":"waiting"}', NULL,
          '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z')
      `.pipe(Effect.orDie, Effect.asVoid);
      assert.isNull(yield* placement.admitArrival(project, offered));
      yield* queueStart("thread-here", wakeMessage);
      assert.deepEqual(yield* placement.admitStarts, []);
      yield* insertRun("thread-arriving", 1, "queued");
      const arrives = placement.startArrival(ThreadId.make("thread-arriving"), "arriving");
      // The source was away for over an hour, so the turn here got the slot meanwhile.
      yield* TestClock.adjust("2 hours");
      const here = yield* placement.admitStarts;
      assert.deepEqual(here, [RunId.make("thread-here-run")]);
      yield* arrives;
      assert.deepEqual(yield* placement.admittedStarts, here);
    }),
  ),
);

it.effect("starts work while the only running turn waits for the user", () =>
  withPlacement({}, (placement, { host }) =>
    Effect.gen(function* () {
      yield* Ref.set(host, towerWithIdleSession);
      yield* insertRun("thread-asks", 1, "running");
      const start = yield* queueStart("thread-heavy", wakeMessage);
      assert.deepEqual(yield* placement.admitStarts, []);
      const sql = yield* SqlClient.SqlClient;
      const ask = (type: "live" | "message") => sql`
        INSERT INTO orchestration_v2_projection_runtime_requests
          (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES (${type}, 'thread-asks', 'node', 'user_input', 'pending',
          '2026-12-14T12:00:00.000Z', ${JSON.stringify({ responseCapability: { type } })})
      `;
      yield* ask("message");
      assert.deepEqual(yield* placement.admitStarts, []);
      yield* ask("live");
      assert.deepEqual(yield* placement.admitStarts, [start]);
    }),
  ),
);

it.effect("sizes a turn beside a running agent by its own family's peak, not the host's", () =>
  withPlacement({}, (placement, { host }) =>
    Effect.gen(function* () {
      yield* Ref.set(host, budgetOutgrownByIdleWorld(1));
      yield* insertRun("thread-busy", 1, "running");
      yield* queueStart("thread-unsized", wakeMessage);
      assert.deepEqual(yield* placement.admitStarts, []);
      yield* insertThread("thread-parent", "project");
      yield* insertThread("thread-task", "project", "thread-parent");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO placement_family_peaks (family_thread_id, project_id, peak_bytes, updated_at)
        VALUES ('thread-parent', 'project', ${Math.round(2.79 * GiB)}, '1970-01-01T00:00:00.000Z')
      `;
      const sized = yield* queueStart("thread-task", typedMessage);
      assert.deepEqual(yield* placement.admitStarts, [sized]);
    }),
  ),
);

it.effect("sizes a turn with no family peak by its project's", () =>
  withPlacement({}, (placement, { host }) =>
    Effect.gen(function* () {
      yield* Ref.set(host, budgetOutgrownByIdleWorld(1));
      yield* insertRun("thread-busy", 1, "running");
      yield* insertThread("thread-new", "light");
      const sql = yield* SqlClient.SqlClient;
      for (const family of ["light-1", "light-2", "light-3"]) {
        yield* sql`
          INSERT INTO placement_family_peaks (family_thread_id, project_id, peak_bytes, updated_at)
          VALUES (${family}, 'light', ${2 * GiB}, '1970-01-01T00:00:00.000Z')
        `;
      }
      const start = yield* queueStart("thread-new", typedMessage);
      assert.deepEqual(yield* placement.admitStarts, [start]);
    }),
  ),
);

const setMoving = (threadId: string, moving: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.move', json(${moving ? '{"state":"moving"}' : "null"}))
      WHERE thread_id = ${threadId}
    `;
  });

it.effect("counts a turn on its way here against this host's room until it arrives", () =>
  withPlacement({}, (placement) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const [moveId, state, trigger] of [
        ["arriving", "unpacking", "waiting"],
        ["arrived", "active", "waiting"],
        ["idle-thread", "unpacking", "rebalance"],
      ] as const) {
        yield* sql`
          INSERT INTO capsule_moves (move_id, role, thread_id, peer_environment_id, peer_label,
            root, world, state, detail_json, error, created_at, updated_at)
          VALUES (${moveId}, 'target', ${moveId}, 'env-there', 'there', ${`/worlds/${moveId}`},
            'schnau', ${state}, json_object('trigger', ${trigger}), NULL,
            '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z')
        `;
      }
      assert.equal((yield* placement.report()).launchesInFlight, 1);
      // Its source went away for good.
      yield* TestClock.adjust("2 hours");
      assert.equal((yield* placement.report()).launchesInFlight, 0);
    }),
  ),
);

it.effect(
  "keeps a moving thread's turn in line, but lets no worker start it until the move ends",
  () =>
    withPlacement({}, (placement, { host }) =>
      Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* Ref.set(host, memoryFor(0));
        yield* insertThread("thread-moving", "project");
        const first = yield* queueStart("thread-moving", typedMessage);
        yield* TestClock.adjust("1 second");
        yield* queueStart("thread-later", typedMessage);
        yield* setMoving("thread-moving", true);
        assert.deepEqual(yield* placement.admitStarts, []);
        assert.equal((yield* placement.report()).runningAgents, 0);

        // The room that opens is the moving thread's, which gives up its move; the later turn waits.
        yield* Ref.set(host, memoryFor(1));
        const claim = placement.admitStarts.pipe(
          Effect.flatMap((admittedTurnStarts) =>
            outbox.claimNext({ workerId: "test", admittedTurnStarts }),
          ),
        );
        assert.isTrue(Option.isNone(yield* claim));
        yield* TestClock.adjust("1 minute");
        assert.deepEqual(yield* placement.admittedStarts, [first]);
        yield* setMoving("thread-moving", false);
        assert.equal(Option.getOrUndefined(yield* claim)?.threadId, "thread-moving");
      }),
    ),
);

it.effect("tells which waiting turns sit in front of a wake their process holds", () =>
  withPlacement({}, () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* queueStart("thread-plain", typedMessage);
      yield* queueStart("thread-wake", bufferedWakeMessage);
      yield* queueStart("thread-before-wake", typedMessage);
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('queued-wake', 'thread-before-wake', 2, 'claude', 'queued',
          '2026-12-14T12:00:01.000Z', '{"userMessageId":"queued-wake-message"}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('queued-wake-message', 'thread-before-wake', 'queued-wake', 'user', 0,
          '2026-12-14T12:00:01.000Z', '2026-12-14T12:00:01.000Z',
          ${JSON.stringify(bufferedWakeMessage)})
      `;
      const holding = Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        return (yield* outbox.waitingTurnStarts)
          .filter((start) => start.holdsWake)
          .map((start) => String(start.threadId))
          .toSorted();
      });
      assert.deepEqual(yield* holding, ["thread-before-wake", "thread-wake"]);
      yield* sql`
        UPDATE orchestration_v2_projection_runs SET status = 'cancelled'
        WHERE run_id = 'queued-wake'
      `;
      assert.deepEqual(yield* holding, ["thread-wake"]);
    }),
  ),
);

it.effect("lets one placed thread prepare on an idle host its heaviest world outgrew", () =>
  withPlacement(
    { resources: [budgetOutgrownByIdleWorld(0)], placementAgentLimit: null },
    (placement, { endedWaits }) =>
      Effect.gen(function* () {
        yield* insertRun("thread-first", 1, "preparing");
        yield* insertRun("thread-second", 1, "preparing");
        const first = yield* placement
          .awaitRoom(ThreadId.make("thread-first"), 0)
          .pipe(Effect.forkChild);
        const second = yield* placement
          .awaitRoom(ThreadId.make("thread-second"), 1)
          .pipe(Effect.forkChild);
        yield* TestClock.adjust("3 seconds");
        assert.equal(yield* Ref.get(endedWaits), 1);
        yield* Fiber.join(first);
        assert.isUndefined(second.pollUnsafe());
        yield* Fiber.interrupt(second);
      }),
  ),
);

it.effect("refuses a placed launch without room when its decider can try another machine", () =>
  withPlacement({}, (placement) =>
    Effect.gen(function* () {
      // The host's one agent slot is taken.
      yield* insertRun("thread-busy", 1, "running");
      const placed = {
        decidedBy: { environmentId: EnvironmentId.make("srv-2"), label: "srv-2" },
        environmentId: EnvironmentId.make("env-here"),
        label: "here",
        reason: "2 free agent slots",
        candidates: [],
        decidedAt: "2026-12-04T12:00:00.000Z",
        waitingSince: null,
      };
      const refused = yield* placement.admit(placed, { bounce: true }).pipe(Effect.flip);
      assert.deepInclude(refused, {
        _tag: "PlacementNoRoom",
        label: "here",
        note: "at its limit of 1 agents",
      });
      // A decider from before bouncing gets the old answer, with the cause as the reason.
      const waits = yield* placement.admit(placed);
      assert.equal(waits.placement.reason, "here at its limit of 1 agents");
      assert.isNotNull(waits.placement.waitingSince);
      // A forced-local launch that must wait keeps why peers were skipped beside why it waits.
      const localWait = yield* placement.admit({
        ...placed,
        reason: "stays here: it branches from a local commit",
      });
      assert.equal(
        localWait.placement.reason,
        "stays here: it branches from a local commit; here at its limit of 1 agents",
      );
      assert.isNotNull(localWait.placement.waitingSince);
      // A launch that waits because no machine had room is never refused.
      const waiting = { ...placed, waitingSince: "2026-12-04T12:00:00.000Z" };
      assert.deepEqual((yield* placement.admit(waiting, { bounce: true })).placement, waiting);
    }),
  ),
);

it.effect("reports active linked environments and omits expired ones", () =>
  withPlacement(
    {
      peerLinks: [
        {
          environmentId: EnvironmentId.make("env-live"),
          expiresAt: DateTime.makeUnsafe("2100-01-01T00:00:00.000Z"),
        },
        {
          environmentId: EnvironmentId.make("env-expired"),
          expiresAt: DateTime.makeUnsafe(0),
        },
      ],
    },
    (placement) =>
      Effect.gen(function* () {
        const report = yield* placement.report();
        assert.deepEqual(report.linkedEnvironments, [EnvironmentId.make("env-live")]);
      }),
  ),
);

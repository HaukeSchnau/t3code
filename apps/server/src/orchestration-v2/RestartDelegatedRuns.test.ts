import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as GitManager from "../git/GitManager.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { WorldThreadHooks } from "../world/WorldThreadHooks.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };
const projectId = ProjectId.make("project:restart-delegated-runs");
// Tasks another environment delegated here, as a linked T3's delegate_task creates them.
const linkOrigin = { sessionId: "session:orchestrator-link", label: "T3 Code · orchestrator" };
const delegatedFrom = {
  environmentId: EnvironmentId.make("environment:orchestrator"),
  threadId: ThreadId.make("thread:orchestrator"),
  title: "Orchestrator",
};
const taskThreadIds = [1, 2, 3].map((n) => ThreadId.make(`thread:delegated-task-${n}`));

/** A provider whose turns run until the server stops them. */
const makeAdapter = (cwd: string): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: (session) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
      return {
        instanceId,
        driver,
        providerSessionId: session.providerSessionId,
        providerSession: {
          id: session.providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd,
          model: modelSelection.model,
          capabilities: ClaudeProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.fromQueue(events),
        ensureThread: ({ threadId }) =>
          Effect.succeed({
            id: ProviderThreadId.make(`provider-thread:${threadId}`),
            driver,
            providerInstanceId: instanceId,
            providerSessionId: session.providerSessionId,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          }),
        resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
        startTurn: (turn) =>
          Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: {
              id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: null,
              ordinal: turn.providerTurnOrdinal,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          }).pipe(Effect.asVoid),
        steerTurn: () => Effect.die("unused"),
        interruptTurn: () => Effect.void,
        respondToRuntimeRequest: () => Effect.die("unused"),
        readThreadSnapshot: () => Effect.die("unused"),
        rollbackThread: () => Effect.die("unused"),
        forkThread: () => Effect.die("unused"),
      };
    }),
});

class SettlementWorker extends Context.Service<
  SettlementWorker,
  Effect.Success<typeof ThreadSettlementService.make>
>()("t3/orchestration-v2/RestartDelegatedRuns.test/SettlementWorker") {}

it.effect("a release restart continues every delegated task it cut and settles none", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("restart-delegated-runs");
    const database = SqlitePersistence.layerMemory;
    const settings = ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true });
    const candidateReads = yield* Queue.unbounded<void>();
    const projections = ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provide(database),
    );
    const runtime = ProviderReplayHarness.layerWithRegistry(
      { name: "restart-delegated-runs" },
      ProviderAdapterRegistry.layerSingle(makeAdapter(cwd)),
      { databaseLayer: database, runEffectWorker: false, continueThreadsAfterServerUpdate: true },
    );
    const recovery = ProviderRuntimeRecovery.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          runtime,
          projections,
          database,
          settings,
          IdAllocator.layer,
          Layer.mock(WorldThreadHooks)({}),
        ),
      ),
    );
    // The server's settlement worker, with what it reads besides the threads left out.
    const settlement = Layer.effect(SettlementWorker, ThreadSettlementService.make).pipe(
      Layer.provide(
        Layer.mergeAll(
          runtime,
          Layer.effect(
            ProjectionStore.ProjectionStoreV2,
            Effect.map(ProjectionStore.ProjectionStoreV2, (store) => ({
              ...store,
              getSettlementCandidates: (threadId?: ThreadId) =>
                store
                  .getSettlementCandidates(threadId)
                  .pipe(Effect.tap(() => Queue.offer(candidateReads, undefined))),
            })),
          ).pipe(Layer.provide(projections)),
          PendingSettleScripts.layer.pipe(Layer.provide(database)),
          settings,
          Layer.mock(ProjectStore.ProjectStoreV2)({
            listShells: () => Effect.succeed([]),
            getShell: () => Effect.succeedNone,
          }),
          Layer.mock(GitManager.GitManager)({}),
          Layer.mock(PullRequestService.PullRequestService)({
            subscribeMerges: Effect.succeed(Stream.never),
            subscribeRefreshes: Stream.never,
            pollsChecks: () => false,
          }),
          Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
          Layer.mock(TerminalManager.TerminalManager)({
            hasActiveSubprocess: () => Effect.succeed(false),
            closeOnSettle: () => Effect.void,
          }),
          Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => crypto.getRandomValues(new Uint8Array(size))),
          ),
          FileSystem.layerNoop({}),
          Path.layer,
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const runEffects = Effect.gen(function* () {
        for (let attempt = 0; attempt < 5; attempt++) {
          yield* worker.drain();
          yield* TestClock.adjust("1 second");
        }
      });

      for (const threadId of taskThreadIds) {
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${threadId}`),
          threadId,
          projectId,
          title: `Task ${threadId}`,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "agent",
          creationSource: "mcp",
          linkOrigin,
          delegatedFrom,
        });
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(threadId)).thread.delegatedFrom,
          delegatedFrom,
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`start:${threadId}`),
          threadId,
          messageId: MessageId.make(`message:${threadId}`),
          text: "Do the task",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "mcp",
        });
      }
      yield* runEffects;
      const cut = new Map<ThreadId, string>();
      for (const threadId of taskThreadIds) {
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(projection.runs[0]?.status, "running");
        cut.set(threadId, projection.runs[0]!.id);
      }

      // The release restarts T3 while the tasks run: the old server's shutdown, then the new
      // server's recovery, its settlement sweep, and its effect worker (serverRuntimeStartup.ts).
      const providerRuntimeRecovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      yield* providerRuntimeRecovery.prepareForShutdown.pipe(
        Effect.ensuring(providerSessions.shutdown),
      );
      yield* providerRuntimeRecovery.reconcile("shutdown");
      yield* providerRuntimeRecovery.recover;
      const settlementWorker = yield* SettlementWorker;
      yield* settlementWorker.start();
      yield* Queue.take(candidateReads);
      yield* settlementWorker.drain;
      yield* runEffects;

      for (const threadId of taskThreadIds) {
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.isNull(projection.thread.settledOverride, `${threadId} is not settled`);
        assert.deepEqual(
          projection.runs.map((run) => [run.status, run.restartContinuationOfRunId]),
          [
            ["cancelled", undefined],
            ["running", cut.get(threadId)],
          ],
          `${threadId} goes on in a new run`,
        );
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(runtime, recovery, settlement).pipe(Layer.provide(NodeCrypto.layer)),
      ),
    );
  }),
);

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2PlanArtifact,
} from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const threadId = ThreadId.make("thread:ingest-plan");
const instanceId = ProviderInstanceId.make("acp");
const originRunId = RunId.make("run:ingest-plan:origin");
const laterRunId = RunId.make("run:ingest-plan:later");

const plan: OrchestrationV2PlanArtifact = {
  id: PlanId.make("plan:ingest-plan"),
  threadId,
  runId: originRunId,
  nodeId: NodeId.make("node:ingest-plan"),
  status: "active",
  kind: "todo_list",
  steps: [{ id: "1", text: "Count to three", status: "running" }],
};

const layer = (() => {
  const database = SqlitePersistence.layerMemory;
  const stores = Layer.merge(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provide(database));
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingest-plan-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ProviderEventIngestor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        stores,
        EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database))),
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        ProviderInstanceRegistry.layerEmpty,
      ).pipe(Layer.provideMerge(git)),
    ),
  );
})();

const reportedBy = (runId: RunId) =>
  Effect.gen(function* () {
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const [event] = yield* ingestor.normalize({
      providerSessionId: ProviderSessionId.make("provider-session:ingest-plan"),
      providerInstanceId: instanceId,
      threadId,
      runId,
      event: { type: "plan.updated", driver: ProviderDriverKind.make("acp"), plan },
    });
    assert(event?.type === "plan.updated" && event.payload.kind === "todo_list");
    assert.equal(event.payload.runId, originRunId);
    return event.payload.reportedByRunId;
  });

const createThread = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:ingest-plan"),
          title: "Plan",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          branchPullRequest: null,
          activeOrderKey: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
    ],
  });
});

describe("ProviderEventIngestor plan updates", () => {
  it.effect("records the run that reported each todo list update", () =>
    Effect.gen(function* () {
      yield* createThread;
      assert.equal(yield* reportedBy(laterRunId), laterRunId);
      assert.equal(yield* reportedBy(originRunId), originRunId);
    }).pipe(Effect.provide(layer)),
  );
});

// Fork (patches/needs-you.md): `LostQuestionAsks` raises the questions a failed turn closed.
describe("ProviderEventIngestor question closures", () => {
  it.effect.each(["interrupted", "failed", "control-failed"] as const)(
    "marks a native question closed by failure only when its turn failed (%s)",
    (terminal) =>
      Effect.gen(function* () {
        yield* createThread;
        const now = yield* DateTime.now;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const driver = ProviderDriverKind.make("codex");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: instanceId,
          threadId,
        });
        const providerThreadId = idAllocator.derive.providerThread({
          driver,
          nativeThreadId: "questions",
        });
        const providerTurnId = idAllocator.derive.providerTurn({
          driver,
          nativeTurnId: "questions",
        });
        const nodeId = NodeId.make("node:question");
        const requestId = RuntimeRequestId.make("request:question");
        const seeded = [
          {
            type: "runtime-request.updated" as const,
            payload: {
              id: requestId,
              nodeId,
              providerTurnId,
              nativeRequestRef: null,
              kind: "user_input" as const,
              status: "pending" as const,
              responseCapability: { type: "live" as const, providerSessionId },
              createdAt: now,
              resolvedAt: null,
            },
          },
          {
            type: "node.updated" as const,
            payload: {
              id: nodeId,
              threadId,
              runId: null,
              parentNodeId: null,
              rootNodeId: nodeId,
              kind: "user_input_request" as const,
              status: "waiting" as const,
              countsForRun: false,
              providerThreadId,
              providerTurnId,
              nativeItemRef: null,
              runtimeRequestId: requestId,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: null,
            },
          },
          {
            type: "turn-item.updated" as const,
            payload: {
              id: TurnItemId.make("item:question"),
              threadId,
              runId: null,
              nodeId,
              providerThreadId,
              providerTurnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "waiting" as const,
              title: "Which option?",
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              type: "user_input_request" as const,
              requestId,
              questions: [],
            },
          },
        ];
        for (const event of seeded) {
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                threadId,
                occurredAt: now,
                ...event,
              },
            ],
          });
        }
        yield* ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: instanceId,
          threadId,
          event:
            terminal === "control-failed"
              ? {
                  type: "turn.terminal" as const,
                  driver,
                  providerThreadId,
                  providerTurnId,
                  runOrdinal: 1,
                  failureItemOrdinal: 102,
                  status: "failed" as const,
                  failure: makeProviderFailure({
                    message: "The connection broke.",
                    class: "transport_error",
                  }),
                  threadDisposition: "reusable" as const,
                  retainedRuntimeRequestIds: [],
                }
              : {
                  type: "provider_turn.updated" as const,
                  driver,
                  retainedRuntimeRequestIds: [],
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId,
                    nodeId: NodeId.make("node:root"),
                    runAttemptId: null,
                    nativeTurnRef: null,
                    ordinal: 1,
                    status: terminal,
                    startedAt: now,
                    completedAt: now,
                  },
                },
        });
        const projection = yield* projectionStore.getThreadProjection(threadId);
        const request = projection.runtimeRequests.find((entry) => entry.id === requestId);
        assert.equal(request?.status, "cancelled");
        assert.equal(request?.closedByFailure, terminal === "interrupted" ? undefined : true);
      }).pipe(Effect.provide(layer)),
  );
});

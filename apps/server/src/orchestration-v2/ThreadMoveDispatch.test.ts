import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CapsuleHooks, type TurnMove } from "../capsules/CapsuleHooks.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for dispatch"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "thread-move-dispatch" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const threadId = ThreadId.make("thread:move-dispatch");
const roomy = EnvironmentId.make("env:roomy");

const send = (id: string, dispatchMode: "defer_start" | "start_immediately") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(id),
      threadId,
      messageId: MessageId.make(id),
      text: `Message ${id}`,
      attachments: [],
      dispatchMode: { type: dispatchMode },
      createdBy: "user",
      creationSource: "web",
    });
  });

// A thread with one finished turn, so the next message would start a turn.
const setup = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create"),
    threadId,
    projectId: ProjectId.make("project:move-dispatch"),
    title: "Moves",
    modelSelection: { instanceId, model: "gpt-5.1-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* send("first", "defer_start");
  const run = (yield* projections.getThreadProjection(threadId)).runs[0];
  assert.isDefined(run);
  const completedAt = yield* DateTime.now;
  yield* projections.apply({
    id: EventId.make("event:first-completed"),
    type: "run.updated",
    threadId,
    runId: run.id,
    occurredAt: completedAt,
    payload: { ...run, status: "completed", completedAt },
  });
});

const runStatuses = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  return (yield* projections.getThreadProjection(threadId)).runs.map((run) => run.status);
});

it.effect("a message on a host with no room waits behind the last turn and moves the thread", () =>
  Effect.gen(function* () {
    yield* setup;
    const started = yield* Deferred.make<{
      readonly threadId: ThreadId;
      readonly move: TurnMove;
    }>();
    const move: TurnMove = { environmentId: roomy, reason: "tower had no room" };
    yield* send("second", "start_immediately").pipe(
      Effect.provideService(CapsuleHooks, {
        moveForTurn: () => Effect.succeed(move),
        startMove: (input) => Deferred.succeed(started, input),
      }),
    );
    assert.deepEqual(yield* Deferred.await(started), { threadId, move });
    assert.deepEqual(yield* runStatuses, ["completed", "queued"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a moving thread holds a message, and a moved one refuses it", () =>
  Effect.gen(function* () {
    yield* setup;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const setMove = (state: "moving" | "moved") =>
      Effect.gen(function* () {
        yield* orchestrator.dispatch({
          type: "thread.move.set",
          commandId: CommandId.make(`move:${state}`),
          threadId,
          move: {
            state,
            moveId: "move-1",
            environmentId: roomy,
            label: "srv-2",
            at: DateTime.formatIso(yield* DateTime.now),
          },
        });
      });

    yield* setMove("moving");
    yield* send("while-moving", "start_immediately");
    assert.deepEqual(yield* runStatuses, ["completed", "queued"]);

    yield* setMove("moved");
    const refused = yield* send("after-move", "start_immediately").pipe(Effect.flip);
    assert.include(String(refused.cause), "This thread moved to srv-2. Send the message there.");
    assert.deepEqual(yield* runStatuses, ["completed", "queued"]);
  }).pipe(Effect.provide(layerTest)),
);

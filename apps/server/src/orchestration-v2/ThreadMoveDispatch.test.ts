import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for dispatch"),
} as ProviderAdapter.ProviderAdapter["Service"];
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

const send = (
  id: string,
  dispatchMode: "defer_start" | "start_immediately" | "queue_after_active",
) =>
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

it.effect("a turn that waits to start moves back to the head of the queue with its thread", () =>
  Effect.gen(function* () {
    yield* setup;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const setMove = (state: "moving" | "moved", unlessQueueHeld = false) =>
      DateTime.now.pipe(
        Effect.flatMap((now) =>
          orchestrator.dispatch({
            type: "thread.move.set",
            commandId: CommandId.make(`move:${state}:${unlessQueueHeld}`),
            threadId,
            move: {
              state,
              moveId: "move-1",
              environmentId: roomy,
              label: "srv-2",
              at: DateTime.formatIso(now),
            },
            unlessQueueHeld,
          }),
        ),
      );
    const starts = sql<{ readonly status: string }>`
      SELECT status FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'provider-turn.start' ORDER BY rowid
    `.pipe(Effect.map((rows) => rows.map((row) => row.status)));

    yield* send("waits", "start_immediately");
    yield* send("behind", "queue_after_active");
    yield* setMove("moving");
    yield* send("while-moving", "queue_after_active");
    assert.deepEqual(yield* runStatuses, ["completed", "starting", "queued", "queued"]);
    assert.strictEqual((yield* starts).at(-1), "pending");

    yield* setMove("moved");
    assert.strictEqual((yield* starts).at(-1), "cancelled");
    const { runs } = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(
      runs.map((run) => run.status),
      ["completed", "queued", "queued", "queued"],
    );
    assert.deepEqual(
      runs
        .filter((run) => run.status === "queued" && run.queueHeld !== true)
        .toSorted((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0))
        .map((run) => run.userMessageId),
      ["waits", "behind", "while-moving"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a wake that waits to start goes back to the queue with its thread", () =>
  Effect.gen(function* () {
    yield* setup;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const wake = projections.getThreadProjection(threadId).pipe(
      Effect.map(({ runs, turnItems }) => {
        const run = runs.at(-1);
        const items = turnItems.filter((item) => item.runId === run?.id);
        return [run?.status, ...items.map((item) => [item.type, item.status])];
      }),
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("wake"),
      threadId,
      messageId: MessageId.make("wake"),
      text: "The build ended.",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
      notification: {
        source: { kind: "background_task" },
        outcome: "updated",
        summary: "The build ended",
      },
    });
    assert.strictEqual((yield* wake)[0], "starting");
    for (const state of ["moving", "moved"] as const) {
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
    }
    assert.deepEqual(yield* wake, ["queued", ["user_message", "pending"]]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a move that ends releases what it held, but not what the user stopped meanwhile", () =>
  Effect.gen(function* () {
    yield* setup;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const setMove = (id: string, state: "moving" | null) =>
      DateTime.now.pipe(
        Effect.flatMap((now) =>
          orchestrator.dispatch({
            type: "thread.move.set",
            commandId: CommandId.make(`move:${id}`),
            threadId,
            move: state && { state, moveId: id, at: DateTime.formatIso(now) },
          }),
        ),
      );
    const endMove = (id: string) =>
      setMove(`${id}-ended`, null).pipe(
        Effect.andThen(
          orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make(`resume:${id}`),
            threadId,
            moveHoldsOnly: true,
          }),
        ),
      );
    const later = projections
      .getThreadProjection(threadId)
      .pipe(
        Effect.map(({ runs }) =>
          runs.slice(1).map((run) => [run.userMessageId, run.status, run.queueHeld === true]),
        ),
      );

    yield* setMove("one", "moving");
    yield* send("stopped", "start_immediately");
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop"),
      threadId,
    });
    yield* endMove("one");
    assert.deepEqual(yield* later, [["stopped", "queued", true]]);

    // The user's next message takes the stopped one along, as it does in a thread that stays.
    yield* setMove("two", "moving");
    yield* send("sent", "start_immediately");
    assert.deepEqual(yield* later, [
      ["stopped", "queued", false],
      ["sent", "queued", true],
    ]);
    yield* endMove("two");
    assert.deepEqual(yield* later, [
      ["stopped", "starting", false],
      ["sent", "queued", false],
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a move nobody asked for leaves a thread whose queue the user held", () =>
  Effect.gen(function* () {
    yield* setup;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* send("active", "start_immediately");
    yield* send("held", "queue_after_active");
    const held = (yield* projections.getThreadProjection(threadId)).runs.at(-1);
    assert.isDefined(held);
    yield* projections.apply({
      id: EventId.make("event:held"),
      type: "run.updated",
      threadId,
      runId: held.id,
      occurredAt: yield* DateTime.now,
      payload: { ...held, queueHeld: true },
    });
    const refused = yield* orchestrator
      .dispatch({
        type: "thread.move.set",
        commandId: CommandId.make("move:automatic"),
        threadId,
        move: { state: "moving", moveId: "move-1", at: DateTime.formatIso(yield* DateTime.now) },
        unlessQueueHeld: true,
      })
      .pipe(Effect.flip);
    assert.include(String(refused.cause), "The user holds its queue.");
    assert.isUndefined((yield* projections.getThreadProjection(threadId)).thread.move);
  }).pipe(Effect.provide(layerTest)),
);

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { exportThreadRecord, importThreadRecord, importThreadRecords } from "./CapsuleRecord.ts";
import { rewriteTaskWorldPath } from "../world/TaskWorlds.ts";

const at = "2026-12-02T00:00:00.000Z";

const insertThread = (threadId: string, payload: object, projectId = "project-a") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (
        ${threadId}, ${projectId}, 'Thread', 'claudeAgent', 'full-access', 'default', ${at}, ${at},
        ${JSON.stringify({ id: threadId, projectId, title: "Thread", ...payload })}
      )
    `;
  });

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* insertThread("t1", { worktreePath: "/home/u/.t3/worlds/schnau/t3-abc" });
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, status, requested_at, payload_json
    ) VALUES ('t1:run:1', 't1', 1, 'claudeAgent', 'completed', ${at}, '{"held":"no"}')
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, status, requested_at, payload_json
    ) VALUES ('t1:run:2', 't1', 2, 'claudeAgent', 'queued', ${at}, '{"queueHeld":true}')
  `;
  // Triggers count turn items; the counts come back from the copied items, not as copies.
  yield* sql`
    INSERT INTO orchestration_v2_projection_turn_items (
      turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
    ) VALUES ('t1:item:1', 't1', 't1:run:1', 1, 'user_message', 'completed', ${at}, '{}')
  `;
  // Another thread's rows stay behind.
  yield* insertThread("t2", {});
});

const readBack = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* sql<{
    readonly thread_id: string;
    readonly project_id: string;
    readonly payload_json: string;
  }>`
    SELECT thread_id, project_id, payload_json FROM orchestration_v2_projection_threads
  `;
  const runs = yield* sql<{ readonly run_id: string; readonly status: string }>`
    SELECT run_id, status FROM orchestration_v2_projection_runs ORDER BY ordinal
  `;
  const counts = yield* sql<{ readonly run_key: string; readonly item_count: number }>`
    SELECT run_key, item_count FROM orchestration_v2_projection_turn_item_counts
  `;
  return { threads, runs, counts };
});

it.effect("carries a thread's rows to another store under that host's project", () =>
  Effect.gen(function* () {
    const record = yield* seed.pipe(
      Effect.andThen(exportThreadRecord("t1")),
      Effect.provide(SqlitePersistence.layerMemory),
    );
    assert.deepEqual(
      record.tables["orchestration_v2_projection_runs"]?.map((row) => row["run_id"]),
      ["t1:run:1", "t1:run:2"],
    );

    const target = yield* importThreadRecord({
      record,
      projectId: "project-b",
      rewritePayload: (payload) => ({ ...payload, move: { state: "arrived" } }),
    }).pipe(Effect.andThen(readBack), Effect.provide(SqlitePersistence.layerMemory));

    assert.equal(target.threads.length, 1);
    assert.equal(target.threads[0]?.project_id, "project-b");
    const payload = JSON.parse(target.threads[0]!.payload_json);
    assert.equal(payload.projectId, "project-b");
    assert.equal(payload.worktreePath, "/home/u/.t3/worlds/schnau/t3-abc");
    assert.deepEqual(payload.move, { state: "arrived" });
    // The queued message travels with the thread.
    assert.deepEqual(
      target.runs.map((run) => `${run.run_id}:${run.status}`),
      ["t1:run:1:completed", "t1:run:2:queued"],
    );
    assert.deepEqual(target.counts, [{ run_key: "t1:run:1", item_count: 1 }]);
  }),
);

it.effect("replaces only a redirect a move away left, never a thread that runs here", () =>
  Effect.gen(function* () {
    const record = yield* seed.pipe(
      Effect.andThen(exportThreadRecord("t1")),
      Effect.provide(SqlitePersistence.layerMemory),
    );
    const refused = yield* insertThread("t1", { title: "live here" }).pipe(
      Effect.andThen(
        importThreadRecord({ record, projectId: "p", rewritePayload: (payload) => payload }),
      ),
      Effect.flip,
      Effect.provide(SqlitePersistence.layerMemory),
    );
    assert.equal(refused.message, "This host already runs the thread.");

    const back = yield* insertThread("t1", { move: { state: "moved" } }).pipe(
      Effect.andThen(
        importThreadRecord({ record, projectId: "p", rewritePayload: (payload) => payload }),
      ),
      Effect.andThen(readBack),
      Effect.provide(SqlitePersistence.layerMemory),
    );
    assert.equal(back.threads.length, 1);
    assert.equal(back.runs.length, 2);
    assert.isUndefined(JSON.parse(back.threads[0]!.payload_json).move);
  }),
);

it.effect(
  "imports collaborating Task World threads atomically with cross-host path translation and rolls back on conflict",
  () =>
    Effect.gen(function* () {
      const exported = yield* Effect.gen(function* () {
        yield* insertThread("lead", { worktreePath: "/home/haukeschnau/worlds/billing-v2" });
        yield* insertThread("worker", {
          worktreePath: "/home/haukeschnau/worlds/billing-v2/.worktrees/w-1",
        });
        const leadRec = yield* exportThreadRecord("lead");
        const workerRec = yield* exportThreadRecord("worker");
        return [leadRec, workerRec] as const;
      }).pipe(Effect.provide(SqlitePersistence.layerMemory));

      // Atomic multi-thread import translates Linux -> macOS paths for both lead and worker.
      const moved = yield* importThreadRecords({
        entries: exported.map((record) => ({
          record,
          rewritePayload: (payload) => ({
            ...payload,
            worktreePath: rewriteTaskWorldPath(
              typeof payload["worktreePath"] === "string" ? payload["worktreePath"] : null,
              "/home/haukeschnau/worlds/billing-v2",
              "/Users/haukeschnau/worlds/billing-v2",
            ),
            move: { state: "arrived" },
          }),
        })),
        projectId: "project-m1",
      }).pipe(Effect.andThen(readBack), Effect.provide(SqlitePersistence.layerMemory));

      assert.equal(moved.threads.length, 2);
      const byId = new Map(
        moved.threads.map((row) => [row.thread_id, JSON.parse(row.payload_json)]),
      );
      assert.equal(byId.get("lead")?.worktreePath, "/Users/haukeschnau/worlds/billing-v2");
      assert.equal(
        byId.get("worker")?.worktreePath,
        "/Users/haukeschnau/worlds/billing-v2/.worktrees/w-1",
      );

      // If the second thread conflicts with an existing live thread, the whole transaction rolls back.
      const conflicted = yield* insertThread("worker", { title: "live conflict" }).pipe(
        Effect.andThen(
          importThreadRecords({
            entries: exported.map((record) => ({
              record,
              rewritePayload: (payload) => payload,
            })),
            projectId: "project-m1",
          }),
        ),
        Effect.result,
        Effect.zipWith(readBack, (result, rows) => ({ result, rows })),
        Effect.provide(SqlitePersistence.layerMemory),
      );
      assert.equal(conflicted.result._tag, "Failure");
      assert.deepEqual(
        conflicted.rows.threads.map((row) => row.thread_id),
        ["worker"],
      );

      // A record missing its thread projection row must fail before replacing any redirect row.
      const missingRowRecords = [
        exported[0]!,
        {
          ...exported[1]!,
          tables: {
            ...exported[1]!.tables,
            orchestration_v2_projection_threads: [],
          },
        },
      ];
      const missingRowResult = yield* insertThread("lead", {
        title: "redirect",
        move: { state: "moved" },
      }).pipe(
        Effect.andThen(
          importThreadRecords({
            entries: missingRowRecords.map((record) => ({
              record,
              rewritePayload: (payload) => payload,
            })),
            projectId: "project-m1",
          }),
        ),
        Effect.result,
        Effect.zipWith(readBack, (result, rows) => ({ result, rows })),
        Effect.provide(SqlitePersistence.layerMemory),
      );
      assert.equal(missingRowResult.result._tag, "Failure");
      assert.deepEqual(
        missingRowResult.rows.threads.map((row) => row.thread_id),
        ["lead"],
      );
    }),
);

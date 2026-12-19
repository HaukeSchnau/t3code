import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Metric from "effect/Metric";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { decodeDetail, encodeDetail, makeMoveRows, type MoveTrigger } from "./moveRows.ts";

const movesCounted = (attributes: Readonly<Record<string, string>>) =>
  Metric.snapshot.pipe(
    Effect.map((snapshots) =>
      snapshots
        .filter(
          (snapshot) =>
            snapshot.id === "t3_capsule_moves_total" &&
            Object.entries(attributes).every(
              ([key, value]) => snapshot.attributes?.[key] === value,
            ),
        )
        .reduce(
          (sum, snapshot) => sum + (snapshot.type === "Counter" ? Number(snapshot.state.count) : 0),
          0,
        ),
    ),
  );

const offerMove = (moveId: string, trigger: MoveTrigger) =>
  Effect.gen(function* () {
    const rows = makeMoveRows(yield* SqlClient.SqlClient);
    yield* rows.insertRow({
      move_id: moveId,
      role: "source",
      thread_id: `thread-${moveId}`,
      peer_environment_id: "env-srv-1",
      peer_label: "srv-1",
      root: `/home/haukeschnau/worlds/${moveId}`,
      world: moveId,
      state: "offered",
      detail_json: encodeDetail({ reason: "moved by you", trigger, kind: "task" }),
    });
    return rows;
  });

it.effect("a move undone at unpack keeps its reason and when each step started", () =>
  Effect.gen(function* () {
    const failedBefore = yield* movesCounted({ outcome: "aborted", failedStep: "unpack" });
    const rows = yield* offerMove("undone", "user");
    for (const state of ["stop", "pack", "copy", "unpack"]) {
      yield* TestClock.adjust("1 minute");
      yield* rows.setRowState("undone", "source", state);
    }
    yield* TestClock.adjust("1 minute");
    const reason = "branch-clash: backport/placement-rework-main is at cee1123a62ce on this host";
    yield* rows.setRowState("undone", "source", "aborting", reason);
    yield* rows.setRowState("undone", "source", "discarding", reason);
    // The target confirms the discard, and a restart that replays the undo writes its own text.
    yield* rows.setRowState("undone", "source", "aborted");
    yield* rows.setRowState("undone", "source", "aborted", "The host restarted during the move.");

    const row = yield* rows.readRow("undone", "source");
    assert.strictEqual(row?.state, "aborted");
    assert.strictEqual(row?.error, reason);
    const detail = decodeDetail(row!.detail_json);
    assert.strictEqual(detail.failedStep, "unpack");
    assert.deepStrictEqual(detail.steps, {
      offered: "1970-01-01T00:00:00.000Z",
      stop: "1970-01-01T00:01:00.000Z",
      pack: "1970-01-01T00:02:00.000Z",
      copy: "1970-01-01T00:03:00.000Z",
      unpack: "1970-01-01T00:04:00.000Z",
      aborting: "1970-01-01T00:05:00.000Z",
      discarding: "1970-01-01T00:05:00.000Z",
      aborted: "1970-01-01T00:05:00.000Z",
    });
    assert.strictEqual(
      (yield* movesCounted({ outcome: "aborted", failedStep: "unpack", trigger: "user" })) -
        failedBefore,
      1,
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a move that lands counts once as done, by what started it", () =>
  Effect.gen(function* () {
    const doneBefore = yield* movesCounted({ outcome: "done", trigger: "rebalance" });
    const rows = yield* offerMove("landed", "rebalance");
    for (const state of ["stop", "pack", "copy", "unpack", "flipping", "flipped", "activated"]) {
      yield* rows.setRowState("landed", "source", state);
    }
    yield* rows.updateDetail("landed", "source", { bytes: 4096 });
    yield* rows.setRowState("landed", "source", "done");
    // A restart that finds it activated cleans up again and writes `done` a second time.
    yield* rows.setRowState("landed", "source", "done");

    const row = yield* rows.readRow("landed", "source");
    assert.strictEqual(row?.error, null);
    const detail = decodeDetail(row!.detail_json);
    assert.strictEqual(detail.bytes, 4096);
    assert.deepStrictEqual(Object.keys(detail.steps ?? {}), [
      "offered",
      "stop",
      "pack",
      "copy",
      "unpack",
      "flipping",
      "flipped",
      "activated",
      "done",
    ]);
    assert.strictEqual(
      (yield* movesCounted({ outcome: "done", trigger: "rebalance" })) - doneBefore,
      1,
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("counts a move only once the write that decides its outcome commits", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const counted = movesCounted({ outcome: "aborted", failedStep: "offered", trigger: "agent" });
    const before = yield* counted;
    const rows = yield* offerMove("rolled-back", "agent");
    // A transaction around the write rolls it back.
    const enclosed = yield* rows
      .setRowState("rolled-back", "source", "aborting", "refused")
      .pipe(Effect.andThen(Effect.fail("rolled back")), sql.withTransaction, Effect.exit);
    assert.isTrue(Exit.isFailure(enclosed));
    // A deferred foreign key fails its COMMIT.
    yield* sql`PRAGMA foreign_keys = ON`;
    yield* sql`CREATE TABLE parent (id TEXT PRIMARY KEY)`;
    yield* sql`CREATE TABLE child (id TEXT REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED)`;
    yield* sql`
      CREATE TRIGGER reject_commit AFTER UPDATE ON capsule_moves
      BEGIN INSERT INTO child VALUES ('x'); END
    `;
    const refused = yield* rows
      .setRowState("rolled-back", "source", "aborting", "refused")
      .pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(refused));
    yield* sql`DROP TRIGGER reject_commit`;
    assert.strictEqual((yield* rows.readRow("rolled-back", "source"))?.state, "offered");
    assert.strictEqual((yield* counted) - before, 0);

    yield* rows.setRowState("rolled-back", "source", "aborting", "refused");
    assert.strictEqual((yield* counted) - before, 1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

/** A registry whose move counter throws, as a process that dies while it counts a move. */
class DiesCountingMoves extends Map<string, unknown> {
  override get(key: string) {
    if (key.includes("t3_capsule_moves_total")) throw new Error("the process died");
    return super.get(key);
  }
}

it.effect("a move whose process died as its error was written counts once after the restart", () =>
  Effect.gen(function* () {
    const counted = movesCounted({ outcome: "aborted", failedStep: "unpack", trigger: "agent" });
    const failedBefore = yield* counted;
    const rows = yield* offerMove("cut-off", "agent");
    for (const state of ["stop", "pack", "copy", "unpack"]) {
      yield* rows.setRowState("cut-off", "source", state);
    }
    const died = yield* rows
      .setRowState("cut-off", "source", "aborting", "The capsule arrived damaged.")
      .pipe(Effect.provideService(Metric.MetricRegistry, new DiesCountingMoves()), Effect.exit);
    assert.isTrue(Exit.isFailure(died));

    // The next process's reconcile loop undoes the move from what the row says.
    const restarted = makeMoveRows(yield* SqlClient.SqlClient);
    const row = yield* restarted.readRow("cut-off", "source");
    const error = row?.error ?? "The host restarted during the move.";
    yield* restarted.setRowState("cut-off", "source", "aborting", error);
    yield* restarted.setRowState("cut-off", "source", "discarding", error);
    yield* restarted.setRowState("cut-off", "source", "aborted");

    assert.strictEqual((yield* counted) - failedBefore, 1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a finished move that a stale undo writes to stays counted once, as done", () =>
  Effect.gen(function* () {
    const doneBefore = yield* movesCounted({ outcome: "done", trigger: "user" });
    const abortedBefore = yield* movesCounted({ outcome: "aborted", trigger: "user" });
    const rows = yield* offerMove("finished", "user");
    for (const state of ["stop", "pack", "copy", "unpack", "flipping", "flipped", "activated"]) {
      yield* rows.setRowState("finished", "source", state);
    }
    yield* rows.setRowState("finished", "source", "done");
    // A reconcile pass that read the row before it finished undoes it.
    yield* rows.setRowState(
      "finished",
      "source",
      "aborting",
      "The host restarted during the move.",
    );

    const detail = decodeDetail((yield* rows.readRow("finished", "source"))!.detail_json);
    assert.isUndefined(detail.failedStep);
    assert.deepStrictEqual(
      {
        done: (yield* movesCounted({ outcome: "done", trigger: "user" })) - doneBefore,
        aborted: (yield* movesCounted({ outcome: "aborted", trigger: "user" })) - abortedBefore,
      },
      { done: 1, aborted: 0 },
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

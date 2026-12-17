import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../Sqlite.ts";
import migration192 from "./192_CapsuleMovesRootIndex.ts";

const at = "2026-12-16T22:00:00.000Z";

const insertMove = (input: {
  readonly moveId: string;
  readonly role: "source" | "target";
  readonly threadId: string;
  readonly root: string;
  readonly state: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO capsule_moves (
        move_id, role, thread_id, peer_environment_id, peer_label, root,
        world, state, detail_json, error, created_at, updated_at
      ) VALUES (
        ${input.moveId}, ${input.role}, ${input.threadId}, 'env-peer', 'peer',
        ${input.root}, 'schnau', ${input.state}, '{}', NULL, ${at}, ${at}
      )
    `;
  });

it.effect(
  "enforces single in-flight source and target moves per canonical root while allowing round-trip moves",
  () =>
    Effect.gen(function* () {
      const root = "/home/haukeschnau/worlds/billing-v2";

      // Concurrent source moves for two different collaborating threads on the same root fail atomically.
      yield* insertMove({ moveId: "m1", role: "source", threadId: "lead", root, state: "offered" });
      const concurrentSource = yield* insertMove({
        moveId: "m2",
        role: "source",
        threadId: "worker",
        root,
        state: "offered",
      }).pipe(Effect.exit);
      assert.equal(concurrentSource._tag, "Failure");

      // Completing the first source move releases the root slot for a later move.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE capsule_moves SET state = 'done' WHERE move_id = 'm1' AND role = 'source'`;
      yield* insertMove({
        moveId: "m3",
        role: "source",
        threadId: "worker",
        root,
        state: "offered",
      });

      // Concurrent target offers for the same root fail atomically.
      yield* insertMove({
        moveId: "t1",
        role: "target",
        threadId: "lead",
        root,
        state: "offered",
      });
      const concurrentTarget = yield* insertMove({
        moveId: "t2",
        role: "target",
        threadId: "lead",
        root,
        state: "offered",
      }).pipe(Effect.exit);
      assert.equal(concurrentTarget._tag, "Failure");

      // Once an inbound target move becomes active, a subsequent round-trip return move is allowed.
      yield* sql`UPDATE capsule_moves SET state = 'active' WHERE move_id = 't1' AND role = 'target'`;
      yield* insertMove({
        moveId: "t3",
        role: "target",
        threadId: "lead",
        root,
        state: "offered",
      });
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "retires pre-existing duplicate unfinished source and target rows before creating the unique indexes",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const root = "/home/haukeschnau/worlds/pre-192-dups";
      // Drop the indexes to simulate an older database that already holds duplicate unfinished rows.
      yield* sql`DROP INDEX IF EXISTS capsule_moves_one_source_per_root`;
      yield* sql`DROP INDEX IF EXISTS capsule_moves_one_target_per_root`;

      yield* insertMove({
        moveId: "s-old",
        role: "source",
        threadId: "t1",
        root,
        state: "offered",
      });
      yield* insertMove({
        moveId: "s-new",
        role: "source",
        threadId: "t2",
        root,
        state: "offered",
      });
      yield* insertMove({ moveId: "t-old", role: "target", threadId: "t1", root, state: "ready" });
      yield* insertMove({
        moveId: "t-new",
        role: "target",
        threadId: "t2",
        root,
        state: "offered",
      });

      yield* migration192;

      const rows = yield* sql<{ readonly move_id: string; readonly state: string }>`
        SELECT move_id, state FROM capsule_moves WHERE root = ${root} ORDER BY move_id
      `;
      assert.deepStrictEqual(rows, [
        { move_id: "s-new", state: "offered" },
        { move_id: "s-old", state: "aborted" },
        { move_id: "t-new", state: "offered" },
        { move_id: "t-old", state: "failed" },
      ]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

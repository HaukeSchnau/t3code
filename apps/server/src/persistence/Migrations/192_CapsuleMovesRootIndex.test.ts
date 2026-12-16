import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../Sqlite.ts";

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

import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import Migration0163 from "./163_CapsuleMoves.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

/** Inserts a move of thread t1; false when the table refuses it. */
const claim = (moveId: string, role: "source" | "target", state: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql`INSERT INTO capsule_moves ${sql.insert({
      move_id: moveId,
      role,
      thread_id: "t1",
      peer_environment_id: "env-2",
      peer_label: "srv-2",
      root: "/home/u/.t3/worlds/schnau/t3-abc",
      world: "schnau",
      state,
      detail_json: "{}",
      created_at: "2026-12-02T00:00:00.000Z",
      updated_at: "2026-12-02T00:00:00.000Z",
    })}`.pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  });

it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })))(
  "a redesign build's capsule migration at 149",
  (it) => {
    it.effect("gives way to upstream's 149 and comes back as 163 with its moves", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // What a redesign build wrote before the 2 Dec sync: this table, recorded as migration 149.
        yield* runMigrations({ toMigrationInclusive: 148 });
        yield* Migration0163;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (149, 'CapsuleMoves')`;
        assert.isTrue(yield* claim("m1", "source", "pack"));

        yield* runMigrations();
        yield* runMigrations();

        const ledger = yield* sql<{ readonly migration_id: number; readonly name: string }>`
          SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id IN (149, 163)
          ORDER BY migration_id
        `;
        assert.deepEqual(
          ledger.map((row) => `${row.migration_id}:${row.name}`),
          ["149:LayoutCommandApprovals", "163:CapsuleMoves"],
        );
        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'layout_command_approvals'
        `;
        assert.lengthOf(tables, 1);
        const moves = yield* sql<{ readonly move_id: string }>`SELECT move_id FROM capsule_moves`;
        assert.deepEqual(
          moves.map((row) => row.move_id),
          ["m1"],
        );
        // The unfinished move still holds its thread.
        assert.isFalse(yield* claim("m2", "source", "offered"));
      }),
    );
  },
);

layer("163_CapsuleMoves", (it) => {
  it.effect("lets one unfinished move at a time hold a thread on its source", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 163 });

      assert.isTrue(yield* claim("m1", "source", "pack"));
      assert.isFalse(yield* claim("m2", "source", "offered"));
      // Coming back here as a target is another kind of row.
      assert.isTrue(yield* claim("m3", "target", "offered"));

      // Once the first move left the thread free here, the next one may claim it.
      yield* sql`UPDATE capsule_moves SET state = 'discarding' WHERE move_id = 'm1'`;
      assert.isTrue(yield* claim("m2", "source", "offered"));
    }),
  );
});

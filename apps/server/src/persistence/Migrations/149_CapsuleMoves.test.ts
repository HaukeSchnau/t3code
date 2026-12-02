import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

layer("149_CapsuleMoves", (it) => {
  it.effect("lets one unfinished move at a time hold a thread on its source", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 149 });
      const claim = (moveId: string, role: "source" | "target", state: string) =>
        sql`INSERT INTO capsule_moves ${sql.insert({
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

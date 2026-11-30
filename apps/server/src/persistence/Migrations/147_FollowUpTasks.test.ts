import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

layer("147_FollowUpTasks", (it) => {
  it.effect("dates every existing follow-up's last activity from the upgrade", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 146 });
      for (const id of ["fu-touched", "fu-untouched"]) {
        yield* sql`INSERT INTO follow_ups ${sql.insert({
          id,
          title: id,
          body: "",
          status: "open",
          tags_json: "[]",
          links_json: "[]",
          fields_json: "{}",
          created_by_json: '{"kind":"agent","thread":null}',
          created_at: "2026-11-01T00:00:00.000Z",
          updated_at: "2026-11-01T00:00:00.000Z",
        })}`;
      }
      yield* sql`INSERT INTO follow_up_changes ${sql.insert({
        follow_up_id: "fu-touched",
        at: "2026-11-03T00:00:00.000Z",
        actor_json: JSON.stringify({ kind: "user", thread: null }),
        summary: "changed body",
      })}`;
      yield* runMigrations({ toMigrationInclusive: 147 });

      const rows = yield* sql<{
        readonly id: string;
        readonly last_activity_at: string;
        readonly lane: string | null;
      }>`SELECT id, last_activity_at, lane FROM follow_ups ORDER BY id`;
      // One moment for every row, not the row's own creation or the user's last change.
      const [touched, untouched] = rows;
      assert.strictEqual(touched?.last_activity_at, untouched?.last_activity_at);
      assert.match(touched?.last_activity_at ?? "", /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      assert.notInclude(
        ["2026-11-01T00:00:00.000Z", "2026-11-03T00:00:00.000Z"],
        touched?.last_activity_at,
      );
      assert.deepEqual(
        rows.map((row) => row.lane),
        [null, null],
      );
    }),
  );
});

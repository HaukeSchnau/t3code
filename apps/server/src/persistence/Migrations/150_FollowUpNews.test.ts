import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

layer("150_FollowUpNews", (it) => {
  it.effect("dates existing news from creation, closing, a return or the last sighting", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 149 });
      const row = (id: string, extra: Record<string, string>) =>
        sql`INSERT INTO follow_ups ${sql.insert({
          id,
          title: id,
          body: "",
          status: "open",
          tags_json: "[]",
          links_json: "[]",
          fields_json: "{}",
          created_by_json: '{"kind":"agent","thread":null}',
          created_at: "2026-11-01T00:00:00.000Z",
          // A gardener's rewording moves this, and it must not count as news.
          updated_at: "2026-11-20T00:00:00.000Z",
          ...extra,
        })}`;
      yield* row("fu-a-written", {});
      yield* row("fu-b-closed", { status: "done", closed_at: "2026-11-05T00:00:00.000Z" });
      yield* row("fu-c-returned", { returned_at: "2026-11-06T00:00:00.000Z" });
      yield* row("fu-d-seen", {
        sightings_json: JSON.stringify([
          { at: "2026-11-02T00:00:00.000Z", origin: null, note: "once" },
          { at: "2026-11-07T00:00:00.000Z", origin: null, note: "twice" },
        ]),
      });
      yield* runMigrations({ toMigrationInclusive: 150 });

      const rows = yield* sql<{ readonly news_at: string }>`
        SELECT news_at FROM follow_ups ORDER BY id
      `;
      assert.deepEqual(
        rows.map((entry) => entry.news_at),
        [
          "2026-11-01T00:00:00.000Z",
          "2026-11-05T00:00:00.000Z",
          "2026-11-06T00:00:00.000Z",
          "2026-11-07T00:00:00.000Z",
        ],
      );
    }),
  );
});

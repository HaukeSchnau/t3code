import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

layer("165_FollowUpNews", (it) => {
  it.effect(
    "dates existing news from creation, closing, a return, a sighting or a status or lane change",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 164 });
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
        yield* row("fu-e-picked-up", { status: "picked_up" });
        yield* row("fu-f-lane", {});
        yield* row("fu-g-renamed", {});
        const change = (followUpId: string, at: string, summary: string) =>
          sql`INSERT INTO follow_up_changes ${sql.insert({
            follow_up_id: followUpId,
            at,
            actor_json: '{"kind":"agent","thread":null}',
            summary,
          })}`;
        yield* change(
          "fu-e-picked-up",
          "2026-11-08T00:00:00.000Z",
          "open → picked up in thread t-1",
        );
        yield* change("fu-e-picked-up", "2026-11-20T00:00:00.000Z", "changed summary");
        yield* change("fu-f-lane", "2026-11-09T00:00:00.000Z", "changed body, lane, summary");
        // Titles are free text and may hold the same words as a status or lane change.
        yield* change("fu-g-renamed", "2026-11-21T00:00:00.000Z", 'renamed from "A → B"');
        yield* change("fu-g-renamed", "2026-11-22T00:00:00.000Z", 'renamed from "changed lane"');
        yield* runMigrations({ toMigrationInclusive: 165 });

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
            "2026-11-08T00:00:00.000Z",
            "2026-11-09T00:00:00.000Z",
            "2026-11-01T00:00:00.000Z",
          ],
        );
      }),
  );
});

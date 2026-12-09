import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

const ask = (id: string, raisedAt: string, status = "open") => ({
  id,
  source: { type: "turn_end", runId: id.slice("turn_end:".length) },
  text: `Pick ${id}?`,
  raisedAt,
  status,
});

layer("174_ForkedThreadStaleAsks", (it) => {
  it.effect("clears the asks forks copied from their source and keeps the ones they raised", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 173 });
      const thread = (
        id: string,
        createdAt: string,
        parentThreadId: string | null,
        asks?: unknown,
        relationshipToParent: "fork" | "subagent" | null = parentThreadId === null
          ? null
          : "subagent",
      ) =>
        sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
          thread_id: id,
          project_id: "project",
          title: id,
          default_provider: "codex",
          runtime_mode: "full-access",
          interaction_mode: "default",
          created_at: createdAt,
          updated_at: createdAt,
          payload_json: JSON.stringify({
            id,
            createdAt,
            lineage: { parentThreadId, relationshipToParent, rootThreadId: "parent" },
            ...(asks === undefined ? {} : { asks }),
          }),
        })}`;
      const raised = ask("turn_end:a", "2026-11-27T03:39:00.000Z");
      const answered = ask("turn_end:b", "2026-11-27T04:00:00.000Z", "answered");
      yield* thread("parent", "2026-11-27T00:00:00.000Z", null, [raised, answered]);
      // The parent answered this one and trimmed it from its list; its run tells it was the parent's.
      const trimmed = ask("turn_end:c", "2026-11-27T02:00:00.000Z");
      yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert({
        run_id: "c",
        thread_id: "parent",
        ordinal: 1,
        provider: "codex",
        status: "completed",
        requested_at: "2026-11-27T02:00:00.000Z",
        payload_json: "{}",
      })}`;
      // Nothing records the run of this one, so whose it is can't be told.
      const unknown = ask("turn_end:unknown", "2026-11-27T04:30:00.000Z");
      // A subagent started after the asks, which copied them and then asked once itself.
      const own = ask("turn_end:own", "2026-11-27T06:00:00.000Z");
      yield* thread("subagent", "2026-11-27T05:00:00.000Z", "parent", [
        raised,
        answered,
        trimmed,
        unknown,
        own,
      ]);
      // Its own subagent copied the copies before they were cleared.
      yield* thread("nested", "2026-11-27T05:30:00.000Z", "subagent", [raised, answered]);
      // A fork the user made before the second ask existed holds an ask under the parent's id that
      // was raised after the fork: its raise time keeps it. The page asks it copied belong to a
      // page of the parent, one indexed and one known only by the parent's run.
      const later = ask("turn_end:b", "2026-11-27T04:00:00.000Z");
      const page = {
        id: "page:r1",
        source: { type: "page", renderId: "r1" },
        text: "Pick a direction?",
        raisedAt: "2026-11-27T03:00:00.000Z",
        status: "open",
      };
      yield* sql`INSERT INTO html_renders ${sql.insert({
        render_id: "r1",
        thread_id: "parent",
        title: "Directions",
        first_published_at: "2026-11-27T03:00:00.000Z",
        latest_attachment_id: "attachment",
        latest_published_at: "2026-11-27T03:00:00.000Z",
        version_count: 1,
      })}`;
      const unindexedPage = {
        id: "page:r2",
        source: { type: "page", renderId: "r2", runId: "c" },
        text: "Pick a name?",
        raisedAt: "2026-11-27T03:10:00.000Z",
        status: "open",
      };
      yield* thread(
        "fork",
        "2026-11-27T03:50:00.000Z",
        "parent",
        [raised, later, page, unindexedPage],
        "fork",
      );
      // A thread whose source is gone keeps what it has.
      yield* thread("orphan", "2026-11-27T05:00:00.000Z", "deleted", [raised]);
      // A source whose asks are not a list, and entries with no id, leave the child as it is.
      yield* thread("broken-source", "2026-11-27T00:00:00.000Z", null, "broken");
      const noId = { text: "Pick?", raisedAt: "2026-11-27T01:00:00.000Z", status: "open" };
      yield* thread("broken-child", "2026-11-27T05:00:00.000Z", "broken-source", [noId]);
      yield* thread("no-id-source", "2026-11-27T00:00:00.000Z", null, [noId]);
      yield* thread("no-id-child", "2026-11-27T05:00:00.000Z", "no-id-source", [noId, raised]);
      // A payload that isn't JSON, and one whose createdAt doesn't fit a 64-bit float, don't stop
      // the migration; the row's own created_at decides.
      const row = (id: string, payload: string) =>
        sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
          thread_id: id,
          project_id: "project",
          title: id,
          default_provider: "codex",
          runtime_mode: "full-access",
          interaction_mode: "default",
          created_at: "2026-11-27T05:00:00.000Z",
          updated_at: "2026-11-27T05:00:00.000Z",
          payload_json: payload,
        })}`;
      yield* row("malformed", "not json");
      yield* row(
        "big-number",
        `{"id":"big-number","createdAt":9223372036854775807,"lineage":{"parentThreadId":"parent","relationshipToParent":"subagent","rootThreadId":"parent"},"asks":${JSON.stringify([raised])}}`,
      );
      yield* runMigrations({ toMigrationInclusive: 174 });

      const rows = yield* sql<{ readonly thread_id: string; readonly asks: string | null }>`
          SELECT thread_id, CASE WHEN json_valid(payload_json) THEN
            CASE WHEN json_type(payload_json, '$.asks') = 'array'
              THEN json_extract(payload_json, '$.asks') END
          END AS asks
          FROM orchestration_v2_projection_threads ORDER BY thread_id
        `;
      assert.deepEqual(
        rows.map((row) => ({
          thread: row.thread_id,
          asks:
            row.asks === null
              ? null
              : (JSON.parse(row.asks) as ReadonlyArray<{ readonly id?: string }>).map(
                  (entry) => entry.id ?? "(no id)",
                ),
        })),
        [
          { thread: "big-number", asks: null },
          { thread: "broken-child", asks: ["(no id)"] },
          { thread: "broken-source", asks: null },
          { thread: "fork", asks: ["turn_end:b"] },
          { thread: "malformed", asks: null },
          { thread: "nested", asks: null },
          { thread: "no-id-child", asks: ["(no id)", "turn_end:a"] },
          { thread: "no-id-source", asks: ["(no id)"] },
          { thread: "orphan", asks: ["turn_end:a"] },
          { thread: "parent", asks: ["turn_end:a", "turn_end:b"] },
          { thread: "subagent", asks: ["turn_end:unknown", "turn_end:own"] },
        ],
      );
    }),
  );
});

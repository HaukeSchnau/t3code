import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE follow_ups ADD COLUMN lane TEXT`;
  yield* sql`ALTER TABLE follow_ups ADD COLUMN summary TEXT`;
  yield* sql`ALTER TABLE follow_ups ADD COLUMN next_step TEXT`;
  yield* sql`ALTER TABLE follow_ups ADD COLUMN touches_json TEXT NOT NULL DEFAULT '[]'`;
  yield* sql`ALTER TABLE follow_ups ADD COLUMN parent_id TEXT`;
  yield* sql`ALTER TABLE follow_ups ADD COLUMN depends_on_json TEXT NOT NULL DEFAULT '[]'`;
  yield* sql`ALTER TABLE follow_ups ADD COLUMN priority TEXT`;
  yield* sql`ALTER TABLE follow_ups ADD COLUMN sightings_json TEXT NOT NULL DEFAULT '[]'`;
  yield* sql`ALTER TABLE follow_ups ADD COLUMN last_activity_at TEXT`;
  yield* sql`ALTER TABLE follow_ups ADD COLUMN expired_at TEXT`;
  // Existing follow-ups count from the upgrade, so none expires before the user has seen lanes.
  yield* sql`
    UPDATE follow_ups SET last_activity_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_follow_ups_parent
    ON follow_ups(parent_id) WHERE parent_id IS NOT NULL
  `;
});

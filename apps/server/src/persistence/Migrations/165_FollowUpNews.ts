import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE follow_ups ADD COLUMN news_at TEXT`;
  // Existing rows start from what the row shows (written, closed, back on its date, seen again)
  // and from the change log, whose summaries name status and lane changes only as text.
  yield* sql`
    UPDATE follow_ups SET news_at = MAX(
      created_at,
      COALESCE(closed_at, created_at),
      COALESCE(returned_at, created_at),
      COALESCE(json_extract(sightings_json, '$[#-1].at'), created_at),
      COALESCE(
        (
          SELECT MAX(at) FROM follow_up_changes
          WHERE follow_up_id = follow_ups.id AND (
            summary LIKE '%→%' OR summary LIKE 'merged into %' OR summary LIKE 'picked up%'
            OR summary LIKE '%changed %lane%'
          )
        ),
        created_at
      )
    )
  `;
});

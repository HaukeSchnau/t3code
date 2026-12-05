import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE follow_ups ADD COLUMN news_at TEXT`;
  // Existing rows start from what the row shows (written, closed, back on its date, seen again)
  // and from the last status change in the change log. Its summaries are text, and describeChanges
  // puts a status change first, so only a summary that starts with one counts. Lane changes don't:
  // the gardener's first night gave every old row a lane, which would date them all to that night.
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
            summary LIKE 'open → %' OR summary LIKE 'picked up → %' OR summary LIKE 'done → %'
            OR summary LIKE 'dropped → %' OR summary LIKE 'merged → %'
            OR summary LIKE 'merged into %' OR summary LIKE 'picked up in thread %'
          )
        ),
        created_at
      )
    )
  `;
});

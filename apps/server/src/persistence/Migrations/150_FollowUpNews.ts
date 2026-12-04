import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE follow_ups ADD COLUMN news_at TEXT`;
  // The history has no record of lane or `next` changes, so existing rows start from what the
  // row itself shows: written, closed, back on its date, or seen again.
  yield* sql`
    UPDATE follow_ups SET news_at = MAX(
      created_at,
      COALESCE(closed_at, created_at),
      COALESCE(returned_at, created_at),
      COALESCE(json_extract(sightings_json, '$[#-1].at'), created_at)
    )
  `;
});

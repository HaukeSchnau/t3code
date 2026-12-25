import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** When a scheduled run that a usage limit stopped is expected to resume. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_run_limited_until TEXT`;
});

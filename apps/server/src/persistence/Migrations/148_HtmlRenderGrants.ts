import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS html_render_grants (
      thread_id TEXT NOT NULL,
      render_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      granted_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, render_id, tool_name)
    )
  `;
});

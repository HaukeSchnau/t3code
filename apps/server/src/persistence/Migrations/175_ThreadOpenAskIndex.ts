import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Fork (patches/needs-you.md): the turn-end detector reads the threads that have an open ask on
// every completed run. The partial index holds only threads whose payload names an open status, so
// that read skips the thousands of threads without one.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_open_ask_idx
    ON orchestration_v2_projection_threads (thread_id)
    WHERE deleted_at IS NULL
      AND archived_at IS NULL
      AND instr(payload_json, '"status":"open"') > 0
  `;
});

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Fork (patches/capsules.md): each move a host takes part in, as its source or its target, so a
// restart in the middle of one finishes or undoes it.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS capsule_moves (
      move_id TEXT NOT NULL,
      role TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      peer_environment_id TEXT NOT NULL,
      peer_label TEXT NOT NULL,
      root TEXT NOT NULL,
      world TEXT NOT NULL,
      state TEXT NOT NULL,
      detail_json TEXT NOT NULL,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (move_id, role)
    )
  `;
  // One move at a time holds a thread here, so two callers can't both claim it.
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS capsule_moves_one_per_thread
    ON capsule_moves (thread_id)
    WHERE role = 'source' AND state NOT IN ('done', 'aborted', 'discarding')
  `;
});

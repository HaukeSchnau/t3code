import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Fork (patches/fleet-placement.md): each room wait placement measures, keyed by its thread and
// what it waits for, so the one write that ends it is the only one that records it. Ended rows stay:
// a retried or requeued start finds its wait ended and is not measured again.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS placement_room_waits (
      thread_id TEXT NOT NULL,
      waits_for TEXT NOT NULL,
      since TEXT NOT NULL,
      admitted_at TEXT,
      ended_at TEXT,
      outcome TEXT,
      PRIMARY KEY (thread_id, waits_for)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS placement_room_waits_open ON placement_room_waits (thread_id)
    WHERE ended_at IS NULL
  `;
});

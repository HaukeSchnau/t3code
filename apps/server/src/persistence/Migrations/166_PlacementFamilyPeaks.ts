import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Fork (patches/fleet-placement.md): the most memory each thread here used at once with the
// delegated tasks it started, by the project it ran in, so placement knows what that project's
// next thread will need.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS placement_family_peaks (
      family_thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      peak_bytes INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS placement_family_peaks_by_project
    ON placement_family_peaks (project_id, updated_at)
  `;
});

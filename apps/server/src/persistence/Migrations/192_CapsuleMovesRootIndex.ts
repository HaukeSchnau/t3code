import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Fork (Path C Phase 3a, fu-ba3924e3): enforce one unfinished source move and one unfinished
// target offer per canonical world root so collaborating threads in a multi-thread Task World
// cannot claim concurrent moves or conflicting inbound offers.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Earlier releases allowed duplicate unfinished source or target rows for the same root; retire
  // older duplicates before installing the unique partial indexes so existing databases migrate
  // cleanly on startup.
  yield* sql`
    UPDATE capsule_moves
    SET state = 'aborted', updated_at = COALESCE(updated_at, created_at)
    WHERE role = 'source'
      AND state NOT IN ('done', 'aborted', 'discarding')
      AND rowid NOT IN (
        SELECT MAX(rowid)
        FROM capsule_moves
        WHERE role = 'source' AND state NOT IN ('done', 'aborted', 'discarding')
        GROUP BY root
      )
  `;
  yield* sql`
    UPDATE capsule_moves
    SET state = 'failed', updated_at = COALESCE(updated_at, created_at)
    WHERE role = 'target'
      AND state NOT IN ('active', 'discarded', 'failed')
      AND rowid NOT IN (
        SELECT MAX(rowid)
        FROM capsule_moves
        WHERE role = 'target' AND state NOT IN ('active', 'discarded', 'failed')
        GROUP BY root
      )
  `;

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS capsule_moves_one_source_per_root
    ON capsule_moves (root)
    WHERE role = 'source' AND state NOT IN ('done', 'aborted', 'discarding')
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS capsule_moves_one_target_per_root
    ON capsule_moves (root)
    WHERE role = 'target' AND state NOT IN ('active', 'discarded', 'failed')
  `;
});

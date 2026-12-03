import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Fork (patches/capsules.md): `redesign` builds recorded the capsule migration as 149 before
 * `redesign` took the 2 Dec upstream sync, where 149 is upstream's LayoutCommandApprovals.
 * Dropping that row lets 149 to 162 run; 163 then finds `capsule_moves` and its index in place.
 */
export const reconcileCapsuleMovesId = Effect.fn("reconcileCapsuleMovesId")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return;
  yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 149 AND name = 'CapsuleMoves'`;
});

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

interface MigrationRow {
  readonly id: number;
  readonly name: string;
}

/**
 * Fork (patches/capsules.md): `redesign` builds recorded the capsule migration as 149 before
 * `redesign` took the 2 Dec upstream sync, where 149 is upstream's LayoutCommandApprovals.
 * Dropping that row lets 149 to 162 run; 163 then finds `capsule_moves` and its index in place.
 */
const isRedesignCapsuleMoves = (row: MigrationRow) => row.id === 149 && row.name === "CapsuleMoves";

/** The history startup sees after this reconcile, for checks that only read the database. */
export function withoutRedesignCapsuleMoves(
  recorded: ReadonlyArray<MigrationRow>,
): ReadonlyArray<MigrationRow> {
  return recorded.some(isRedesignCapsuleMoves)
    ? recorded.filter((row) => !isRedesignCapsuleMoves(row))
    : recorded;
}

export const reconcileCapsuleMovesId = Effect.fn("reconcileCapsuleMovesId")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return;
  // A read first, so a current ledger never takes the write lock.
  const rows = yield* sql`
    SELECT 1 FROM effect_sql_migrations WHERE migration_id = 149 AND name = 'CapsuleMoves'
  `;
  if (rows.length === 0) return;
  yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 149 AND name = 'CapsuleMoves'`;
});

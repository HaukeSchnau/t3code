import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import ScheduledTaskPendingOutcome from "./Migrations/126_ScheduledTaskPendingOutcome.ts";

interface MigrationRow {
  readonly id: number;
  readonly name: string;
}

/**
 * Fork (patches/fork-workflow.md): `main` builds from 5 to 9 Dec ran 165 and 166 while 164 was
 * `redesign`'s alone. The migrator never runs an id below the highest recorded, so 164 runs here.
 */
const lacksScheduledTaskPendingOutcome = (ids: ReadonlyArray<number>) =>
  ids.some((id) => id > 164) && !ids.includes(164);

/** The history startup sees after this reconcile, for checks that only read the database. */
export function withScheduledTaskPendingOutcome(
  recorded: ReadonlyArray<MigrationRow>,
): ReadonlyArray<MigrationRow> {
  return lacksScheduledTaskPendingOutcome(recorded.map((row) => row.id))
    ? [...recorded, { id: 164, name: "ScheduledTaskPendingOutcome" }]
    : recorded;
}

export const reconcileScheduledTaskPendingOutcomeId = Effect.fn(
  "reconcileScheduledTaskPendingOutcomeId",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return;
  const rows = yield* sql<{ readonly id: number }>`
    SELECT migration_id AS id FROM effect_sql_migrations WHERE migration_id >= 164
  `;
  if (!lacksScheduledTaskPendingOutcome(rows.map((row) => row.id))) return;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* ScheduledTaskPendingOutcome;
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (164, 'ScheduledTaskPendingOutcome')
      `;
    }),
  );
});

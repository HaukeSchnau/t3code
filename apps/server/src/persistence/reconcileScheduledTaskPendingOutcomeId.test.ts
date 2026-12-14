import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest, runMigrations } from "./Migrations.ts";

it.effect("upgrades a main ledger that recorded 165 and 166 without 164", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 166 });
    yield* sql`ALTER TABLE scheduled_tasks DROP COLUMN pending_outcome_thread_id`;
    yield* sql`ALTER TABLE scheduled_tasks DROP COLUMN pending_outcome_message_id`;
    yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 164`;

    yield* runMigrations();

    const history = yield* sql<{ readonly migration_id: number; readonly name: string }>`
      SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
    `;
    assert.deepStrictEqual(
      history.map((row) => [row.migration_id, row.name] as const),
      migrationManifest,
    );
    const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`;
    assert.isTrue(columns.some((column) => column.name === "pending_outcome_thread_id"));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("upgrades a ledger at this build's head that lacks 164", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* sql`ALTER TABLE scheduled_tasks DROP COLUMN pending_outcome_thread_id`;
    yield* sql`ALTER TABLE scheduled_tasks DROP COLUMN pending_outcome_message_id`;
    yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 164`;
    const recorded164 = sql`SELECT 1 FROM effect_sql_migrations WHERE migration_id = 164`;

    yield* runMigrations();

    assert.lengthOf(yield* recorded164, 1);
    const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`;
    assert.isTrue(columns.some((column) => column.name === "pending_outcome_thread_id"));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

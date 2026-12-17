/**
 * A thread's rows, copied from one environment's store to another's when the thread moves
 * (patches/capsules.md). Rows, not events: T3 prunes events after a day and can't rebuild
 * projections from them.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/** Every table holding a thread's rows, with the column that names the thread. */
const THREAD_TABLES = [
  ["orchestration_v2_projection_threads", "thread_id"],
  ["orchestration_v2_projection_runs", "thread_id"],
  ["orchestration_v2_projection_run_attempts", "thread_id"],
  ["orchestration_v2_projection_nodes", "thread_id"],
  ["orchestration_v2_projection_provider_sessions", "thread_id"],
  ["orchestration_v2_projection_provider_session_bindings", "thread_id"],
  ["orchestration_v2_projection_provider_threads", "thread_id"],
  ["orchestration_v2_projection_provider_turns", "thread_id"],
  ["orchestration_v2_projection_runtime_requests", "thread_id"],
  ["orchestration_v2_projection_messages", "thread_id"],
  ["orchestration_v2_projection_plans", "thread_id"],
  // Triggers keep the turn and thread item counts from these rows, so the counts aren't copied.
  ["orchestration_v2_projection_turn_items", "thread_id"],
  ["orchestration_v2_turn_item_positions", "thread_id"],
  ["orchestration_v2_projection_checkpoint_scopes", "thread_id"],
  ["orchestration_v2_projection_checkpoints", "thread_id"],
  ["orchestration_v2_projection_context_handoffs", "thread_id"],
  ["orchestration_v2_projection_context_transfers", "target_thread_id"],
  ["orchestration_v2_projection_subagents", "thread_id"],
  ["agent_watches", "watcher_thread_id"],
  ["scheduled_tasks", "thread_id"],
  ["html_renders", "thread_id"],
  ["html_render_state", "thread_id"],
  ["html_render_grants", "thread_id"],
  ["mcp_app_model_context", "thread_id"],
] as const;

const THREAD_ROW_TABLE = "orchestration_v2_projection_threads";

type Cell = string | number | null | { readonly $base64: string };
export type CapsuleRow = Readonly<Record<string, Cell>>;

export const CapsuleRecord = Schema.Struct({
  version: Schema.Literal(1),
  threadId: Schema.String,
  tables: Schema.Record(
    Schema.String,
    Schema.Array(
      Schema.Record(
        Schema.String,
        Schema.Union([
          Schema.String,
          Schema.Number,
          Schema.Null,
          Schema.Struct({ $base64: Schema.String }),
        ]),
      ),
    ),
  ),
});
export type CapsuleRecord = typeof CapsuleRecord.Type;

export class CapsuleRecordError extends Schema.TaggedError<CapsuleRecordError>()(
  "CapsuleRecordError",
  { message: Schema.String },
) {}

const fail = (message: string) => new CapsuleRecordError({ message });

const PayloadJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodePayloadJson = Schema.decodeUnknownEffect(PayloadJson);
const encodePayloadJson = Schema.encodeEffect(PayloadJson);
const isCapsuleRecordError = Schema.is(CapsuleRecordError);
const decodePayload = (text: unknown) =>
  decodePayloadJson(text).pipe(
    Effect.mapError(() => fail("A thread row's payload is not readable.")),
  );
const encodePayload = (payload: Record<string, unknown>) =>
  encodePayloadJson(payload).pipe(
    Effect.mapError(() => fail("A thread row's payload can't be written.")),
  );

/** SQLite's own message, which the SQL error wraps. */
function sqlCause(error: { readonly cause?: unknown; readonly message?: string }): string {
  return error.cause instanceof Error ? error.cause.message : (error.message ?? String(error));
}

function toCell(value: unknown): Cell {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Uint8Array) return { $base64: Buffer.from(value).toString("base64") };
  return String(value);
}

function fromCell(cell: Cell): string | number | null | Uint8Array {
  return cell !== null && typeof cell === "object"
    ? new Uint8Array(Buffer.from(cell.$base64, "base64"))
    : cell;
}

/** Every row the thread has in this store. */
export const exportThreadRecord = Effect.fn("CapsuleRecord.export")(function* (threadId: string) {
  const sql = yield* SqlClient.SqlClient;
  const tables: Record<string, ReadonlyArray<CapsuleRow>> = {};
  for (const [table, column] of THREAD_TABLES) {
    const rows = yield* sql
      .unsafe<Record<string, unknown>>(`SELECT * FROM ${table} WHERE ${column} = ?`, [threadId])
      .pipe(Effect.mapError((cause) => fail(`Could not read ${table}: ${String(cause)}`)));
    tables[table] = rows.map((row) =>
      Object.fromEntries(Object.entries(row).map(([key, value]) => [key, toCell(value)])),
    );
  }
  if ((tables[THREAD_ROW_TABLE] ?? []).length !== 1) {
    return yield* fail(`Thread ${threadId} is not in this store.`);
  }
  return { version: 1, threadId, tables } satisfies CapsuleRecord;
});

/**
 * Writes one or more collaborating threads' rows here in a single SQLite transaction. Each thread
 * row gets this host's project and `rewritePayload`'s changes. A thread already here is replaced
 * only while it is a redirect left by an earlier move away from this host.
 */
export const importThreadRecords = Effect.fn("CapsuleRecord.importMany")(function* (input: {
  readonly entries: ReadonlyArray<{
    readonly record: CapsuleRecord;
    readonly rewritePayload: (payload: Record<string, unknown>) => Record<string, unknown>;
  }>;
  readonly projectId: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const run = <A extends object = Record<string, unknown>>(
    query: string,
    params: ReadonlyArray<string | number | null | Uint8Array> = [],
  ) =>
    sql
      .unsafe<A>(query, params)
      .pipe(
        Effect.mapError((cause) =>
          fail(`The store refused the thread (${query.slice(0, 60)}…): ${sqlCause(cause)}`),
        ),
      );

  yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const columnsByTable = new Map<string, ReadonlySet<string>>();
        for (const { record } of input.entries) {
          const threadRows = record.tables[THREAD_ROW_TABLE] ?? [];
          if (threadRows.length !== 1 || threadRows[0]?.["thread_id"] !== record.threadId) {
            return yield* fail(
              `Capsule record for thread ${record.threadId} must contain exactly one ${THREAD_ROW_TABLE} row matching its threadId.`,
            );
          }
        }
        for (const { record, rewritePayload } of input.entries) {
          const existing = yield* run<{ readonly payload_json: string }>(
            `SELECT payload_json FROM ${THREAD_ROW_TABLE} WHERE thread_id = ?`,
            [record.threadId],
          );
          if (existing.length > 0) {
            const payload = yield* decodePayload(existing[0]!.payload_json);
            const move = payload["move"] as { readonly state?: string } | undefined;
            if (move?.state !== "moved") {
              return yield* fail("This host already runs the thread.");
            }
            for (const [table, column] of THREAD_TABLES) {
              yield* run(`DELETE FROM ${table} WHERE ${column} = ?`, [record.threadId]);
            }
          }
          for (const [table] of THREAD_TABLES) {
            const rows = record.tables[table] ?? [];
            if (rows.length === 0) continue;
            let columns = columnsByTable.get(table);
            if (columns === undefined) {
              columns = new Set(
                (yield* run<{ readonly name: string }>(`SELECT name FROM pragma_table_info(?)`, [
                  table,
                ])).map((column) => column.name),
              );
              columnsByTable.set(table, columns);
            }
            for (const source of rows) {
              const row: Record<string, Cell> = { ...source };
              if (table === "scheduled_tasks" && row["project_id"] !== null) {
                row["project_id"] = input.projectId;
              }
              if (table === THREAD_ROW_TABLE) {
                const payload = rewritePayload({
                  ...(yield* decodePayload(row["payload_json"])),
                  projectId: input.projectId,
                });
                row["payload_json"] = yield* encodePayload(payload);
                row["project_id"] = input.projectId;
              }
              const unknown = Object.entries(row).filter(
                ([column, value]) => !columns.has(column) && value !== null,
              );
              if (unknown.length > 0) {
                return yield* fail(
                  `This host's T3 is older than the source's: ${table} has no ${unknown.map(([column]) => column).join(", ")}.`,
                );
              }
              const kept = Object.entries(row).filter(([column]) => columns.has(column));
              yield* run(
                `INSERT INTO ${table} (${kept.map(([column]) => `"${column}"`).join(", ")}) VALUES (${kept.map(() => "?").join(", ")})`,
                kept.map(([, value]) => fromCell(value)),
              );
            }
          }
        }
      }),
    )
    .pipe(
      Effect.mapError((cause) =>
        isCapsuleRecordError(cause)
          ? cause
          : fail(`The store refused the thread: ${String(cause)}`),
      ),
    );
});

/**
 * Writes a single thread's rows here in one transaction.
 */
export const importThreadRecord = (input: {
  readonly record: CapsuleRecord;
  readonly projectId: string;
  readonly rewritePayload: (payload: Record<string, unknown>) => Record<string, unknown>;
}) =>
  importThreadRecords({
    entries: [{ record: input.record, rewritePayload: input.rewritePayload }],
    projectId: input.projectId,
  });

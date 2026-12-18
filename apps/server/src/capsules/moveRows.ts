import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import * as Metrics from "../observability/Metrics.ts";

export type Role = "source" | "target";
export type MoveRow = {
  readonly move_id: string;
  readonly role: Role;
  readonly thread_id: string;
  readonly peer_environment_id: string;
  readonly peer_label: string;
  readonly root: string;
  readonly world: string;
  readonly state: string;
  readonly detail_json: string;
  readonly error: string | null;
};

export const MoveTrigger = Schema.Literals(["user", "agent", "rebalance"]);
export type MoveTrigger = typeof MoveTrigger.Type;

export const Detail = Schema.Struct({
  reason: Schema.optional(Schema.String),
  trigger: Schema.optional(MoveTrigger),
  projectId: Schema.optional(Schema.String),
  closedTerminals: Schema.optional(Schema.Number),
  residue: Schema.optional(Schema.Array(Schema.Unknown)),
  continuation: Schema.optional(Schema.String),
  kind: Schema.optional(Schema.Literals(["worldfs", "task"])),
  slug: Schema.optional(Schema.String),
  sourceRoot: Schema.optional(Schema.String),
  sourceAltRoot: Schema.optional(Schema.String),
  threadIds: Schema.optional(Schema.Array(Schema.String)),
  /** When the row last entered each state, by state. */
  steps: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /** The state the row was in when its first error came. */
  failedStep: Schema.optional(Schema.String),
  /** The capsule's size. */
  bytes: Schema.optional(Schema.Number),
});
export type Detail = typeof Detail.Type;
const DetailJson = Schema.fromJsonString(Detail);
export const decodeDetail = Schema.decodeUnknownSync(DetailJson);
export const encodeDetail = Schema.encodeSync(DetailJson);

/** The `capsule_moves` rows a host keeps for each move it takes part in. */
export const makeMoveRows = (sql: SqlClient.SqlClient) => {
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const readRow = (moveId: string, role: Role) =>
    sql<MoveRow>`SELECT * FROM capsule_moves WHERE move_id = ${moveId} AND role = ${role}`.pipe(
      Effect.map((rows) => rows[0]),
      Effect.orDie,
    );

  const insertRow = Effect.fn("ThreadMoves.insertRow")(function* (row: Omit<MoveRow, "error">) {
    const at = yield* now;
    const detail = encodeDetail({ ...decodeDetail(row.detail_json), steps: { [row.state]: at } });
    yield* sql`
        INSERT INTO capsule_moves (move_id, role, thread_id, peer_environment_id, peer_label, root,
          world, state, detail_json, error, created_at, updated_at)
        VALUES (${row.move_id}, ${row.role}, ${row.thread_id}, ${row.peer_environment_id},
          ${row.peer_label}, ${row.root}, ${row.world}, ${row.state}, ${detail}, NULL,
          ${at}, ${at})
      `;
  }, Effect.orDie);

  /**
   * Keeps the first error, since later states of an undone move only repeat or drop it, and counts
   * the move once on its source: when it is done, or when its first error decides it won't land.
   */
  const setRowState = Effect.fn("ThreadMoves.setRowState")(function* (
    moveId: string,
    role: Role,
    state: string,
    error?: string,
  ) {
    const row = yield* readRow(moveId, role);
    if (row === undefined) return;
    const at = yield* now;
    const detail = decodeDetail(row.detail_json);
    const firstError = row.error === null && error !== undefined;
    const next: Detail = {
      ...detail,
      steps: { ...detail.steps, [state]: at },
      ...(firstError ? { failedStep: row.state } : {}),
    };
    yield* sql`
        UPDATE capsule_moves
        SET state = ${state}, error = ${row.error ?? error ?? null},
          detail_json = ${encodeDetail(next)}, updated_at = ${at}
        WHERE move_id = ${moveId} AND role = ${role}
      `;
    if (role !== "source" || !(firstError || (state === "done" && row.state !== "done"))) return;
    yield* Metrics.increment(Metrics.capsuleMovesTotal, {
      outcome: firstError ? "aborted" : "done",
      failedStep: firstError ? row.state : undefined,
      trigger: detail.trigger,
    });
  }, Effect.orDie);

  const updateDetail = Effect.fn("ThreadMoves.updateDetail")(function* (
    moveId: string,
    role: Role,
    patch: Partial<Detail>,
  ) {
    const row = yield* readRow(moveId, role);
    if (row === undefined) return;
    yield* sql`
      UPDATE capsule_moves SET detail_json = ${encodeDetail({ ...decodeDetail(row.detail_json), ...patch })}
      WHERE move_id = ${moveId} AND role = ${role}
    `;
  }, Effect.orDie);

  return { readRow, insertRow, setRowState, updateDetail };
};

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const UnknownJson = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownSync(UnknownJson);
const encodeJson = Schema.encodeSync(UnknownJson);

const items = (json: string | null): ReadonlyArray<unknown> => {
  const parsed = json === null ? null : decodeJson(json);
  return Array.isArray(parsed) ? parsed : [];
};

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null
    ? (value as { readonly [key: string]: unknown })[key]
    : undefined;

const text = (value: unknown, key: string): string | undefined => {
  const found = field(value, key);
  return typeof found === "string" && found.length > 0 ? found : undefined;
};

/** The run or page that raised an ask, keyed the way `owners` below keys them. */
const ownerKey = (ask: unknown): string | undefined => {
  const source = field(ask, "source");
  const renderId = text(source, "renderId");
  if (text(source, "type") === "page" && renderId !== undefined) return `page:${renderId}`;
  const runId = text(source, "runId");
  return runId === undefined ? undefined : `run:${runId}`;
};

// Fork (patches/needs-you.md): subagents, side chats and forks once copied their source's asks
// when they were created. A copy was raised before its thread existed, and either keeps the id of
// an ask its source still holds or names a run or page of another thread. An ask whose owner
// can't be told stays. Every copy is decided against the threads as stored before this migration,
// so a subagent of a subagent loses its copies too.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const children = yield* sql<{
    readonly thread_id: string;
    readonly created_at: string | null;
    readonly asks_json: string;
    readonly source_asks_json: string | null;
  }>`
    SELECT
      child.thread_id,
      json_extract(child.payload_json, '$.createdAt') AS created_at,
      json_extract(child.payload_json, '$.asks') AS asks_json,
      CASE WHEN json_valid(source.payload_json) THEN
        CASE WHEN json_type(source.payload_json, '$.asks') = 'array'
          THEN json_extract(source.payload_json, '$.asks') END
      END AS source_asks_json
    FROM orchestration_v2_projection_threads AS child
    LEFT JOIN orchestration_v2_projection_threads AS source
      ON source.thread_id = CASE WHEN json_valid(child.payload_json)
        THEN json_extract(child.payload_json, '$.lineage.parentThreadId') END
    WHERE CASE WHEN json_valid(child.payload_json) THEN
      json_type(child.payload_json, '$.asks') = 'array'
        AND json_extract(child.payload_json, '$.lineage.parentThreadId') IS NOT NULL
      ELSE 0 END
  `;
  const candidates = children.map((child) => ({ child, asks: items(child.asks_json) }));
  const keys = candidates
    .flatMap(({ asks }) => asks.map(ownerKey))
    .filter((key) => key !== undefined);
  const runIds = [
    ...new Set(keys.filter((key) => key.startsWith("run:")).map((key) => key.slice(4))),
  ];
  const renderIds = [
    ...new Set(keys.filter((key) => key.startsWith("page:")).map((key) => key.slice(5))),
  ];
  const owners = new Map<string, string>();
  if (runIds.length > 0) {
    for (const row of yield* sql<{ readonly run_id: string; readonly thread_id: string }>`
      SELECT run_id, thread_id FROM orchestration_v2_projection_runs WHERE run_id IN ${sql.in(runIds)}
    `) {
      owners.set(`run:${row.run_id}`, row.thread_id);
    }
  }
  if (renderIds.length > 0) {
    for (const row of yield* sql<{ readonly render_id: string; readonly thread_id: string }>`
      SELECT render_id, thread_id FROM html_renders WHERE render_id IN ${sql.in(renderIds)}
    `) {
      owners.set(`page:${row.render_id}`, row.thread_id);
    }
  }

  for (const { child, asks } of candidates) {
    const createdAt = Date.parse(child.created_at ?? "");
    if (Number.isNaN(createdAt) || asks.length === 0) continue;
    const sourceAskIds = new Set(
      items(child.source_asks_json)
        .map((ask) => text(ask, "id"))
        .filter((id) => id !== undefined),
    );
    const copied = (ask: unknown) => {
      const raisedAt = Date.parse(text(ask, "raisedAt") ?? "");
      if (Number.isNaN(raisedAt) || raisedAt >= createdAt) return false;
      const id = text(ask, "id");
      if (id !== undefined && sourceAskIds.has(id)) return true;
      const key = ownerKey(ask);
      const owner = key === undefined ? undefined : owners.get(key);
      return owner !== undefined && owner !== child.thread_id;
    };
    const own = asks.filter((ask) => !copied(ask));
    if (own.length === asks.length) continue;
    yield* own.length === 0
      ? sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_remove(payload_json, '$.asks')
          WHERE thread_id = ${child.thread_id}
        `
      : sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.asks', json(${encodeJson(own)}))
          WHERE thread_id = ${child.thread_id}
        `;
  }
});

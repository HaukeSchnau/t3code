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

/** The page and the run an ask names, keyed the way `owners` below keys them. */
const ownerKeys = (ask: unknown): ReadonlyArray<string> => {
  const source = field(ask, "source");
  const renderId = text(source, "type") === "page" ? text(source, "renderId") : undefined;
  const runId = text(source, "runId");
  return [
    ...(renderId === undefined ? [] : [`page:${renderId}`]),
    ...(runId === undefined ? [] : [`run:${runId}`]),
  ];
};

// Keeps each lookup well under SQLite's limit on bound parameters.
const batches = <A>(values: ReadonlyArray<A>): ReadonlyArray<ReadonlyArray<A>> =>
  Array.from({ length: Math.ceil(values.length / 500) }, (_, index) =>
    values.slice(index * 500, (index + 1) * 500),
  );

// Fork (patches/needs-you.md): forks once copied their source's asks. A copy was raised before its
// thread existed and holds a source ask's id or names another thread's page or run; asks naming
// their own thread's page or run, or no known owner, stay. Sources are read as stored before this
// migration, so nested subagents lose their copies too.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const children = yield* sql<{
    readonly thread_id: string;
    readonly created_at: string;
    readonly asks_json: string;
    readonly source_asks_json: string | null;
  }>`
    SELECT
      child.thread_id,
      child.created_at,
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
  const candidates = children.flatMap((child) => {
    const createdAt = Date.parse(child.created_at);
    const asks = items(child.asks_json);
    if (Number.isNaN(createdAt) || asks.length === 0) return [];
    const early = (ask: unknown) => Date.parse(text(ask, "raisedAt") ?? "") < createdAt;
    const sourceAskIds = new Set(
      items(child.source_asks_json)
        .map((ask) => text(ask, "id"))
        .filter((id) => id !== undefined),
    );
    return [{ child, asks, early, sourceAskIds }];
  });
  const keys = new Set(
    candidates.flatMap(({ asks, early }) => asks.filter(early).flatMap(ownerKeys)),
  );
  const ids = (prefix: string) =>
    [...keys].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
  const owners = new Map<string, string>();
  for (const batch of batches(ids("run:"))) {
    for (const row of yield* sql<{ readonly run_id: string; readonly thread_id: string }>`
      SELECT run_id, thread_id FROM orchestration_v2_projection_runs WHERE run_id IN ${sql.in(batch)}
    `) {
      owners.set(`run:${row.run_id}`, row.thread_id);
    }
  }
  for (const batch of batches(ids("page:"))) {
    for (const row of yield* sql<{ readonly render_id: string; readonly thread_id: string }>`
      SELECT render_id, thread_id FROM html_renders WHERE render_id IN ${sql.in(batch)}
    `) {
      owners.set(`page:${row.render_id}`, row.thread_id);
    }
  }

  for (const { child, asks, early, sourceAskIds } of candidates) {
    const copied = (ask: unknown) => {
      if (!early(ask)) return false;
      const askOwners = ownerKeys(ask).flatMap((key) => {
        const owner = owners.get(key);
        return owner === undefined ? [] : [owner];
      });
      if (askOwners.includes(child.thread_id)) return false;
      const id = text(ask, "id");
      return (id !== undefined && sourceAskIds.has(id)) || askOwners.length > 0;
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

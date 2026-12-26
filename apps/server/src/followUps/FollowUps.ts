import {
  FOLLOW_UP_EXPIRY_DAYS,
  FOLLOW_UP_FLOW_WEEKS,
  FOLLOW_UP_NEXT_MAX_LENGTH,
  type FollowUp,
  type FollowUpFlowWeek,
  FollowUpActor,
  FollowUpError,
  FollowUpFields,
  FollowUpId,
  FollowUpLane,
  FollowUpLink,
  type FollowUpMap,
  FollowUpOrigin,
  FollowUpPriority,
  FollowUpSighting,
  FollowUpStatus,
  FollowUpThreadRef,
  FollowUpType,
  FollowUpTypeField,
  type FollowUpChange,
  type FollowUpCounts,
  type FollowUpSaveInput,
  type FollowUpsSnapshot,
  type FollowUpsSubscribeInput,
} from "@t3tools/contracts/followUps";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { ServerConfig } from "../config.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as FollowUpMapReader from "./FollowUpMap.ts";

export interface FollowUpSearchInput {
  readonly query?: string | undefined;
  readonly ids?: ReadonlyArray<FollowUpId> | undefined;
  /** Defaults to open and picked-up follow-ups. */
  readonly statuses?: ReadonlyArray<FollowUpStatus> | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly type?: string | undefined;
  readonly lanes?: ReadonlyArray<FollowUpLane> | undefined;
  readonly priorities?: ReadonlyArray<FollowUpPriority> | undefined;
  /** The parent's children; null keeps only follow-ups that are part of none. */
  readonly parentId?: FollowUpId | null | undefined;
  readonly blocked?: boolean | undefined;
  readonly limit?: number | undefined;
}

/** Agents add sightings; the user's own changes already count as activity. */
export interface FollowUpSaveRequest extends FollowUpSaveInput {
  readonly seenAgain?: { readonly note: string; readonly origin: FollowUpOrigin | null };
}

export interface FollowUpMatch {
  readonly followUp: FollowUp;
  readonly score: number;
}

export interface FollowUpTypeInput {
  readonly name: string;
  readonly description: string;
  readonly fields: ReadonlyArray<FollowUpTypeField>;
}

export class FollowUps extends Context.Service<
  FollowUps,
  {
    readonly snapshot: (
      input: FollowUpsSubscribeInput,
    ) => Effect.Effect<FollowUpsSnapshot, FollowUpError>;
    readonly subscribe: (
      input: FollowUpsSubscribeInput,
    ) => Stream.Stream<FollowUpsSnapshot, FollowUpError>;
    readonly search: (
      input: FollowUpSearchInput,
    ) => Effect.Effect<ReadonlyArray<FollowUpMatch>, FollowUpError>;
    readonly save: (
      input: FollowUpSaveRequest,
      actor: FollowUpActor,
    ) => Effect.Effect<FollowUp, FollowUpError>;
    readonly history: (
      id: FollowUpId,
    ) => Effect.Effect<ReadonlyArray<FollowUpChange>, FollowUpError>;
    readonly types: Effect.Effect<ReadonlyArray<FollowUpType>, FollowUpError>;
    /** Open follow-ups per lane, whatever a search keeps. */
    readonly counts: Effect.Effect<FollowUpCounts, FollowUpError>;
    /** The home's map of machines and services, null when it has none. */
    readonly map: Effect.Effect<FollowUpMap | null>;
    /** Defines a type and saves a follow-up in one transaction; either may be left out. */
    readonly apply: (
      input: { readonly defineType?: FollowUpTypeInput; readonly save?: FollowUpSaveRequest },
      actor: FollowUpActor,
    ) => Effect.Effect<
      { readonly type?: FollowUpType; readonly followUp?: FollowUp },
      FollowUpError
    >;
  }
>()("t3/followUps/FollowUps") {}

const Row = Schema.Struct({
  id: FollowUpId,
  title: Schema.String,
  body: Schema.String,
  status: FollowUpStatus,
  due_at: Schema.NullOr(Schema.String),
  condition: Schema.NullOr(Schema.String),
  tags_json: Schema.fromJsonString(Schema.Array(Schema.String)),
  links_json: Schema.fromJsonString(Schema.Array(FollowUpLink)),
  type: Schema.NullOr(Schema.String),
  fields_json: Schema.fromJsonString(FollowUpFields),
  origin_json: Schema.NullOr(Schema.fromJsonString(FollowUpOrigin)),
  picked_up_thread_json: Schema.NullOr(Schema.fromJsonString(FollowUpThreadRef)),
  result: Schema.NullOr(Schema.String),
  merged_into: Schema.NullOr(FollowUpId),
  returned_at: Schema.NullOr(Schema.String),
  created_by_json: Schema.fromJsonString(FollowUpActor),
  created_at: Schema.String,
  updated_at: Schema.String,
  closed_at: Schema.NullOr(Schema.String),
  lane: Schema.NullOr(FollowUpLane),
  summary: Schema.NullOr(Schema.String),
  next_step: Schema.NullOr(Schema.String),
  touches_json: Schema.fromJsonString(Schema.Array(Schema.String)),
  parent_id: Schema.NullOr(FollowUpId),
  depends_on_json: Schema.fromJsonString(Schema.Array(FollowUpId)),
  priority: Schema.NullOr(FollowUpPriority),
  sightings_json: Schema.fromJsonString(Schema.Array(FollowUpSighting)),
  last_activity_at: Schema.NullOr(Schema.String),
  expired_at: Schema.NullOr(Schema.String),
  news_at: Schema.NullOr(Schema.String),
});
const decodeRow = Schema.decodeUnknownEffect(Row);

/** What a row keeps; the rest of a follow-up comes from the rows around it. */
type Stored = Omit<FollowUp, "blocks" | "blocked" | "childCounts">;

/** The columns that relate follow-ups, read for every row without the heavy ones. */
const RelationRow = Schema.Struct({
  id: FollowUpId,
  title: Schema.String,
  status: FollowUpStatus,
  parent_id: Schema.NullOr(FollowUpId),
  depends_on_json: Schema.fromJsonString(Schema.Array(FollowUpId)),
  merged_into: Schema.NullOr(FollowUpId),
});
const decodeRelationRows = Schema.decodeUnknownEffect(Schema.Array(RelationRow));
type Relation = typeof RelationRow.Type;
const encodeRow = Schema.encodeEffect(Row);

const TypeRow = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  fields_json: Schema.fromJsonString(Schema.Array(FollowUpTypeField)),
  updated_at: Schema.String,
});
const decodeTypeRow = Schema.decodeUnknownEffect(TypeRow);

const FlowRow = Schema.Struct({
  week: Schema.String,
  kind: Schema.Literals(["written", "done", "dropped"]),
  count: Schema.Number,
});
type FlowRow = typeof FlowRow.Type;
const decodeFlowRows = Schema.decodeUnknownEffect(Schema.Array(FlowRow));

const DAY_MS = 24 * 60 * 60 * 1_000;

/** The Mondays (UTC) of the flow's weeks, oldest first, ending with the current week's. */
const flowWeeks = (now: DateTime.Utc): ReadonlyArray<string> => {
  const ms = DateTime.toEpochMillis(now);
  const today = Math.floor(ms / DAY_MS) * DAY_MS;
  // 1970-01-01 was a Thursday, so Mondays are 4 days off the epoch's weekday cycle.
  const monday = today - ((Math.floor(today / DAY_MS) + 3) % 7) * DAY_MS;
  return Array.from({ length: FOLLOW_UP_FLOW_WEEKS }, (_, index) =>
    DateTime.formatIsoDateUtc(
      DateTime.makeUnsafe(monday - (FOLLOW_UP_FLOW_WEEKS - 1 - index) * 7 * DAY_MS),
    ),
  );
};
const encodeTypeFields = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(FollowUpTypeField)),
);

const ChangeRow = Schema.Struct({
  follow_up_id: FollowUpId,
  at: Schema.String,
  actor_json: Schema.fromJsonString(FollowUpActor),
  summary: Schema.String,
});
const decodeChangeRow = Schema.decodeUnknownEffect(ChangeRow);
const encodeActor = Schema.encodeEffect(Schema.fromJsonString(FollowUpActor));

const fromRow = (row: typeof Row.Type): Stored => ({
  id: row.id,
  title: row.title,
  body: row.body,
  status: row.status,
  dueAt: row.due_at,
  condition: row.condition,
  tags: row.tags_json,
  links: row.links_json,
  type: row.type,
  fields: row.fields_json,
  origin: row.origin_json,
  pickedUpThread: row.picked_up_thread_json,
  result: row.result,
  mergedInto: row.merged_into,
  returnedAt: row.returned_at,
  createdBy: row.created_by_json,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  closedAt: row.closed_at,
  lane: row.lane,
  summary: row.summary,
  next: row.next_step,
  touches: row.touches_json,
  parentId: row.parent_id,
  dependsOn: row.depends_on_json,
  priority: row.priority,
  sightings: row.sightings_json,
  lastActivityAt: row.last_activity_at ?? row.created_at,
  expiredAt: row.expired_at,
  newsAt: row.news_at ?? row.created_at,
});

const toRow = (followUp: Stored): typeof Row.Type => ({
  id: followUp.id,
  title: followUp.title,
  body: followUp.body,
  status: followUp.status,
  due_at: followUp.dueAt,
  condition: followUp.condition,
  tags_json: followUp.tags,
  links_json: followUp.links,
  type: followUp.type,
  fields_json: followUp.fields,
  origin_json: followUp.origin,
  picked_up_thread_json: followUp.pickedUpThread,
  result: followUp.result,
  merged_into: followUp.mergedInto,
  returned_at: followUp.returnedAt,
  created_by_json: followUp.createdBy,
  created_at: followUp.createdAt,
  updated_at: followUp.updatedAt,
  closed_at: followUp.closedAt,
  lane: followUp.lane,
  summary: followUp.summary,
  next_step: followUp.next,
  touches_json: followUp.touches,
  parent_id: followUp.parentId,
  depends_on_json: followUp.dependsOn,
  priority: followUp.priority,
  sightings_json: followUp.sightings,
  last_activity_at: followUp.lastActivityAt,
  expired_at: followUp.expiredAt,
  news_at: followUp.newsAt,
});

const CLOSED_STATUSES: ReadonlySet<FollowUpStatus> = new Set(["done", "dropped", "merged"]);
const ACTIVE_STATUSES: ReadonlyArray<FollowUpStatus> = ["open", "picked_up"];
const CLOSED_SNAPSHOT_LIMIT = 200;
const isActive = (status: FollowUpStatus) => !CLOSED_STATUSES.has(status);

const EXPIRY_MS = FOLLOW_UP_EXPIRY_DAYS * 24 * 60 * 60 * 1_000;
export const EXPIRY_RESULT = `Expired after ${FOLLOW_UP_EXPIRY_DAYS} days without a sighting or an action from you. A seen-again reopens it.`;
const EXPIRY_ACTOR: FollowUpActor = { kind: "expiry", thread: null };

const listWords = (words: ReadonlyArray<string>) =>
  words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

const graphOf = (relations: ReadonlyArray<Relation>) => {
  const byId = new Map(relations.map((relation) => [relation.id, relation]));
  const children = new Map<FollowUpId, Array<Relation>>();
  const dependents = new Map<FollowUpId, Array<FollowUpId>>();
  for (const relation of relations) {
    if (relation.parent_id !== null) {
      children.set(relation.parent_id, [...(children.get(relation.parent_id) ?? []), relation]);
    }
    for (const dependency of relation.depends_on_json) {
      dependents.set(dependency, [...(dependents.get(dependency) ?? []), relation.id]);
    }
  }
  return { byId, children, dependents };
};
type Graph = ReturnType<typeof graphOf>;

const derive = (graph: Graph, followUp: Stored): FollowUp => {
  const children = graph.children.get(followUp.id) ?? [];
  return {
    ...followUp,
    blocks: graph.dependents.get(followUp.id) ?? [],
    blocked: followUp.dependsOn.some((dependency) => {
      const relation = graph.byId.get(dependency);
      return relation !== undefined && isActive(relation.status);
    }),
    childCounts: {
      open: children.filter((child) => isActive(child.status)).length,
      total: children.length,
    },
  };
};

/** Open descendants, deepest first, so closing them in order never leaves an open child. */
const openDescendants = (graph: Graph, id: FollowUpId) => {
  const seen = new Set<FollowUpId>([id]);
  const collect = (parent: FollowUpId): Array<Relation> =>
    (graph.children.get(parent) ?? []).flatMap((child) => {
      if (seen.has(child.id)) return [];
      seen.add(child.id);
      return [...collect(child.id), ...(isActive(child.status) ? [child] : [])];
    });
  return collect(id);
};

/** The chain of dependencies from `dependsOn` back to `id`, when there is one. */
const dependencyCycle = (graph: Graph, id: FollowUpId, dependsOn: ReadonlyArray<FollowUpId>) => {
  const seen = new Set<FollowUpId>();
  const stack = dependsOn.map((dependency) => [dependency]);
  for (let path = stack.pop(); path !== undefined; path = stack.pop()) {
    const head = path.at(-1)!;
    if (head === id) return path;
    if (seen.has(head)) continue;
    seen.add(head);
    for (const next of graph.byId.get(head)?.depends_on_json ?? []) stack.push([...path, next]);
  }
  return null;
};

const isUnder = (graph: Graph, id: FollowUpId, parentId: FollowUpId) => {
  const seen = new Set<FollowUpId>();
  for (
    let current: FollowUpId | null = parentId;
    current !== null && !seen.has(current);
    current = graph.byId.get(current)?.parent_id ?? null
  ) {
    if (current === id) return true;
    seen.add(current);
  }
  return false;
};

const sameList = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

const distinct = <A extends string>(values: ReadonlyArray<A>) => [
  ...new Set(values.map((value) => value.trim() as A).filter((value) => value !== "")),
];

const textOrNull = (value: string | null) => {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
};

const isFollowUpError = Schema.is(FollowUpError);
const fail = (message: string) => new FollowUpError({ message });
const noFollowUp = (id: FollowUpId) =>
  new FollowUpError({
    message: `There is no follow-up ${id} in this home. A follow-up's link names the home that keeps it.`,
    missing: id,
  });
const failWith =
  (message: string) =>
  (cause: unknown): FollowUpError =>
    new FollowUpError({ message, cause });

/** Tags compare case-insensitively and keep their first spelling. */
const normalizeTags = (tags: ReadonlyArray<string>) => {
  const seen = new Map<string, string>();
  for (const tag of tags) {
    const trimmed = tag.trim();
    if (trimmed !== "" && !seen.has(trimmed.toLowerCase()))
      seen.set(trimmed.toLowerCase(), trimmed);
  }
  return [...seen.values()];
};

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "for",
  "from",
  "how",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
]);

export const searchTerms = (query: string) => [
  ...new Set(
    query
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((term) => term.length > 1 && !STOP_WORDS.has(term)),
  ),
];

/** Title hits weigh most, then tags, type and touches, then the rest. */
const scoreFollowUp = (followUp: FollowUp, terms: ReadonlyArray<string>) => {
  if (terms.length === 0) return 0;
  const title = followUp.title.toLowerCase();
  const labels = [...followUp.tags, ...followUp.touches, followUp.type ?? ""]
    .join(" ")
    .toLowerCase();
  const rest = [
    followUp.summary,
    followUp.next,
    followUp.body,
    followUp.condition,
    JSON.stringify(followUp.fields),
    followUp.origin?.quote,
    ...followUp.sightings.map((sighting) => sighting.note),
  ]
    .join(" ")
    .toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (title.includes(term)) score += 3;
    else if (labels.includes(term)) score += 2;
    else if (rest.includes(term)) score += 1;
  }
  return score / (3 * terms.length);
};

/** Stored as UTC ISO text, so the due scan can compare dates as strings. */
const normalizeDate = (value: string) =>
  Option.match(DateTime.make(value), {
    onNone: () =>
      Effect.fail(
        fail(`"${value}" is not a date. Use an ISO date-time such as 2026-12-01T09:00:00Z.`),
      ),
    onSome: (date) => Effect.succeed(DateTime.formatIso(date)),
  });

const STATUS_WORDS: Record<FollowUpStatus, string> = {
  open: "open",
  picked_up: "picked up",
  done: "done",
  dropped: "dropped",
  merged: "merged",
};

const describeChanges = (before: Stored, after: Stored) => {
  const parts: Array<string> = [];
  const statusChanged = before.status !== after.status;
  const pickedUpIn =
    after.pickedUpThread !== null &&
    JSON.stringify(before.pickedUpThread) !== JSON.stringify(after.pickedUpThread)
      ? ` in thread ${after.pickedUpThread.threadId}`
      : "";
  if (
    after.status === "merged" &&
    after.mergedInto !== null &&
    (statusChanged || before.mergedInto !== after.mergedInto)
  ) {
    parts.push(`merged into ${after.mergedInto}`);
  } else if (statusChanged) {
    parts.push(`${STATUS_WORDS[before.status]} → ${STATUS_WORDS[after.status]}${pickedUpIn}`);
  } else if (pickedUpIn !== "") {
    parts.push(`picked up${pickedUpIn}`);
  }
  const sighting = after.sightings.length > before.sightings.length ? after.sightings.at(-1) : null;
  if (sighting) parts.push(`seen again: ${sighting.note}`);
  // Closing an expired follow-up on purpose takes it out of a sighting's reach.
  if (!statusChanged && before.expiredAt !== null && after.expiredAt === null) {
    parts.push(`kept ${STATUS_WORDS[after.status]}`);
  }
  if (before.title !== after.title) parts.push(`renamed from "${before.title}"`);
  const showResult =
    after.result !== null && after.result !== before.result && CLOSED_STATUSES.has(after.status);
  const changed = (
    [
      ["body", before.body !== after.body],
      ["date", before.dueAt !== after.dueAt],
      ["condition", before.condition !== after.condition],
      ["tags", JSON.stringify(before.tags) !== JSON.stringify(after.tags)],
      ["links", JSON.stringify(before.links) !== JSON.stringify(after.links)],
      ["type", before.type !== after.type],
      ["fields", JSON.stringify(before.fields) !== JSON.stringify(after.fields)],
      ["result", before.result !== after.result && !showResult],
      ["lane", before.lane !== after.lane],
      ["summary", before.summary !== after.summary],
      ["next step", before.next !== after.next],
      ["touches", !sameList(before.touches, after.touches)],
      ["parent", before.parentId !== after.parentId],
      ["dependencies", !sameList(before.dependsOn, after.dependsOn)],
      ["priority", before.priority !== after.priority],
    ] as const
  ).flatMap(([name, isChanged]) => (isChanged ? [name] : []));
  if (changed.length > 0) parts.push(`changed ${changed.join(", ")}`);
  if (showResult) parts.push(`result: ${after.result}`);
  return parts.join("; ");
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const scheduler = yield* Scheduler.Scheduler;
  const config = yield* ServerConfig;
  const changes = yield* PubSub.sliding<void>(1);
  const due = DueHint.make();

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const notifyChanged = Effect.andThen(due.invalidate, PubSub.publish(changes, undefined));

  const mapReader =
    config.followUpMapPath === undefined
      ? undefined
      : yield* FollowUpMapReader.makeReader(config.followUpMapPath);
  const map = mapReader?.current ?? Effect.succeed(null);

  const decodeAll = (rows: ReadonlyArray<unknown>) =>
    Effect.forEach(rows, (row) =>
      decodeRow(row).pipe(
        Effect.map(fromRow),
        Effect.map((followUp) => [followUp]),
        Effect.catchCause((cause) =>
          Effect.logWarning("Skipping an unreadable follow-up", { cause }).pipe(Effect.as([])),
        ),
      ),
    ).pipe(Effect.map((groups) => groups.flat()));

  const loadActive = sql`
    SELECT * FROM follow_ups WHERE status IN ('open', 'picked_up') ORDER BY created_at DESC
  `.pipe(NodeSqliteClient.readOnly, Effect.flatMap(decodeAll));

  const loadClosed = (limit: number) =>
    sql`
      SELECT * FROM follow_ups WHERE status NOT IN ('open', 'picked_up')
      ORDER BY closed_at DESC LIMIT ${limit}
    `.pipe(NodeSqliteClient.readOnly, Effect.flatMap(decodeAll));

  const loadAll = sql`SELECT * FROM follow_ups ORDER BY created_at DESC`.pipe(
    NodeSqliteClient.readOnly,
    Effect.flatMap(decodeAll),
  );

  const load = (id: FollowUpId) =>
    sql`SELECT * FROM follow_ups WHERE id = ${id}`.pipe(
      Effect.flatMap(decodeAll),
      Effect.map((rows) => rows[0] ?? null),
    );

  const loadGraph = sql`
    SELECT id, title, status, parent_id, depends_on_json, merged_into FROM follow_ups
  `.pipe(Effect.flatMap(decodeRelationRows), Effect.map(graphOf));

  const types = sql`SELECT * FROM follow_up_types ORDER BY name`.pipe(
    NodeSqliteClient.readOnly,
    Effect.flatMap((rows) => Effect.forEach(rows, (row) => decodeTypeRow(row))),
    Effect.map((rows) =>
      rows.map((row): FollowUpType => ({
        name: row.name,
        description: row.description,
        fields: row.fields_json,
        updatedAt: row.updated_at,
      })),
    ),
    Effect.mapError(failWith("Could not read follow-up types")),
  );

  const counts = Effect.gen(function* () {
    const nowText = yield* nowIso;
    // Ideas stay ideas, and anything but a check moved to a later date waits in `later` until it
    // comes back.
    const rows = yield* sql<{ readonly bucket: keyof FollowUpCounts; readonly count: number }>`
      SELECT CASE
          WHEN lane = 'idea' THEN 'idea'
          WHEN lane IS NOT 'check' AND due_at > ${nowText} AND returned_at IS NULL THEN 'later'
          ELSE COALESCE(lane, 'unsorted')
        END AS bucket, COUNT(*) AS count
      FROM follow_ups WHERE status = 'open' GROUP BY bucket
    `.pipe(NodeSqliteClient.readOnly);
    const result: Record<keyof FollowUpCounts, number> = {
      you: 0,
      ready: 0,
      check: 0,
      idea: 0,
      unsorted: 0,
      later: 0,
    };
    for (const row of rows) if (row.bucket in result) result[row.bucket] = row.count;
    return result satisfies FollowUpCounts;
  }).pipe(Effect.mapError(failWith("Could not count follow-ups")));

  const loadFlow = Effect.gen(function* () {
    const weeks = flowWeeks(yield* DateTime.now);
    const since = weeks[0]!;
    // `date(at, '-6 days', 'weekday 1')` is the Monday on or before `at`. Ideas are owed to
    // nobody, so they stay out of the flow.
    const rows = yield* sql`
      SELECT date(created_at, '-6 days', 'weekday 1') AS week, 'written' AS kind, COUNT(*) AS count
      FROM follow_ups WHERE created_at >= ${since} AND lane IS NOT 'idea' GROUP BY week
      UNION ALL
      SELECT date(closed_at, '-6 days', 'weekday 1') AS week,
        CASE status WHEN 'done' THEN 'done' ELSE 'dropped' END AS kind, COUNT(*) AS count
      FROM follow_ups
      WHERE closed_at >= ${since} AND status IN ('done', 'dropped', 'merged')
        AND lane IS NOT 'idea'
      GROUP BY week, kind
    `.pipe(NodeSqliteClient.readOnly, Effect.flatMap(decodeFlowRows));
    return weeks.map((start): FollowUpFlowWeek => {
      const count = (kind: FlowRow["kind"]) =>
        rows.find((row) => row.week === start && row.kind === kind)?.count ?? 0;
      return { start, written: count("written"), done: count("done"), dropped: count("dropped") };
    });
  });

  const snapshot: FollowUps["Service"]["snapshot"] = Effect.fn("FollowUps.snapshot")(
    function* (input) {
      const active = yield* loadActive;
      const closed = input.includeClosed === true ? yield* loadClosed(CLOSED_SNAPSHOT_LIMIT) : [];
      const graph = yield* loadGraph.pipe(NodeSqliteClient.readOnly);
      return {
        followUps: [...active, ...closed].map((followUp) => derive(graph, followUp)),
        types: yield* types,
        map: yield* map,
        flow: yield* loadFlow,
        lastGardenerRun: null,
      };
    },
    Effect.mapError(failWith("Could not read follow-ups")),
  );

  const subscribe: FollowUps["Service"]["subscribe"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading so a change during the first read still arrives.
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(snapshot(input)),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => snapshot(input))),
        );
      }),
    );

  const search: FollowUps["Service"]["search"] = Effect.fn("FollowUps.search")(
    function* (input) {
      const statuses = new Set(input.statuses ?? ACTIVE_STATUSES);
      const onlyActive = [...statuses].every((status) => !CLOSED_STATUSES.has(status));
      // Exact ids read closed follow-ups too.
      const candidates = input.ids === undefined && onlyActive ? yield* loadActive : yield* loadAll;
      const graph = yield* loadGraph.pipe(NodeSqliteClient.readOnly);
      const ids = input.ids === undefined ? null : new Set(input.ids);
      const tags = (input.tags ?? []).map((tag) => tag.toLowerCase());
      const lanes = input.lanes === undefined ? null : new Set(input.lanes);
      const priorities = input.priorities === undefined ? null : new Set(input.priorities);
      const terms = searchTerms(input.query ?? "");
      const matches = candidates.flatMap((stored): Array<FollowUpMatch> => {
        const followUp = derive(graph, stored);
        if (ids !== null) return ids.has(followUp.id) ? [{ followUp, score: 1 }] : [];
        if (!statuses.has(followUp.status)) return [];
        if (input.type !== undefined && followUp.type !== input.type) return [];
        if (lanes !== null && (followUp.lane === null || !lanes.has(followUp.lane))) return [];
        if (
          priorities !== null &&
          (followUp.priority === null || !priorities.has(followUp.priority))
        ) {
          return [];
        }
        if (input.parentId !== undefined && followUp.parentId !== input.parentId) return [];
        if (input.blocked !== undefined && followUp.blocked !== input.blocked) return [];
        const ownTags = new Set(followUp.tags.map((tag) => tag.toLowerCase()));
        if (!tags.every((tag) => ownTags.has(tag))) return [];
        if (terms.length === 0) return [{ followUp, score: 0 }];
        const score = scoreFollowUp(followUp, terms);
        return score > 0 ? [{ followUp, score }] : [];
      });
      // Latest news first, so a capped read keeps what changed for the user, not what was reworded.
      const newsOf = (match: FollowUpMatch) => match.followUp.newsAt ?? match.followUp.updatedAt;
      matches.sort(
        (left, right) => right.score - left.score || newsOf(right).localeCompare(newsOf(left)),
      );
      return matches.slice(0, input.limit ?? 20);
    },
    Effect.mapError((cause) =>
      isFollowUpError(cause) ? cause : failWith("Could not search follow-ups")(cause),
    ),
  );

  const recordChange = (
    followUpId: FollowUpId,
    actor: FollowUpActor,
    summary: string,
    at: string,
  ) =>
    encodeActor(actor).pipe(
      Effect.flatMap(
        (actorJson) => sql`
          INSERT INTO follow_up_changes (follow_up_id, at, actor_json, summary)
          VALUES (${followUpId}, ${at}, ${actorJson}, ${summary})
        `,
      ),
    );

  const write = (followUp: Stored, mode: "insert" | "update") =>
    encodeRow(toRow(followUp)).pipe(
      Effect.flatMap((row) =>
        mode === "insert"
          ? sql`INSERT INTO follow_ups ${sql.insert(row)}`
          : sql`
              UPDATE follow_ups SET ${sql.update(row, ["id"])} WHERE id = ${row.id}
            `,
      ),
    );

  const newId = Effect.gen(function* () {
    for (;;) {
      const uuid = yield* random.uuidV4();
      const id = FollowUpId.make(`fu-${uuid.replaceAll("-", "").slice(0, 8)}`);
      if ((yield* load(id)) === null) return id;
    }
  });

  const checkTypeAndFields = Effect.fn("FollowUps.checkTypeAndFields")(function* (
    type: string | null,
    fields: FollowUpFields,
  ) {
    const fieldNames = Object.keys(fields);
    if (type === null) {
      if (fieldNames.length > 0) {
        return yield* fail(
          "Fields belong to a type. Name the follow-up's type, or leave fields out.",
        );
      }
      return;
    }
    const known = yield* types;
    const definition = known.find((entry) => entry.name === type);
    if (definition === undefined) {
      const names = known.map((entry) => entry.name);
      return yield* fail(
        `There is no follow-up type "${type}". ${
          names.length === 0 ? "No types exist yet." : `Existing types: ${names.join(", ")}.`
        } Define it first, or use an existing one.`,
      );
    }
    const allowed = new Set(definition.fields.map((field) => field.name));
    const unknown = fieldNames.filter((name) => !allowed.has(name));
    if (unknown.length > 0) {
      return yield* fail(
        `The type "${type}" has no field ${unknown.join(", ")}. Its fields: ${
          [...allowed].join(", ") || "none"
        }. Add fields to the type first.`,
      );
    }
  });

  const checkLinks = Effect.fn("FollowUps.checkLinks")(function* (
    id: FollowUpId,
    links: ReadonlyArray<FollowUpLink>,
  ) {
    for (const link of links) {
      if (link.target.type !== "followUp") continue;
      if (link.target.followUpId === id) return yield* fail("A follow-up cannot link to itself.");
      if ((yield* load(link.target.followUpId)) === null) {
        return yield* noFollowUp(link.target.followUpId);
      }
    }
  });

  /** Parent and dependencies must exist and must not lead back to the follow-up itself. */
  const checkRelations = Effect.fn("FollowUps.checkRelations")(function* (
    graph: Graph,
    before: Stored | null,
    next: Stored,
  ) {
    const { id, parentId, dependsOn } = next;
    if (parentId !== null && parentId !== before?.parentId) {
      if (parentId === id) return yield* fail("A follow-up cannot be part of itself.");
      if (!graph.byId.has(parentId)) return yield* noFollowUp(parentId);
      if (isUnder(graph, id, parentId)) {
        return yield* fail(`${parentId} is already part of ${id}, so ${id} cannot be part of it.`);
      }
    }
    if (sameList(dependsOn, before?.dependsOn ?? [])) return;
    for (const dependency of dependsOn) {
      if (dependency === id) return yield* fail("A follow-up cannot wait on itself.");
      let target = graph.byId.get(dependency);
      if (target === undefined) {
        return yield* noFollowUp(dependency);
      }
      // A merged duplicate is closed, so waiting on it would never block; its work lives on.
      for (
        const seen = new Set<FollowUpId>();
        target.status === "merged" && !seen.has(target.id);
      ) {
        seen.add(target.id);
        target =
          (target.merged_into === null ? undefined : graph.byId.get(target.merged_into)) ?? target;
      }
      if (target.id !== dependency) {
        return yield* fail(`${dependency} is merged into another follow-up. Wait on ${target.id}.`);
      }
    }
    const cycle = dependencyCycle(graph, id, dependsOn);
    if (cycle !== null) {
      return yield* fail(
        `That makes a cycle: ${[id, ...cycle].join(" waits on ")}. Drop one of the dependencies.`,
      );
    }
  });

  // One transaction from read to write, so a concurrent save cannot revert this one.
  const saveRow = Effect.fnUntraced(function* (input: FollowUpSaveRequest, actor: FollowUpActor) {
    const now = yield* nowIso;
    const before = input.id === undefined ? null : yield* load(input.id);
    if (input.id !== undefined && before === null) {
      return yield* noFollowUp(input.id);
    }
    if (before === null && input.title === undefined) {
      return yield* fail("A new follow-up needs a title.");
    }
    if (before !== null && input.origin !== undefined) {
      return yield* fail("A follow-up's origin is set when it is written and does not change.");
    }
    const summaryText = input.summary === undefined ? undefined : textOrNull(input.summary);
    const nextStep = input.next === undefined ? undefined : textOrNull(input.next);
    if (before === null && actor.kind === "agent") {
      const missing = [
        input.lane == null ? "`lane`" : null,
        summaryText == null ? "`summary`" : null,
        nextStep == null ? "`next`" : null,
      ].filter((name) => name !== null);
      if (missing.length > 0) {
        return yield* fail(`A new follow-up from an agent needs ${listWords(missing)}.`);
      }
    }
    if (
      nextStep != null &&
      (nextStep.length > FOLLOW_UP_NEXT_MAX_LENGTH || /[\r\n\u2028\u2029]/.test(nextStep))
    ) {
      return yield* fail(
        `\`next\` is one line of at most ${FOLLOW_UP_NEXT_MAX_LENGTH} characters. Put the rest in \`body\`.`,
      );
    }
    const sightingNote = input.seenAgain === undefined ? undefined : input.seenAgain.note.trim();
    if (sightingNote !== undefined) {
      if (before === null) return yield* fail("`seenAgain` adds to a follow-up; pass its `id`.");
      if (sightingNote === "") return yield* fail("`seenAgain` says what happened this time.");
    }
    const graph = yield* loadGraph;
    const id = before?.id ?? (yield* newId);
    const base: Stored = before ?? {
      id,
      title: "",
      body: "",
      status: "open",
      dueAt: null,
      condition: null,
      tags: [],
      links: [],
      type: null,
      fields: {},
      origin: input.origin ?? null,
      pickedUpThread: null,
      result: null,
      mergedInto: null,
      returnedAt: null,
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
      lane: null,
      summary: null,
      next: null,
      touches: [],
      parentId: null,
      dependsOn: [],
      priority: null,
      sightings: [],
      lastActivityAt: now,
      expiredAt: null,
      newsAt: now,
    };
    // A sighting brings back what expiry closed; any other close stays closed.
    const status =
      input.status ??
      (sightingNote !== undefined && base.status === "dropped" && base.expiredAt !== null
        ? "open"
        : base.status);
    const dueAt =
      input.dueAt === undefined
        ? base.dueAt
        : input.dueAt === null
          ? null
          : yield* normalizeDate(input.dueAt);
    const mergedInto = status === "merged" ? (input.mergedInto ?? base.mergedInto) : null;
    const isNewMerge =
      status === "merged" && (base.status !== "merged" || mergedInto !== base.mergedInto);
    if (status === "merged") {
      if (mergedInto === null)
        return yield* fail("A merged follow-up names the one it merged into.");
      if (mergedInto === id) return yield* fail("A follow-up cannot merge into itself.");
      const target = yield* load(mergedInto);
      if (target === null) return yield* noFollowUp(mergedInto);
      if (isNewMerge && target.status === "merged") {
        let end = target;
        for (const seen = new Set([id]); end.mergedInto !== null && !seen.has(end.id);) {
          seen.add(end.id);
          end = (yield* load(end.mergedInto)) ?? end;
          if (end.status !== "merged") break;
        }
        return yield* fail(`${mergedInto} is merged into another follow-up. Merge into ${end.id}.`);
      }
    }
    const result =
      input.result !== undefined
        ? input.result
        : // Reopening drops the old result, and so does closing an expired one on purpose.
          (CLOSED_STATUSES.has(base.status) && !CLOSED_STATUSES.has(status)) ||
            (base.expiredAt !== null && input.status !== undefined && base.result === EXPIRY_RESULT)
          ? null
          : base.result;
    const lane = input.lane === undefined ? base.lane : input.lane;
    const nextValue = nextStep === undefined ? base.next : nextStep;
    const isNews =
      status !== base.status ||
      lane !== base.lane ||
      (lane === "you" && nextValue !== base.next) ||
      sightingNote !== undefined;
    const next: Stored = {
      ...base,
      title: input.title ?? base.title,
      body: input.body ?? base.body,
      status,
      dueAt,
      condition: input.condition === undefined ? base.condition : textOrNull(input.condition),
      tags: input.tags === undefined ? base.tags : normalizeTags(input.tags),
      links: input.links ?? base.links,
      type: input.type === undefined ? base.type : input.type,
      fields: input.fields ?? base.fields,
      pickedUpThread:
        input.pickedUpThread === undefined ? base.pickedUpThread : input.pickedUpThread,
      result,
      mergedInto,
      // A new date sends it back to waiting; the scanner returns it once the date arrives.
      returnedAt: dueAt !== base.dueAt || status !== "open" ? null : base.returnedAt,
      updatedAt: now,
      closedAt: CLOSED_STATUSES.has(status) ? (base.closedAt ?? now) : null,
      lane,
      summary: summaryText === undefined ? base.summary : summaryText,
      next: nextValue,
      touches: input.touches === undefined ? base.touches : distinct(input.touches),
      parentId: input.parentId === undefined ? base.parentId : input.parentId,
      dependsOn: input.dependsOn === undefined ? base.dependsOn : distinct(input.dependsOn),
      priority: input.priority === undefined ? base.priority : input.priority,
      sightings:
        input.seenAgain === undefined || sightingNote === undefined
          ? base.sightings
          : [...base.sightings, { at: now, origin: input.seenAgain.origin, note: sightingNote }],
      expiredAt: input.status === undefined && status === base.status ? base.expiredAt : null,
      newsAt: isNews ? now : base.newsAt,
    };
    if (status === "picked_up" && next.pickedUpThread === null) {
      return yield* fail("A picked-up follow-up names the thread that picked it up.");
    }
    if (next.lane === "check" && next.dueAt === null && next.condition === null) {
      return yield* fail(
        "A follow-up in lane `check` needs `dueAt` or `condition`: the date or event that resolves it.",
      );
    }
    yield* checkTypeAndFields(next.type, next.fields);
    yield* checkLinks(id, next.links);
    yield* checkRelations(graph, before, next);
    const summary = before === null ? "created" : describeChanges(before, next);
    if (before !== null && summary === "") {
      return { followUp: derive(graph, before), changed: false };
    }
    const cascaded: Array<FollowUpId> = [];
    if ((isActive(base.status) && !isActive(status)) || isNewMerge) {
      const open = openDescendants(graph, id);
      if (open.length > 0 && input.cascade !== true) {
        return yield* fail(
          `${id} has open children: ${open
            .map((child) => `${child.id} (${child.title})`)
            .join(", ")}. Close them first, or pass \`cascade: true\` to close them with it.`,
        );
      }
      for (const { id: childId } of open) {
        if (childId === mergedInto) return yield* fail("A follow-up cannot merge into itself.");
        const child = yield* load(childId);
        if (child === null) continue;
        const closed: Stored = {
          ...child,
          status,
          result,
          mergedInto: status === "merged" ? mergedInto : null,
          returnedAt: null,
          updatedAt: now,
          closedAt: now,
          expiredAt: null,
          lastActivityAt: actor.kind === "user" ? now : child.lastActivityAt,
          newsAt: now,
        };
        yield* write(closed, "update");
        yield* recordChange(childId, actor, describeChanges(child, closed), now);
        cascaded.push(childId);
      }
    }
    if (isNewMerge && mergedInto !== null) {
      // Whatever waited on a duplicate, or on a part it closed with, now waits on the target.
      const merged = new Set([id, ...cascaded]);
      let relations = [...graph.byId.values()].map((relation) =>
        merged.has(relation.id) ? { ...relation, status, depends_on_json: [] } : relation,
      );
      const dependents = new Set(
        [...merged].flatMap((mergedId) => graph.dependents.get(mergedId) ?? []),
      );
      for (const dependentId of dependents) {
        if (merged.has(dependentId)) continue;
        const dependent = yield* load(dependentId);
        if (dependent === null) continue;
        const dependsOn = distinct(
          dependent.dependsOn.map((dependency) =>
            merged.has(dependency) ? mergedInto : dependency,
          ),
        ).filter((dependency) => dependency !== dependentId);
        const cycle = dependencyCycle(graphOf(relations), dependentId, dependsOn);
        if (cycle !== null) {
          return yield* fail(
            `Merging ${id} into ${mergedInto} makes a cycle: ${[dependentId, ...cycle].join(
              " waits on ",
            )}. Change those dependencies first.`,
          );
        }
        relations = relations.map((relation) =>
          relation.id === dependentId ? { ...relation, depends_on_json: dependsOn } : relation,
        );
        const moved: Stored = {
          ...dependent,
          dependsOn,
          updatedAt: now,
          lastActivityAt: actor.kind === "user" ? now : dependent.lastActivityAt,
        };
        yield* write(moved, "update");
        yield* recordChange(dependentId, actor, describeChanges(dependent, moved), now);
      }
    }
    const saved: Stored =
      before !== null && (actor.kind === "user" || sightingNote !== undefined)
        ? { ...next, lastActivityAt: now }
        : next;
    yield* write(saved, before === null ? "insert" : "update");
    yield* recordChange(id, actor, summary, now);
    return { followUp: derive(yield* loadGraph, saved), changed: true };
  });

  const save: FollowUps["Service"]["save"] = Effect.fn("FollowUps.save")(
    function* (input, actor) {
      const saved = yield* saveRow(input, actor).pipe(sql.withTransaction);
      if (saved.changed) yield* notifyChanged;
      return saved.followUp;
    },
    Effect.mapError((cause) =>
      isFollowUpError(cause) ? cause : failWith("Could not save the follow-up")(cause),
    ),
  );

  const history: FollowUps["Service"]["history"] = Effect.fn("FollowUps.history")(
    function* (id) {
      const rows = yield* sql`
        SELECT * FROM follow_up_changes WHERE follow_up_id = ${id} ORDER BY id
      `.pipe(NodeSqliteClient.readOnly);
      const decoded = yield* Effect.forEach(rows, (row) => decodeChangeRow(row));
      return decoded.map((row): FollowUpChange => ({
        followUpId: row.follow_up_id,
        at: row.at,
        actor: row.actor_json,
        summary: row.summary,
      }));
    },
    Effect.mapError(failWith("Could not read the follow-up's history")),
  );

  const defineTypeRow = Effect.fnUntraced(function* (
    input: FollowUpTypeInput,
    actor: FollowUpActor,
  ) {
    const name = input.name.trim();
    if (!/^[a-z][a-z0-9-]*$/.test(name)) {
      return yield* fail("A type name is one lowercase word, such as risk or idea.");
    }
    const fieldNames = input.fields.map((field) => field.name);
    if (new Set(fieldNames).size !== fieldNames.length) {
      return yield* fail("A type names each field once.");
    }
    const now = yield* nowIso;
    const existing = (yield* types).find((entry) => entry.name === name);
    if (existing !== undefined) {
      const kept = new Set(fieldNames);
      const dropped = existing.fields
        .filter((field) => !kept.has(field.name))
        .map((field) => field.name);
      const inUse = (yield* loadAll).filter(
        (followUp) =>
          followUp.type === name && dropped.some((field) => Object.hasOwn(followUp.fields, field)),
      );
      if (inUse.length > 0) {
        return yield* fail(
          `Follow-ups ${inUse.map((followUp) => followUp.id).join(", ")} still use the field${
            dropped.length === 1 ? "" : "s"
          } ${dropped.join(", ")}. Move their values first.`,
        );
      }
    }
    const fieldsJson = yield* encodeTypeFields(input.fields);
    yield* sql`
        INSERT INTO follow_up_types (name, description, fields_json, updated_at)
        VALUES (${name}, ${input.description}, ${fieldsJson}, ${now})
        ON CONFLICT(name) DO UPDATE SET
          description = excluded.description,
          fields_json = excluded.fields_json,
          updated_at = excluded.updated_at
      `;
    yield* Effect.logInfo("Follow-up type saved", { name, actor: actor.kind });
    return { name, description: input.description, fields: input.fields, updatedAt: now };
  });

  // A type and the follow-up that uses it land together or not at all.
  const apply: FollowUps["Service"]["apply"] = Effect.fn("FollowUps.apply")(
    function* (input, actor) {
      const result = yield* Effect.gen(function* () {
        const type =
          input.defineType === undefined
            ? undefined
            : yield* defineTypeRow(input.defineType, actor);
        const saved = input.save === undefined ? undefined : yield* saveRow(input.save, actor);
        return { type, saved };
      }).pipe(sql.withTransaction);
      if (result.type !== undefined || result.saved?.changed === true) yield* notifyChanged;
      return {
        ...(result.type === undefined ? {} : { type: result.type }),
        ...(result.saved === undefined ? {} : { followUp: result.saved.followUp }),
      };
    },
    Effect.mapError((cause) =>
      isFollowUpError(cause) ? cause : failWith("Could not save the follow-up")(cause),
    ),
  );

  /** Open ready and idea follow-ups with their last activity; a parent waits for its descendants. */
  const expiryCandidates = Effect.gen(function* () {
    const rows = yield* sql<{ readonly id: FollowUpId; readonly last_activity_at: string | null }>`
      SELECT id, last_activity_at FROM follow_ups
      WHERE status = 'open' AND lane IN ('ready', 'idea') AND last_activity_at IS NOT NULL
    `;
    if (rows.length === 0) return [];
    const graph = yield* loadGraph;
    return rows.flatMap((row) =>
      row.last_activity_at !== null && openDescendants(graph, row.id).length === 0
        ? [{ id: row.id, lastActivityAt: row.last_activity_at }]
        : [],
    );
  });

  /** Drops ready and idea follow-ups nobody saw again or touched for 30 days. */
  const expire = Effect.fn("FollowUps.expire")(function* (nowText: string, cutoff: string) {
    const ids = (yield* expiryCandidates)
      .filter((candidate) => candidate.lastActivityAt < cutoff)
      .map((candidate) => candidate.id);
    if (ids.length === 0) return 0;
    yield* sql`
        UPDATE follow_ups SET
          status = 'dropped', result = ${EXPIRY_RESULT}, expired_at = ${nowText},
          closed_at = ${nowText}, updated_at = ${nowText}, returned_at = NULL, news_at = ${nowText}
        WHERE id IN ${sql.in(ids)}
      `;
    yield* Effect.forEach(
      ids,
      (id) => recordChange(id, EXPIRY_ACTOR, `open → dropped; result: ${EXPIRY_RESULT}`, nowText),
      { discard: true },
    );
    return ids.length;
  }, sql.withTransaction);

  /** Returns dated follow-ups to the inbox once their date arrives, and expires stale ones. */
  const returnDue = Effect.fn("FollowUps.returnDue")(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const nowText = DateTime.formatIso(now);
    const returned = yield* sql<{ readonly id: string }>`
      UPDATE follow_ups SET returned_at = ${nowText}, news_at = ${nowText}
      WHERE status = 'open' AND due_at IS NOT NULL AND returned_at IS NULL AND due_at <= ${nowText}
      RETURNING id
    `;
    if (returned.length > 0) {
      yield* Effect.logInfo("Follow-ups returned to the inbox", { count: returned.length });
      // Published before expiry runs, so a failed expiry cannot hide the return.
      yield* notifyChanged;
    }
    const cutoff = DateTime.subtract(now, { days: FOLLOW_UP_EXPIRY_DAYS });
    const expired = yield* expire(nowText, DateTime.formatIso(cutoff));
    if (expired > 0) {
      yield* Effect.logInfo("Follow-ups expired", { count: expired });
      yield* notifyChanged;
    }
    if (returned.length > 0 || expired > 0) return;
    const [next] = yield* sql<{ readonly due_at: string | null }>`
      SELECT MIN(due_at) AS due_at FROM follow_ups
      WHERE status = 'open' AND due_at IS NOT NULL AND returned_at IS NULL
    `.pipe(NodeSqliteClient.readOnly);
    const oldestActivity = (yield* expiryCandidates.pipe(NodeSqliteClient.readOnly))
      .map((candidate) => candidate.lastActivityAt)
      .toSorted()[0];
    const millis = (text: string | null | undefined, offset = 0) =>
      text == null
        ? Option.some(Infinity)
        : DateTime.make(text).pipe(Option.map((date) => DateTime.toEpochMillis(date) + offset));
    const nextMs = Option.all([millis(next?.due_at), millis(oldestActivity, EXPIRY_MS)]).pipe(
      Option.map(([dueMs, expiryMs]) => Math.min(dueMs, expiryMs)),
    );
    if (Option.isSome(nextMs)) yield* due.record(readVersion, nextMs.value, nowMs);
  });

  yield* scheduler.register("follow-ups", returnDue());
  if (mapReader !== undefined) {
    yield* scheduler.register(
      "follow-up-map",
      mapReader.refresh.pipe(Effect.flatMap((changed) => (changed ? notifyChanged : Effect.void))),
    );
  }

  return FollowUps.of({
    snapshot,
    subscribe,
    search,
    save,
    history,
    types,
    counts,
    map,
    apply,
  });
});

export const layer = Layer.effect(FollowUps, make);

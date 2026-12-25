import * as Effect from "effect/Effect";
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import {
  EnvironmentId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/** Follow-ups: work worth doing later, kept by one home environment per space (patches/follow-ups.md). */
export const FollowUpId = TrimmedNonEmptyString.pipe(Schema.brand("FollowUpId"));
export type FollowUpId = typeof FollowUpId.Type;

export const FollowUpStatus = Schema.Literals(["open", "picked_up", "done", "dropped", "merged"]);
export type FollowUpStatus = typeof FollowUpStatus.Type;

/**
 * Who moves it next. `you`: only the user can (a decision, an answer, a message only they send, an
 * account only they hold, something physical). `ready`: an agent can, once the user starts it.
 * `check`: a date or an event resolves it, so it has `dueAt` or `condition`. `idea`: an option,
 * not owed. Lanes `ready` and `idea` expire after 30 days without activity.
 */
export const FollowUpLane = Schema.Literals(["you", "ready", "check", "idea"]);
export type FollowUpLane = typeof FollowUpLane.Type;

export const FollowUpPriority = Schema.Literals(["urgent", "high", "medium", "low"]);
export type FollowUpPriority = typeof FollowUpPriority.Type;

/** At most this many characters in `next`, which is one line. */
export const FOLLOW_UP_NEXT_MAX_LENGTH = 200;

/** Lanes whose open follow-ups expire after this long without activity. */
export const FOLLOW_UP_EXPIRY_DAYS = 30;

export const FollowUpThreadRef = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type FollowUpThreadRef = typeof FollowUpThreadRef.Type;

/** Where a follow-up came from. T3 sets it, so it points at the real thread and message. */
export const FollowUpOrigin = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: Schema.NullOr(MessageId),
  quote: Schema.NullOr(Schema.String),
  threadTitle: Schema.NullOr(Schema.String),
});
export type FollowUpOrigin = typeof FollowUpOrigin.Type;

export const FollowUpLinkTarget = Schema.Union([
  Schema.Struct({ type: Schema.Literal("followUp"), followUpId: FollowUpId }),
  Schema.Struct({
    type: Schema.Literal("thread"),
    environmentId: EnvironmentId,
    threadId: ThreadId,
  }),
]);
export type FollowUpLinkTarget = typeof FollowUpLinkTarget.Type;

export const FollowUpLink = Schema.Struct({
  /** A word for how the two relate, such as "blocks", "came from" or "same as". */
  kind: TrimmedNonEmptyString,
  target: FollowUpLinkTarget,
});
export type FollowUpLink = typeof FollowUpLink.Type;

export const FollowUpActor = Schema.Struct({
  /** `gardener` is the retired built-in gardener; `expiry` is the server closing stale ones. */
  kind: Schema.Literals(["agent", "user", "gardener", "expiry"]),
  thread: Schema.NullOr(FollowUpThreadRef),
});
export type FollowUpActor = typeof FollowUpActor.Type;

export const FollowUpFields = Schema.Record(Schema.String, Schema.Json);
export type FollowUpFields = typeof FollowUpFields.Type;

/** One more time an agent ran into it, in its own words. */
export const FollowUpSighting = Schema.Struct({
  at: IsoDateTime,
  /** Null when no thread called, such as an outside MCP client. */
  origin: Schema.NullOr(FollowUpOrigin),
  note: Schema.String,
});
export type FollowUpSighting = typeof FollowUpSighting.Type;

export const FollowUpChildCounts = Schema.Struct({ open: NonNegativeInt, total: NonNegativeInt });
export type FollowUpChildCounts = typeof FollowUpChildCounts.Type;

/** Servers from before a field send none; the default stands in for it. */
const since = <S extends Schema.Top>(schema: S, missing: S["Encoded"]) =>
  schema.pipe(Schema.withDecodingDefaultKey<S>(Effect.succeed(missing)));

export const FollowUp = Schema.Struct({
  id: FollowUpId,
  title: Schema.String,
  body: Schema.String,
  status: FollowUpStatus,
  dueAt: Schema.NullOr(IsoDateTime),
  /** A plain-language moment, such as "once the M1 is back", that the nightly pass checks. */
  condition: Schema.NullOr(Schema.String),
  tags: Schema.Array(Schema.String),
  links: Schema.Array(FollowUpLink),
  type: Schema.NullOr(Schema.String),
  fields: FollowUpFields,
  origin: Schema.NullOr(FollowUpOrigin),
  pickedUpThread: Schema.NullOr(FollowUpThreadRef),
  result: Schema.NullOr(Schema.String),
  mergedInto: Schema.NullOr(FollowUpId),
  /** Set when its date arrived and it came back to the inbox; a later date clears it. */
  returnedAt: Schema.NullOr(IsoDateTime),
  createdBy: FollowUpActor,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  closedAt: Schema.NullOr(IsoDateTime),
  /** Null on follow-ups written before lanes, and on the ones users write. */
  lane: since(Schema.NullOr(FollowUpLane), null),
  /** Plain words for a reader who forgot this or never saw it. */
  summary: since(Schema.NullOr(Schema.String), null),
  /** The one next step. In lane `you`, the question the user answers and the agent's advice. */
  next: since(Schema.NullOr(Schema.String), null),
  /** Ids of nodes on the follow-up map; ids the map lacks are plain tags. */
  touches: since(Schema.Array(Schema.String), []),
  /** The follow-up this one is part of, at any depth. */
  parentId: since(Schema.NullOr(FollowUpId), null),
  /** Follow-ups this one waits on. Merging one moves its dependents to what it merged into. */
  dependsOn: since(Schema.Array(FollowUpId), []),
  priority: since(Schema.NullOr(FollowUpPriority), null),
  /** Append-only, oldest first. */
  sightings: since(Schema.Array(FollowUpSighting), []),
  /** The latest of `createdAt`, the last sighting and the user's last change; drives expiry. */
  lastActivityAt: since(Schema.NullOr(IsoDateTime), null),
  /** Set when expiry dropped it; a sighting then reopens it. */
  expiredAt: since(Schema.NullOr(IsoDateTime), null),
  /**
   * The last change worth telling the user: written, a new status or lane, a new `next` in lane
   * `you`, a sighting, or its date came. Rewording leaves it alone, unlike `updatedAt`.
   */
  newsAt: since(Schema.NullOr(IsoDateTime), null),
  /** Derived: follow-ups that depend on this one. */
  blocks: since(Schema.Array(FollowUpId), []),
  /** Derived: a dependency is still open or picked up. */
  blocked: since(Schema.Boolean, false),
  /** Derived: direct children, and how many of them are open or picked up. */
  childCounts: since(FollowUpChildCounts, { open: 0, total: 0 }),
});
export type FollowUp = typeof FollowUp.Type;

/**
 * Open follow-ups per lane, without picked-up ones: `later` holds those moved to a later date
 * (checks stay in `check`), `unsorted` those without a lane.
 */
export const FollowUpCounts = Schema.Struct({
  you: NonNegativeInt,
  ready: NonNegativeInt,
  check: NonNegativeInt,
  idea: NonNegativeInt,
  unsorted: NonNegativeInt,
  later: NonNegativeInt,
});
export type FollowUpCounts = typeof FollowUpCounts.Type;

export const FollowUpTypeField = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.String,
});
export type FollowUpTypeField = typeof FollowUpTypeField.Type;

/** A kind of follow-up an agent defined, with the fields it carries. */
export const FollowUpType = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.String,
  fields: Schema.Array(FollowUpTypeField),
  updatedAt: IsoDateTime,
});
export type FollowUpType = typeof FollowUpType.Type;

export const FollowUpChange = Schema.Struct({
  followUpId: FollowUpId,
  at: IsoDateTime,
  actor: FollowUpActor,
  summary: Schema.String,
});
export type FollowUpChange = typeof FollowUpChange.Type;

export const FollowUpsSubscribeInput = Schema.Struct({
  /** Closed follow-ups too, newest first. Open ones always come. */
  includeClosed: Schema.optional(Schema.Boolean),
});
export type FollowUpsSubscribeInput = typeof FollowUpsSubscribeInput.Type;

export const FollowUpMapNode = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: Schema.String,
  kind: Schema.Literals(["host", "service", "external", "repo"]),
  /** The node this one runs on or belongs to. */
  parent: Schema.optionalKey(TrimmedNonEmptyString),
});
export type FollowUpMapNode = typeof FollowUpMapNode.Type;

export const FollowUpMapEdge = Schema.Struct({
  from: TrimmedNonEmptyString,
  to: TrimmedNonEmptyString,
  kind: Schema.String,
});
export type FollowUpMapEdge = typeof FollowUpMapEdge.Type;

/**
 * The user's machines and services, which `touches` names. The home reads it from the JSON file
 * `T3CODE_FOLLOW_UP_MAP` names, which the host's configuration writes.
 */
export const FollowUpMap = Schema.Struct({
  nodes: Schema.Array(FollowUpMapNode),
  edges: Schema.Array(FollowUpMapEdge),
});
export type FollowUpMap = typeof FollowUpMap.Type;

/**
 * How many follow-ups were written and closed in one week, which starts on a Monday in UTC. Ideas
 * don't count.
 */
export const FollowUpFlowWeek = Schema.Struct({
  /** The Monday, as `YYYY-MM-DD`. */
  start: Schema.String,
  written: NonNegativeInt,
  done: NonNegativeInt,
  /** Dropped, expired or merged into another. */
  dropped: NonNegativeInt,
});
export type FollowUpFlowWeek = typeof FollowUpFlowWeek.Type;

/** Weeks the flow covers, the current one last. */
export const FOLLOW_UP_FLOW_WEEKS = 12;

export const FollowUpsSnapshot = Schema.Struct({
  followUps: Schema.Array(FollowUp),
  types: Schema.Array(FollowUpType),
  /** Null when the home has no map. */
  map: since(Schema.NullOr(FollowUpMap), null),
  /** The last weeks, oldest first, so clients chart the flow without the closed list. */
  flow: since(Schema.Array(FollowUpFlowWeek), []),
  /** Clients from before the gardener became a declared task require it; servers send null. */
  lastGardenerRun: Schema.optional(Schema.Unknown),
});
export type FollowUpsSnapshot = typeof FollowUpsSnapshot.Type;

/** A create (no `id`) or a patch: only given fields change, and null clears a field. */
export const FollowUpSaveInput = Schema.Struct({
  id: Schema.optional(FollowUpId),
  title: Schema.optional(TrimmedNonEmptyString),
  body: Schema.optional(Schema.String),
  status: Schema.optional(FollowUpStatus),
  dueAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  condition: Schema.optional(Schema.NullOr(Schema.String)),
  tags: Schema.optional(Schema.Array(Schema.String)),
  links: Schema.optional(Schema.Array(FollowUpLink)),
  type: Schema.optional(Schema.NullOr(Schema.String)),
  fields: Schema.optional(FollowUpFields),
  result: Schema.optional(Schema.NullOr(Schema.String)),
  mergedInto: Schema.optional(Schema.NullOr(FollowUpId)),
  pickedUpThread: Schema.optional(Schema.NullOr(FollowUpThreadRef)),
  /** Only on create. */
  origin: Schema.optional(FollowUpOrigin),
  lane: Schema.optional(Schema.NullOr(FollowUpLane)),
  summary: Schema.optional(Schema.NullOr(Schema.String)),
  next: Schema.optional(Schema.NullOr(Schema.String)),
  touches: Schema.optional(Schema.Array(Schema.String)),
  parentId: Schema.optional(Schema.NullOr(FollowUpId)),
  dependsOn: Schema.optional(Schema.Array(FollowUpId)),
  priority: Schema.optional(Schema.NullOr(FollowUpPriority)),
  /**
   * Closing a follow-up with open children fails and names them, unless this closes them too,
   * with the same status and result.
   */
  cascade: Schema.optional(Schema.Boolean),
});
export type FollowUpSaveInput = typeof FollowUpSaveInput.Type;

export const FollowUpHistoryInput = Schema.Struct({ id: FollowUpId });
export type FollowUpHistoryInput = typeof FollowUpHistoryInput.Type;

export const FollowUpHistory = Schema.Struct({ changes: Schema.Array(FollowUpChange) });
export type FollowUpHistory = typeof FollowUpHistory.Type;

export class FollowUpError extends Schema.TaggedError<FollowUpError>()("FollowUpError", {
  message: TrimmedNonEmptyString,
  /** The id this home doesn't have, when that is why it failed. */
  missing: Schema.optional(FollowUpId),
  cause: Schema.optional(Schema.Defect()),
}) {}

export const FOLLOW_UP_WS_METHODS = {
  subscribe: "followUps.subscribe",
  save: "followUps.save",
  history: "followUps.history",
} as const;

export const WsFollowUpsSubscribeRpc = Rpc.make(FOLLOW_UP_WS_METHODS.subscribe, {
  payload: FollowUpsSubscribeInput,
  success: FollowUpsSnapshot,
  error: Schema.Union([FollowUpError, EnvironmentAuthorizationError]),
  stream: true,
});

export const WsFollowUpsSaveRpc = Rpc.make(FOLLOW_UP_WS_METHODS.save, {
  payload: FollowUpSaveInput,
  success: FollowUp,
  error: Schema.Union([FollowUpError, EnvironmentAuthorizationError]),
});

export const WsFollowUpsHistoryRpc = Rpc.make(FOLLOW_UP_WS_METHODS.history, {
  payload: FollowUpHistoryInput,
  success: FollowUpHistory,
  error: Schema.Union([FollowUpError, EnvironmentAuthorizationError]),
});

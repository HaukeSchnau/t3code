import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { IsoDateTime, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** What an alert is about. */
export const NeedsYouSubjectSource = Schema.Literals([
  "run",
  "ask",
  "request",
  "guest",
  "reminder",
  "digest",
]);
export type NeedsYouSubjectSource = typeof NeedsYouSubjectSource.Type;

/** The notification setting that governs the alert. */
export const NeedsYouSubjectKind = Schema.Literals([
  "completed",
  "failed",
  "approval",
  "input",
  "digest",
]);
export type NeedsYouSubjectKind = typeof NeedsYouSubjectKind.Type;

/**
 * Something that alerts once, recorded by the server from a committed event (a run's end, an ask,
 * a request, a guest's message) or from a schedule (a reminder). Every client presents the same
 * subjects, a thread's in the one place its notification has (patches/needs-you.md). Only servers
 * from before the summary after a night send a `digest`, which clients ignore: each makes its own.
 */
export const NeedsYouSubject = Schema.Struct({
  /**
   * `run:<id>` (a completion; a failure adds `@<epoch ms it ended>`, since a failed run can run
   * again), `ask:<id>`, `request:<id>`, `guest:<id>`, `remind:<subject id>` or `digest:<date>`.
   */
  id: TrimmedNonEmptyString,
  /** Grows each time a subject is published or resolved, across all subjects. */
  version: NonNegativeInt,
  source: NeedsYouSubjectSource,
  kind: NeedsYouSubjectKind,
  /** The listed thread it is about: a subagent's or side chat's request is its parent's. */
  threadId: ThreadId,
  /** When it started: the run ended, the ask was raised, the reminder came due. */
  at: IsoDateTime,
  publishedAt: IsoDateTime,
  /** An ask's text, a reminder's need, or the digest's line. */
  text: Schema.optional(Schema.String),
  /**
   * The subject it takes the place of: a lost question's or a failed run's ask replaces that run's
   * failure.
   */
  replaces: Schema.optional(TrimmedNonEmptyString),
  /** The need ended before or after it was presented. */
  resolved: Schema.Boolean,
  /**
   * A completion whose run left an ask open, or a failure a lost question's ask stands in for: the
   * ask takes its place, so it is never presented.
   */
  superseded: Schema.Boolean,
});
export type NeedsYouSubject = typeof NeedsYouSubject.Type;

/**
 * The server's alerts are stuck: an event waited unread for minutes, or reading events keeps
 * failing. Gone once reading catches up.
 */
export const NeedsYouStalled = Schema.Struct({
  /** When the oldest unread event arrived, or reading first failed. */
  since: IsoDateTime,
});
export type NeedsYouStalled = typeof NeedsYouStalled.Type;

/** The subjects published or resolved recently, oldest version first. */
export const NeedsYouSubjectsSnapshot = Schema.Struct({
  subjects: Schema.Array(NeedsYouSubject),
});
export type NeedsYouSubjectsSnapshot = typeof NeedsYouSubjectsSnapshot.Type;

export const NEEDS_YOU_WS_METHODS = {
  subscribe: "needsYou.subscribe",
} as const;

export const WsNeedsYouSubscribeRpc = Rpc.make(NEEDS_YOU_WS_METHODS.subscribe, {
  payload: Schema.Struct({
    /** The client keeps quiet hours itself. One that does not say so would sound in the night. */
    keepsQuietHours: Schema.optional(Schema.Boolean),
  }),
  success: NeedsYouSubjectsSnapshot,
  error: EnvironmentAuthorizationError,
  stream: true,
});

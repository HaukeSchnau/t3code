import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  MessageId,
  RunId,
  RuntimeRequestId,
  ThreadAskId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/**
 * An ask is something an agent needs from the user. It stays open until the user acts: a reply,
 * No reply needed, or the agent withdrawing it. Opening the thread never ends one.
 */
export const THREAD_ASK_TEXT_MAX_LENGTH = 120;
/** Entries a thread keeps. Open asks are always kept; the oldest resolved ones go first. */
export const THREAD_ASK_LIMIT = 20;

export const ThreadAskSource = Schema.Union([
  /** A turn of a top-level thread ended waiting on the user. */
  Schema.Struct({ type: Schema.Literal("turn_end"), runId: RunId }),
  /**
   * A page (`html_render`) asks the reader for input. `renderId` is its first version's id;
   * `runId` is the run that last set the ask, whose ending needs no ask of its own.
   */
  Schema.Struct({
    type: Schema.Literal("page"),
    renderId: TrimmedNonEmptyString,
    runId: Schema.optional(RunId),
    /**
     * The newest version that showed the ask's current line (`ThreadAsk.shown`): the only version
     * a client shows or opens beside the ask. Absent when no recorded version showed it.
     */
    attachmentId: Schema.optional(TrimmedNonEmptyString),
  }),
]);
export type ThreadAskSource = typeof ThreadAskSource.Type;

export const ThreadAskStatus = Schema.Literals([
  "open",
  "answered",
  "dismissed",
  "withdrawn",
  "replaced",
]);
export type ThreadAskStatus = typeof ThreadAskStatus.Type;

export const THREAD_ASK_WHY_MAX_LENGTH = 200;
export const THREAD_ASK_OPTION_MAX_LENGTH = 60;
export const THREAD_ASK_OPTIONS_MAX = 5;
export const THREAD_ASK_QUESTION_MAX_LENGTH = 4_000;

/** One line for the user, phrased as what they must decide or do: the decision. */
export const ThreadAskText = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_ASK_TEXT_MAX_LENGTH),
);
/** The choices the decision offers, each a short label the user can send back as the answer. */
export const ThreadAskOptions = Schema.Array(
  TrimmedNonEmptyString.check(Schema.isMaxLength(THREAD_ASK_OPTION_MAX_LENGTH)),
).check(Schema.isMaxLength(THREAD_ASK_OPTIONS_MAX));
/** One line of why, for someone who has not read the thread. */
export const ThreadAskWhy = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_ASK_WHY_MAX_LENGTH),
);
/** A lost question in full, which the agent gets with the reply that answers it. */
export const ThreadAskQuestion = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_ASK_QUESTION_MAX_LENGTH),
);

/**
 * A question-tool question its run lost unanswered (patches/needs-you.md). Its ask is that run's
 * `turn_end` ask, so a client that predates lost questions shows it as an ordinary question.
 */
export const ThreadAskLostQuestion = Schema.Struct({
  requestId: RuntimeRequestId,
  /** Every question with its options. */
  question: ThreadAskQuestion,
  /** When the run failed. The ask takes the place of that failure's alert. */
  failedAt: Schema.optional(IsoDateTime),
});
export type ThreadAskLostQuestion = typeof ThreadAskLostQuestion.Type;

/**
 * A run that failed and that nothing resumed (patches/needs-you.md). Its ask is that run's
 * `turn_end` ask, so a client that predates it shows an ordinary question.
 */
export const ThreadAskFailedRun = Schema.Struct({
  /** When the run failed. The ask takes the place of that failure's alert. */
  failedAt: IsoDateTime,
});
export type ThreadAskFailedRun = typeof ThreadAskFailedRun.Type;

export const ThreadAsk = Schema.Struct({
  id: ThreadAskId,
  source: ThreadAskSource,
  text: TrimmedNonEmptyString,
  /** Absent on asks without choices and on asks raised before asks carried them. */
  options: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  why: Schema.optional(TrimmedNonEmptyString),
  /** Thread lists don't carry it. */
  lostQuestion: Schema.optional(ThreadAskLostQuestion),
  failedRun: Schema.optional(ThreadAskFailedRun),
  raisedAt: IsoDateTime,
  status: ThreadAskStatus,
  resolvedAt: Schema.optional(IsoDateTime),
  /** The user message that answered it, so cancelling that queued message reopens the ask. */
  answeredBy: Schema.optional(MessageId),
  /**
   * A page ask's record of what each version of the page showed, newest last and bounded: the
   * line, or null for none. A page's send answers with the line its version showed. Absent on
   * page asks raised before versions were recorded, and on turn-end asks.
   */
  shown: Schema.optional(
    Schema.Array(
      Schema.Struct({ attachmentId: TrimmedNonEmptyString, text: Schema.NullOr(Schema.String) }),
    ),
  ),
});
export type ThreadAsk = typeof ThreadAsk.Type;

/** How many versions a page ask records; an older version's send answers nothing. */
export const THREAD_ASK_SHOWN_LIMIT = 50;

/** An open ask as thread lists see it. */
export const ThreadOpenAsk = ThreadAsk.mapFields(
  ({ id, source, text, options, why, raisedAt }) => ({
    id,
    source,
    text,
    options,
    why,
    raisedAt,
  }),
);
export type ThreadOpenAsk = typeof ThreadOpenAsk.Type;

/** The thread's open asks, oldest first, for its shell. */
export const threadOpenAsks = (
  asks: ReadonlyArray<ThreadAsk> | null | undefined,
): ReadonlyArray<ThreadOpenAsk> =>
  (asks ?? []).flatMap(({ id, source, text, options, why, raisedAt, status }) =>
    status === "open"
      ? [
          {
            id,
            source,
            text,
            ...(options === undefined || options.length === 0 ? {} : { options }),
            ...(why === undefined ? {} : { why }),
            raisedAt,
          },
        ]
      : [],
  );

/**
 * The run whose ending an ask stands in for, so that ending needs no ask and no Done of its own:
 * a turn-end ask's run in any status, or the run that last set a page's ask unless the agent
 * withdrew it (an answered or dismissed page ask still covers it).
 */
export const askedRunId = (ask: Pick<ThreadAsk, "source" | "status">): RunId | undefined =>
  ask.source.type === "turn_end"
    ? ask.source.runId
    : ask.status === "withdrawn"
      ? undefined
      : ask.source.runId;

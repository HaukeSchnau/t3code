import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  MessageId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadAskId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/**
 * An ask is something an agent needs from the user. It stays open until a reply sent from it, No
 * reply needed, settling, or the agent, which closes what a message answered and withdraws what is
 * moot. Neither opening the thread nor writing in it ends one.
 */
export const THREAD_ASK_TEXT_MAX_LENGTH = 400;
/** What a reply, a push and a page quote of an ask's text. A reply answers the ask it quotes. */
export const THREAD_ASK_LINE_MAX_LENGTH = 120;
export const threadAskLine = (text: string) => text.slice(0, THREAD_ASK_LINE_MAX_LENGTH);
/** Entries a thread keeps. Open asks are always kept; the oldest resolved ones go first. */
export const THREAD_ASK_LIMIT = 20;

export const ThreadAskSource = Schema.Union([
  /**
   * The run of a top-level thread that needs the user: its agent asked with `ask_and_continue`, or
   * the run lost a question or failed (`lostQuestion`, `failedRun`). The type keeps its first name,
   * since older clients decode this union strictly.
   */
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

export const THREAD_ASK_HEADER_MAX_LENGTH = 24;
export const THREAD_ASK_WHY_MAX_LENGTH = 500;
export const THREAD_ASK_OPTION_MAX_LENGTH = 60;
export const THREAD_ASK_OPTION_DESCRIPTION_MAX_LENGTH = 240;
export const THREAD_ASK_OPTIONS_MAX = 5;
export const THREAD_ASK_QUESTION_MAX_LENGTH = 4_000;

/** The question: what the user must decide or do, for someone who has not read the thread. */
export const ThreadAskText = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_ASK_TEXT_MAX_LENGTH),
);
/** The question in a word or two, which tells a thread's asks apart. */
export const ThreadAskHeader = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_ASK_HEADER_MAX_LENGTH),
);
/** An option as its agent offers it. */
export const ThreadAskOption = Schema.Struct({
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(THREAD_ASK_OPTION_MAX_LENGTH)),
  description: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(THREAD_ASK_OPTION_DESCRIPTION_MAX_LENGTH)),
  ),
  recommended: Schema.optional(Schema.Boolean),
});
export type ThreadAskOption = typeof ThreadAskOption.Type;
export const ThreadAskOptions = Schema.Array(ThreadAskOption).check(
  Schema.isMaxLength(THREAD_ASK_OPTIONS_MAX),
);
/** The background: what this is about, and what happens until the user answers. */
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

/** An option as the user picks it. An answer names the `id`, which a changed ask keeps with its label. */
export const ThreadAskChoice = Schema.Struct({
  id: TrimmedNonEmptyString,
  ...ThreadAskOption.fields,
});
export type ThreadAskChoice = typeof ThreadAskChoice.Type;

/** What the user picked. Empty when they wrote the answer. */
export const ThreadAskAnswer = Schema.Struct({
  /** The choices picked, by id. */
  choiceIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** The user left the decision to the agent. */
  decide: Schema.optional(Schema.Boolean),
});
export type ThreadAskAnswer = typeof ThreadAskAnswer.Type;

export const ThreadAsk = Schema.Struct({
  id: ThreadAskId,
  source: ThreadAskSource,
  header: Schema.optional(TrimmedNonEmptyString),
  text: TrimmedNonEmptyString,
  /** The labels of `choices`, all that apps from before `choices` read. */
  options: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** Thread lists don't carry them. Absent on asks raised before asks explained their options. */
  choices: Schema.optional(Schema.Array(ThreadAskChoice)),
  /** The user may pick several choices. */
  multiSelect: Schema.optional(Schema.Boolean),
  why: Schema.optional(TrimmedNonEmptyString),
  /** Thread lists don't carry it. */
  lostQuestion: Schema.optional(ThreadAskLostQuestion),
  failedRun: Schema.optional(ThreadAskFailedRun),
  raisedAt: IsoDateTime,
  status: ThreadAskStatus,
  resolvedAt: Schema.optional(IsoDateTime),
  /**
   * The user message that answered it, so cancelling that queued message reopens the ask. Absent
   * when the agent closed it as answered.
   */
  answeredBy: Schema.optional(MessageId),
  /** What `answeredBy` picked, as its record said. Absent when it picked nothing. */
  answer: Schema.optional(ThreadAskAnswer),
  /**
   * Present while the agent still has to hear that the user skipped the ask: the last attempt whose
   * prompt named it, or null until one did.
   */
  skipToldIn: Schema.optional(Schema.NullOr(RunAttemptId)),
  /** The run in which the agent heard it. Rewinding that run takes it back. */
  skipHeardIn: Schema.optional(RunId),
  /**
   * The run since which the agent doesn't know the ask: it cleared the conversation, or it asked and
   * was rewound.
   */
  outOfContext: Schema.optional(RunId),
  /**
   * A page ask's record of what each version of the page showed, newest last and bounded: the
   * line, or null for none. A page's send answers with the line its version showed. Absent on
   * page asks raised before versions were recorded, and on `turn_end` asks.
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
  ({ id, source, header, text, options, why, raisedAt }) => ({
    id,
    source,
    header,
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
  (asks ?? []).flatMap(({ id, source, header, text, options, why, raisedAt, status }) =>
    status === "open"
      ? [
          {
            id,
            source,
            ...(header === undefined ? {} : { header }),
            text,
            ...(options === undefined || options.length === 0 ? {} : { options }),
            ...(why === undefined ? {} : { why }),
            raisedAt,
          },
        ]
      : [],
  );

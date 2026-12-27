import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { THREAD_ASK_TEXT_MAX_LENGTH } from "./threadAsks.ts";
import {
  RelayAgentActivitySnapshotResponse,
  RelayAgentAwarenessPhase,
  RelayDeviceRegistrationRequest,
  RelayDeviceUnregistrationParams,
  RelayLiveActivityRegistrationRequest,
} from "./relay.ts";

export {
  RelayAgentActivitySnapshotResponse as AgentAwarenessSnapshot,
  RelayDeviceRegistrationRequest as AgentAwarenessDeviceRegistrationInput,
  RelayDeviceUnregistrationParams as AgentAwarenessDeviceUnregistrationInput,
  RelayLiveActivityRegistrationRequest as AgentAwarenessLiveActivityRegistrationInput,
};

export const AgentAwarenessRegistrationResult = Schema.Struct({
  accepted: Schema.Literal(true),
  deliveryConfigured: Schema.Boolean,
});
export type AgentAwarenessRegistrationResult = typeof AgentAwarenessRegistrationResult.Type;

export class AgentAwarenessServiceError extends Schema.TaggedError<AgentAwarenessServiceError>()(
  "AgentAwarenessServiceError",
  {
    message: Schema.String,
  },
) {}

// Fork: free-text replies from notification actions. See patches/notification-replies.md.
export const ThreadReplyInput = Schema.Struct({
  replyId: TrimmedNonEmptyString,
  text: TrimmedNonEmptyString,
  /**
   * The alert the reply came from, as its notification named it. The field keeps the name it had
   * when only an ask's alert carried one, because installed apps send it back under that name.
   */
  askId: Schema.optional(TrimmedNonEmptyString),
  /** That notification's whole question: the reply answers the ask only while it asks this. */
  askText: Schema.optional(Schema.String.check(Schema.isMaxLength(THREAD_ASK_TEXT_MAX_LENGTH))),
});
export type ThreadReplyInput = typeof ThreadReplyInput.Type;

/** Why a reply can't be delivered without the full client. */
export const ThreadReplyRejectionReason = Schema.Literals([
  // An approval blocks the thread, and text can't approve or deny it.
  "approval_pending",
  // The pending question has several parts, or couldn't be read back.
  "question_needs_client",
  // The question only accepts its listed options, and the text matched none.
  "no_matching_option",
]);
export type ThreadReplyRejectionReason = typeof ThreadReplyRejectionReason.Type;

export const ThreadReplyResult = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literals(["answered", "sent", "already_delivered"]),
    /** The reply answers an ask that had already ended (replaced, answered or dismissed). */
    olderAsk: Schema.optional(Schema.Literal(true)),
  }),
  Schema.Struct({ outcome: Schema.Literal("rejected"), reason: ThreadReplyRejectionReason }),
]);
export type ThreadReplyResult = typeof ThreadReplyResult.Type;

// Fork: compact thread state for the Apple Watch. See patches/apple-watch.md.
/** One thread in the watch's list: where it lives and what its agent is doing. */
export const ThreadGlanceRow = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  projectTitle: Schema.String,
  threadTitle: Schema.String,
  phase: RelayAgentAwarenessPhase,
  updatedAt: Schema.String,
});
export type ThreadGlanceRow = typeof ThreadGlanceRow.Type;

/** Threads that need the user, are working, or finished recently, attention first. */
export const ThreadGlanceList = Schema.Struct({
  threads: Schema.Array(ThreadGlanceRow),
});
export type ThreadGlanceList = typeof ThreadGlanceList.Type;

/** A pending question simple enough to answer from the wrist: one part, plain options. */
export const ThreadGlanceQuestion = Schema.Struct({
  text: Schema.String,
  options: Schema.Array(Schema.String),
  allowsFreeText: Schema.Boolean,
});
export type ThreadGlanceQuestion = typeof ThreadGlanceQuestion.Type;

/**
 * One thread, summarized for a small screen. `phase` is null for a thread with nothing to
 * report yet. Answers and follow-ups go through the thread reply endpoint.
 */
export const ThreadGlance = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  projectTitle: Schema.String,
  threadTitle: Schema.String,
  modelTitle: Schema.String,
  phase: Schema.NullOr(RelayAgentAwarenessPhase),
  updatedAt: Schema.String,
  // Plain text from the start of the agent's latest message.
  excerpt: Schema.optional(Schema.String),
  question: Schema.optional(ThreadGlanceQuestion),
  canStop: Schema.Boolean,
});
export type ThreadGlance = typeof ThreadGlance.Type;

import {
  AskReplyContextRecord,
  HtmlRenderContextRecord,
  THREAD_ASK_LIMIT,
  THREAD_ASK_SHOWN_LIMIT,
  type MessageId,
  type OrchestrationMessageContext,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type RunId,
  type ThreadAsk,
  ThreadAskId,
} from "@t3tools/contracts";
import { withOnlyAskReply } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { isUserReply } from "./userTurn.ts";

export type ThreadAskCommand = Extract<
  OrchestrationV2ServerCommand,
  {
    readonly type:
      | "thread.ask.raise"
      | "thread.ask.withdraw"
      | "thread.ask.dismiss"
      | "thread.ask.page-version";
  }
>;

type AskRun = Pick<OrchestrationV2Run, "id" | "status" | "completedAt">;

const isAskReply = Schema.is(AskReplyContextRecord);
const isPageRecord = Schema.is(HtmlRenderContextRecord);

/** The page a message came from, when an `html_render` page sent it. */
function pageSendOf(
  context: { readonly records: ReadonlyArray<unknown> } | undefined,
): HtmlRenderContextRecord | undefined {
  return context?.records.find(isPageRecord);
}

/** Keeps every open ask and only the newest resolved ones. */
function trimAsks(asks: ReadonlyArray<ThreadAsk>): Array<ThreadAsk> {
  let resolvedBudget = THREAD_ASK_LIMIT - asks.filter((ask) => ask.status === "open").length;
  const kept: Array<ThreadAsk> = [];
  for (const ask of asks.toReversed()) {
    if (ask.status !== "open") {
      if (resolvedBudget <= 0) continue;
      resolvedBudget -= 1;
    }
    kept.push(ask);
  }
  return kept.toReversed();
}

const resolve = (
  ask: ThreadAsk,
  status: Exclude<ThreadAsk["status"], "open">,
  now: DateTime.Utc,
): ThreadAsk => ({ ...ask, status, resolvedAt: DateTime.formatIso(now) });

/**
 * Applies an ask command to the thread. A command with nothing to change returns the thread
 * itself, so a late detector, a repeated dismiss, or a withdraw of a resolved ask is a no-op.
 */
export function decideThreadAskCommand(input: {
  readonly thread: OrchestrationV2AppThread;
  readonly command: ThreadAskCommand;
  readonly now: DateTime.Utc;
  /** Only a `turn_end` raise reads these: its run, and the runs of the thread's `turn_end` asks. */
  readonly runs: ReadonlyArray<AskRun>;
  /** When the user's latest reply arrived (`ProjectionStore.getLatestUserReply`). */
  readonly latestUserReplyAt: DateTime.Utc | null;
}): OrchestrationV2AppThread {
  const { thread, command, now } = input;
  const asks = thread.asks ?? [];
  const withAsks = (next: ReadonlyArray<ThreadAsk>) => ({
    ...thread,
    asks: trimAsks(next),
    updatedAt: now,
  });
  if (command.type === "thread.ask.page-version") {
    if (thread.archivedAt !== null || thread.deletedAt !== null) return thread;
    const { renderId, attachmentId } = command;
    const decided =
      command.ask === undefined
        ? thread
        : decideThreadAskCommand({
            ...input,
            command:
              command.ask === ""
                ? {
                    type: "thread.ask.withdraw",
                    commandId: command.commandId,
                    threadId: thread.id,
                    renderId,
                  }
                : {
                    type: "thread.ask.raise",
                    commandId: command.commandId,
                    threadId: thread.id,
                    askId: ThreadAskId.make(`page:${attachmentId}`),
                    source: {
                      type: "page",
                      renderId,
                      ...(command.runId === undefined ? {} : { runId: command.runId }),
                    },
                    text: command.ask,
                  },
          });
    // The page's open ask, else its latest, records what this version showed.
    const pageAsks = (decided.asks ?? []).filter(
      (ask) => ask.source.type === "page" && ask.source.renderId === renderId,
    );
    const open = pageAsks.find((ask) => ask.status === "open");
    const recording = open ?? pageAsks.at(-1);
    if (recording === undefined) return decided;
    const entry = { attachmentId, text: open === undefined ? null : open.text };
    const shown = [...(recording.shown ?? []), entry].slice(-THREAD_ASK_SHOWN_LIMIT);
    // Clients show or open only the version that showed the ask's current line.
    const paired = shown.findLast((version) => version.text === recording.text)?.attachmentId;
    if (recording.source.type !== "page") return decided;
    const { attachmentId: _previous, ...source } = recording.source;
    return {
      ...decided,
      asks: (decided.asks ?? []).map((ask) =>
        ask === recording
          ? {
              ...ask,
              source: paired === undefined ? source : { ...source, attachmentId: paired },
              shown,
            }
          : ask,
      ),
      updatedAt: now,
    };
  }

  switch (command.type) {
    case "thread.ask.raise": {
      if (thread.archivedAt !== null || thread.deletedAt !== null) return thread;
      const source = command.source;
      const raised: ThreadAsk = {
        id: command.askId,
        source,
        text: command.text,
        ...(command.options === undefined || command.options.length === 0
          ? {}
          : { options: command.options }),
        ...(command.why === undefined ? {} : { why: command.why }),
        raisedAt: DateTime.formatIso(now),
        status: "open",
      };
      let next: Array<ThreadAsk>;
      if (source.type === "page") {
        const open = asks.find(
          (ask) =>
            ask.status === "open" &&
            ask.source.type === "page" &&
            ask.source.renderId === source.renderId,
        );
        // A page has one ask, waiting since it was first raised; the run that set it last owns
        // it. A later version that changes the line changes its text, and a reply that showed
        // the earlier line answers that earlier decision (`withAskReplyStatus`).
        if (open !== undefined) {
          return open.text === command.text &&
            open.source.type === "page" &&
            open.source.runId === source.runId
            ? thread
            : withAsks(
                asks.map((ask) => (ask === open ? { ...ask, source, text: command.text } : ask)),
              );
        }
        next = [...asks, raised];
      } else {
        const endedAt = (runId: RunId) =>
          input.runs.find((run) => run.id === runId && run.status === "completed")?.completedAt ??
          null;
        const ended = endedAt(source.runId);
        if (ended === null) return thread;
        // Queued runs can finish out of order, so completion and arrival times decide, not ordinals.
        const after = (at: DateTime.Utc | null) => at !== null && DateTime.isGreaterThan(at, ended);
        if (
          after(input.latestUserReplyAt) ||
          // Once for each run, and never under an ask of a run that ended later, in any status.
          asks.some(
            (ask) =>
              ask.source.type === "turn_end" &&
              (ask.source.runId === source.runId || after(endedAt(ask.source.runId))),
          )
        ) {
          return thread;
        }
        const open = asks.find((ask) => ask.status === "open" && ask.source.type === "turn_end");
        next = [...asks.map((ask) => (ask === open ? resolve(ask, "replaced", now) : ask)), raised];
      }
      // A new ask needs the user: the thread returns to the inbox, and a settled one comes back.
      const returned = { ...withAsks(next), returnedAt: raised.raisedAt };
      return thread.settledOverride === "settled"
        ? { ...returned, settledOverride: null, settledAt: null, unsettledAt: now }
        : returned;
    }
    case "thread.ask.withdraw": {
      const open = asks.find(
        (ask) =>
          ask.status === "open" &&
          ask.source.type === "page" &&
          ask.source.renderId === command.renderId,
      );
      return open === undefined
        ? thread
        : withAsks(asks.map((ask) => (ask === open ? resolve(ask, "withdrawn", now) : ask)));
    }
    case "thread.ask.dismiss": {
      const dismissed = (ask: ThreadAsk) =>
        ask.status === "open" && (command.askId === undefined || ask.id === command.askId);
      return asks.some(dismissed)
        ? withAsks(asks.map((ask) => (dismissed(ask) ? resolve(ask, "dismissed", now) : ask)))
        : thread;
    }
  }
}

/** Settling a thread ends its open asks. */
export function dismissOpenAsks(
  asks: ReadonlyArray<ThreadAsk>,
  now: DateTime.Utc,
): ReadonlyArray<ThreadAsk> {
  return asks.some((ask) => ask.status === "open")
    ? asks.map((ask) => (ask.status === "open" ? resolve(ask, "dismissed", now) : ask))
    : asks;
}

/** What binds a reply to one ask: the ask's id and the decision the user saw with it. */
export interface AskReplyBond {
  readonly askId: ThreadAskId;
  readonly text: string;
}

/**
 * The asks a reply names, or undefined for a reply that names none. A reply sent from an ask
 * answers that ask alone, and only while it asks what the user saw. A page's send from a client
 * that names its version is bound too (`withPageAskBinding`), also to nothing.
 */
export function boundAskReplies(
  context: { readonly records: ReadonlyArray<unknown> } | undefined,
): ReadonlyArray<AskReplyBond> | undefined {
  const bonds = (context?.records ?? []).flatMap((record) =>
    isAskReply(record) ? [{ askId: record.askId, text: record.text }] : [],
  );
  return bonds.length === 0 && pageSendOf(context)?.versionId === undefined ? undefined : bonds;
}

/**
 * A page's send bound to the page's ask with the line its version showed, as an ask of the same
 * page recorded it when the version was published (`ThreadAsk.shown`), whatever the client named.
 * A version that showed none, or that no ask recorded (also one published before versions were
 * recorded), answers no ask. A send without a version (older apps) stays as it was.
 */
export function withPageAskBinding<
  M extends { readonly text: string; readonly context?: OrchestrationMessageContext | undefined },
>(message: M, asks: ReadonlyArray<ThreadAsk> | undefined): M {
  const page = pageSendOf(message.context);
  if (message.context === undefined || page?.versionId === undefined) return message;
  const pageAsks = (asks ?? []).filter(
    (ask) => ask.source.type === "page" && ask.source.renderId === page.renderId,
  );
  const recorded = pageAsks.flatMap((ask) =>
    (ask.shown ?? []).flatMap((entry) =>
      entry.attachmentId === page.versionId ? [{ ask, text: entry.text }] : [],
    ),
  )[0];
  const bond =
    recorded === undefined || recorded.text === null
      ? null
      : { id: recorded.ask.id, text: recorded.text };
  const named = message.context.records.filter(isAskReply);
  if (
    named.length === (bond === null ? 0 : 1) &&
    named[0]?.askId === bond?.id &&
    named[0]?.text === bond?.text
  ) {
    return message;
  }
  return withOnlyAskReply({ ...message, context: message.context }, bond);
}

const replyAnswers = (bound: ReadonlyArray<AskReplyBond> | undefined, ask: ThreadAsk) =>
  bound === undefined || bound.some((bond) => bond.askId === ask.id && bond.text === ask.text);

/** A user-authored message answers every open ask of its thread, or those it names. */
export function threadAfterUserReply(
  thread: OrchestrationV2AppThread,
  messageId: MessageId,
  now: DateTime.Utc,
  bound?: ReadonlyArray<AskReplyBond>,
): OrchestrationV2AppThread {
  const asks = thread.asks ?? [];
  const answered = (ask: ThreadAsk) => ask.status === "open" && replyAnswers(bound, ask);
  if (!asks.some(answered)) return thread;
  return {
    ...thread,
    asks: trimAsks(
      asks.map((ask) =>
        answered(ask) ? { ...resolve(ask, "answered", now), answeredBy: messageId } : ask,
      ),
    ),
    updatedAt: now,
  };
}

type ReplyMessage = Parameters<typeof isUserReply>[0] &
  Pick<OrchestrationV2ConversationMessage, "id" | "runId" | "createdAt">;

/**
 * The user cancelled a queued reply, so the agent never got it. Each ask it answered passes to the
 * user's next reply after that ask, or opens again without one. An ask stays as it is when a newer
 * ask, in any status, took the same place meanwhile.
 */
export function threadAfterCancelledReply(
  thread: OrchestrationV2AppThread,
  messageId: MessageId,
  now: DateTime.Utc,
  /** The thread's user messages and runs, read before the cancellation. */
  transcript: {
    readonly messages: ReadonlyArray<ReplyMessage>;
    readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status" | "startedAt">>;
  },
): OrchestrationV2AppThread {
  const asks = thread.asks ?? [];
  if (!asks.some((ask) => ask.status === "answered" && ask.answeredBy === messageId)) {
    return thread;
  }
  const sameSlot = (left: ThreadAsk, right: ThreadAsk) =>
    left.source.type === "turn_end"
      ? right.source.type === "turn_end"
      : right.source.type === "page" && right.source.renderId === left.source.renderId;
  // The rule of `ProjectionStore.getLatestUserReply`: a send cancelled before it ran is no reply.
  const replies = transcript.messages
    .filter((message) => {
      if (message.id === messageId || !isUserReply(message)) return false;
      const run = transcript.runs.find((candidate) => candidate.id === message.runId);
      return !(run?.status === "cancelled" && run.startedAt === null);
    })
    .toSorted((left, right) => DateTime.Order(left.createdAt, right.createdAt));
  const stillQueued = (message: ReplyMessage) =>
    transcript.runs.find((run) => run.id === message.runId)?.status === "queued";
  let changed = false;
  const next = asks.map((ask, index): ThreadAsk => {
    if (ask.status !== "answered" || ask.answeredBy !== messageId) return ask;
    // Asks are kept in the order they were raised.
    if (asks.slice(index + 1).some((other) => sameSlot(ask, other))) return ask;
    changed = true;
    const raisedAt = DateTime.makeUnsafe(ask.raisedAt);
    const reply = replies.find((message) => {
      const bound = boundAskReplies(message.context);
      return (
        DateTime.isGreaterThan(message.createdAt, raisedAt) &&
        replyAnswers(bound, ask) &&
        // A reply bound to the ask takes it only while its run is queued, before the provider reads
        // its stamp; a run that started, failed or ended keeps what it was told.
        (bound === undefined || stillQueued(message))
      );
    });
    if (reply !== undefined) return { ...ask, answeredBy: reply.id };
    const { resolvedAt: _resolvedAt, answeredBy: _answeredBy, ...open } = ask;
    return { ...open, status: "open" };
  });
  return changed ? { ...thread, asks: next, updatedAt: now } : thread;
}

/**
 * Stamps each ask a reply names with how it stood when the reply arrived, so the agent never
 * applies an answer to an ask that had ended to another step. An ask this message answered was
 * open then, also when the server delivers the stored message again. A client's stamp is replaced.
 */
export function withAskReplyStatus<
  C extends {
    readonly messageId?: MessageId | undefined;
    readonly context?: OrchestrationMessageContext | undefined;
  },
>(command: C, asks: ReadonlyArray<ThreadAsk> | undefined): C {
  const records = command.context?.records;
  if (records === undefined || !records.some(isAskReply)) return command;
  const statusOf = (record: AskReplyContextRecord): AskReplyContextRecord["status"] => {
    const ask = asks?.find((candidate) => candidate.id === record.askId);
    if (ask === undefined) return "missing";
    if (command.messageId !== undefined && ask.answeredBy === command.messageId) return "open";
    // The ask asks something else now: the reply answers the decision the user saw.
    return ask.status === "open" && ask.text !== record.text ? "replaced" : ask.status;
  };
  return {
    ...command,
    context: {
      ...command.context,
      records: records.map((record) =>
        isAskReply(record) ? { ...record, status: statusOf(record) } : record,
      ),
    },
  };
}

/**
 * The context of a stored reply restamped against the thread's asks now, or null when its stamps
 * already agree: a reply that came to answer an ask after another reply was cancelled.
 */
export function restampedAskReply(
  message: { readonly id: MessageId; readonly context?: OrchestrationMessageContext | undefined },
  asks: ReadonlyArray<ThreadAsk> | undefined,
): OrchestrationMessageContext | null {
  const stored = message.context;
  if (stored === undefined) return null;
  const { context } = withAskReplyStatus({ messageId: message.id, context: stored }, asks);
  if (context === undefined) return null;
  const changed = context.records.some((record, index) => {
    const before = stored.records[index];
    return isAskReply(record) && isAskReply(before) && record.status !== before.status;
  });
  return changed ? context : null;
}

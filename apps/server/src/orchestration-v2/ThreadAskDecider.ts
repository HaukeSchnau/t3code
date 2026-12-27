// oxlint-disable effecttsgo/node-builtin-import -- an option id is a synchronous sha256 inside a pure decider
import * as NodeCrypto from "node:crypto";
import {
  AskReplyContextRecord,
  HtmlRenderContextRecord,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import {
  THREAD_ASK_LIMIT,
  THREAD_ASK_SHOWN_LIMIT,
  type ThreadAsk,
  type ThreadAskFailedRun,
  type ThreadAskAnswer,
  type ThreadAskChoice,
  type ThreadAskOption,
  threadOpenAsks,
} from "@t3tools/contracts/threadAsks";
import { type MessageId, type RunId, ThreadAskId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2TurnItem,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  isReplyToAsk,
  lostQuestionsAnsweredBy,
  projectComposerContextForProvider,
  withOnlyAskReply,
} from "@t3tools/shared/composerContextReferences";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { isUserReply } from "./userTurn.ts";
import { isSlashCommandMessage, quoteSlashCommands } from "./ContextHandoffDelivery.ts";
import {
  objectedWith,
  objectionOf,
  threadAfterPageVersion,
  withoutObjectionOf,
} from "./ThreadFrontPage.ts";

export type ThreadAskCommand = Extract<
  OrchestrationV2ServerCommand,
  {
    readonly type:
      | "thread.ask.raise"
      | "thread.ask.withdraw"
      | "thread.ask.answer"
      | "thread.ask.skips-named"
      | "thread.ask.dismiss"
      | "thread.ask.page-version";
  }
>;

type AskRun = Pick<OrchestrationV2Run, "id" | "completedAt">;

const isAskReply = Schema.is(AskReplyContextRecord);
const isPageRecord = Schema.is(HtmlRenderContextRecord);

/** The page a message came from, when an `html_render` page sent it. */
function pageSendOf(
  context: { readonly records: ReadonlyArray<unknown> } | undefined,
): HtmlRenderContextRecord | undefined {
  return context?.records.find(isPageRecord);
}

/**
 * Keeps every open ask and only the newest resolved ones. A lost question stays while the reply
 * that answers it waits to run, since the agent gets the question from it with that reply. A skipped
 * one stays until the agent heard of it.
 */
function trimAsks(
  asks: ReadonlyArray<ThreadAsk>,
  waitingReplyIds: ReadonlySet<MessageId>,
): Array<ThreadAsk> {
  const outsideBudget = (ask: ThreadAsk) =>
    ask.status === "open" ||
    isSkipped(ask) ||
    (ask.lostQuestion !== undefined &&
      ask.answeredBy !== undefined &&
      waitingReplyIds.has(ask.answeredBy));
  let resolvedBudget = THREAD_ASK_LIMIT - asks.filter(outsideBudget).length;
  const kept: Array<ThreadAsk> = [];
  for (const ask of asks.toReversed()) {
    if (!outsideBudget(ask)) {
      if (resolvedBudget <= 0) continue;
      resolvedBudget -= 1;
    }
    kept.push(ask);
  }
  return kept.toReversed();
}

/** An ask the agent declared itself (`ask_and_continue`). Several can wait at once. */
export const isDeclaredAsk = (ask: ThreadAsk) =>
  ask.source.type === "turn_end" && ask.lostQuestion === undefined && ask.failedRun === undefined;

/** The open failed-run ask of `runId`, or of any run when `runId` is undefined. */
const isOpenFailedRun = (
  ask: ThreadAsk,
  runId?: RunId,
): ask is ThreadAsk & { readonly failedRun: ThreadAskFailedRun } =>
  ask.status === "open" &&
  ask.failedRun !== undefined &&
  ask.source.type === "turn_end" &&
  (runId === undefined || ask.source.runId === runId);

const resolve = (
  ask: ThreadAsk,
  status: Exclude<ThreadAsk["status"], "open">,
  now: DateTime.Utc,
): ThreadAsk => ({ ...ask, status, resolvedAt: DateTime.formatIso(now) });

/** Ends an ask the user skipped. The agent has to hear of it when it was the one to ask. */
const skip = (ask: ThreadAsk, now: DateTime.Utc): ThreadAsk => ({
  ...resolve(ask, "dismissed", now),
  ...(ask.failedRun === undefined ? { skipToldIn: null } : {}),
});

/**
 * An option's id: 48 bits of its label's hash. An answer on its way so still means what the user
 * picked after its agent took that option back and offered another. It is a number because a server
 * from before 27 December 2026 counts on from the highest one.
 */
const choiceIdOf = (label: string) =>
  String(parseInt(NodeCrypto.createHash("sha256").update(label).digest("hex").slice(0, 12), 16));

/** The options with their ids. An option the ask already has keeps the one it was offered with. */
const askChoices = (
  options: ReadonlyArray<ThreadAskOption>,
  known: ThreadAsk | undefined,
): ReadonlyArray<ThreadAskChoice> =>
  options.map((option) => ({
    ...option,
    id:
      known?.choices?.find((choice) => choice.label === option.label)?.id ??
      choiceIdOf(option.label),
  }));

/**
 * Applies an ask command to the thread. A command with nothing to change returns the thread
 * itself, so a repeated ask or dismiss, or a withdraw of a resolved ask is a no-op.
 */
export function decideThreadAskCommand(input: {
  readonly thread: OrchestrationV2AppThread;
  readonly command: ThreadAskCommand;
  readonly now: DateTime.Utc;
  /** Only a `turn_end` raise reads it: the run it names. */
  readonly runs: ReadonlyArray<AskRun>;
  /**
   * When the user's latest reply after the run arrived (`ProjectionStore.getLatestUserReply`); for
   * a lost question, of the replies no longer queued.
   */
  readonly latestUserReplyAt: DateTime.Utc | null;
  /** For a lost question without such a reply: the newest reply still queued after its run. */
  readonly queuedReplyId: MessageId | null;
  /** The thread's replies whose runs have yet to run (`trimAsks`). */
  readonly waitingReplyIds: ReadonlySet<MessageId>;
}): OrchestrationV2AppThread {
  const { thread, command, now } = input;
  const asks = thread.asks ?? [];
  const withAsks = (next: ReadonlyArray<ThreadAsk>) => ({
    ...thread,
    asks: trimAsks(next, input.waitingReplyIds),
    updatedAt: now,
  });
  if (command.type === "thread.ask.page-version") {
    if (thread.archivedAt !== null || thread.deletedAt !== null) return thread;
    const versioned = threadAfterPageVersion(thread, command, now);
    const { renderId, attachmentId } = command;
    const isPageAsk = (ask: ThreadAsk) =>
      ask.source.type === "page" && ask.source.renderId === renderId;
    const waiting = asks.find((ask) => ask.status === "open" && isPageAsk(ask));
    const base = { commandId: command.commandId, threadId: thread.id };
    const change: ThreadAskCommand | undefined =
      command.ask === undefined
        ? undefined
        : command.ask !== ""
          ? {
              ...base,
              type: "thread.ask.raise",
              askId: ThreadAskId.make(`page:${attachmentId}`),
              source: {
                type: "page",
                renderId,
                ...(command.runId === undefined ? {} : { runId: command.runId }),
              },
              text: command.ask,
            }
          : waiting === undefined
            ? undefined
            : { ...base, type: "thread.ask.withdraw", askId: waiting.id };
    const decided =
      change === undefined
        ? versioned
        : decideThreadAskCommand({ ...input, thread: versioned, command: change });
    // The page's open ask, else its latest, records what this version showed.
    const pageAsks = (decided.asks ?? []).filter(isPageAsk);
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
      const choices = askChoices(
        command.options ?? [],
        asks.find((ask) => ask.id === command.askId),
      );
      const raised: ThreadAsk = {
        id: command.askId,
        source,
        ...(command.header === undefined ? {} : { header: command.header }),
        text: command.text,
        ...(choices.length === 0
          ? {}
          : { options: choices.map((choice) => choice.label), choices }),
        ...(command.multiSelect === true ? { multiSelect: true } : {}),
        ...(command.why === undefined ? {} : { why: command.why }),
        ...(command.lostQuestion === undefined ? {} : { lostQuestion: command.lostQuestion }),
        ...(command.failedRun === undefined ? {} : { failedRun: command.failedRun }),
        raisedAt: DateTime.formatIso(now),
        status: "open",
      };
      let next: Array<ThreadAsk>;
      if (command.lostQuestion !== undefined && source.type === "turn_end") {
        const endedAt = input.runs.find((run) => run.id === source.runId)?.completedAt ?? null;
        // Once per question, so Skip sticks; and not once the user wrote after it died.
        if (
          endedAt === null ||
          asks.some((ask) => ask.id === command.askId) ||
          (input.latestUserReplyAt !== null &&
            DateTime.isGreaterThan(input.latestUserReplyAt, endedAt))
        ) {
          return thread;
        }
        // The question is what the failed run needs from the user, so it takes the failure's place.
        const withoutFailure = asks.map((ask) =>
          isOpenFailedRun(ask, source.runId) ? resolve(ask, "replaced", now) : ask,
        );
        // The user can still cancel that reply, so it answers the ask as if it had been open, and
        // cancelling it opens the ask (`threadAfterCancelledReply`).
        if (input.queuedReplyId !== null) {
          return withAsks([
            ...withoutFailure,
            { ...resolve(raised, "answered", now), answeredBy: input.queuedReplyId },
          ]);
        }
        next = [...withoutFailure, raised];
      } else if (command.failedRun !== undefined && source.type === "turn_end") {
        const endedAt = input.runs.find((run) => run.id === source.runId)?.completedAt ?? null;
        // Once per failure, not once the user wrote after it, and not beside its lost question.
        if (
          endedAt === null ||
          asks.some(
            (ask) =>
              ask.id === command.askId ||
              (ask.lostQuestion !== undefined &&
                ask.source.type === "turn_end" &&
                ask.source.runId === source.runId),
          ) ||
          (input.latestUserReplyAt !== null &&
            DateTime.isGreaterThan(input.latestUserReplyAt, endedAt))
        ) {
          return thread;
        }
        // A thread has one failure waiting: a newer one takes an older one's place.
        next = [
          ...asks.map((ask) => (isOpenFailedRun(ask) ? resolve(ask, "replaced", now) : ask)),
          raised,
        ];
      } else if (source.type === "page") {
        const open = asks.find(
          (ask) =>
            ask.status === "open" &&
            ask.source.type === "page" &&
            ask.source.renderId === source.renderId,
        );
        // A page has one ask, which the run that set it last owns. A later version that changes the
        // line asks a new question under the same id, and a reply that showed the earlier line
        // answers that earlier decision (`withAskReplyStatus`).
        if (open?.text === command.text) {
          return open.source.type === "page" && open.source.runId === source.runId
            ? thread
            : withAsks(asks.map((ask) => (ask === open ? { ...ask, source } : ask)));
        }
        next = [
          ...asks.filter((ask) => ask !== open),
          open === undefined
            ? raised
            : { ...open, source, text: command.text, raisedAt: raised.raisedAt },
        ];
      } else {
        const active = input.runs.some(
          (run) => run.id === source.runId && run.completedAt === null,
        );
        const known = asks.find((ask) => ask.id === command.askId);
        if (!active) return thread;
        if (known !== undefined) {
          // It keeps the run that asked, and its time while it asks the same; an ask that ended
          // stays ended.
          if (known.status !== "open" || !isDeclaredAsk(known)) return thread;
          const changed = { ...raised, source: known.source };
          if (known.text === command.text) {
            return withAsks(
              asks.map((ask) => (ask === known ? { ...changed, raisedAt: known.raisedAt } : ask)),
            );
          }
          next = [...asks.filter((ask) => ask !== known), changed];
        } else {
          if (asks.some((ask) => ask.status === "open" && ask.text === command.text)) return thread;
          next = [...asks, raised];
        }
      }
      // A new question needs the user: the thread returns to the inbox, and a settled one comes back.
      const returned = { ...withAsks(next), returnedAt: raised.raisedAt };
      return thread.settledOverride === "settled"
        ? { ...returned, settledOverride: null, settledAt: null, unsettledAt: now }
        : returned;
    }
    case "thread.ask.withdraw": {
      const open = asks.find((ask) => ask.status === "open" && ask.id === command.askId);
      return open === undefined
        ? thread
        : withAsks(asks.map((ask) => (ask === open ? resolve(ask, "withdrawn", now) : ask)));
    }
    case "thread.ask.answer": {
      const answered = (ask: ThreadAsk) => ask.status === "open" && command.askIds.includes(ask.id);
      return asks.some(answered)
        ? withAsks(asks.map((ask) => (answered(ask) ? resolve(ask, "answered", now) : ask)))
        : thread;
    }
    case "thread.ask.skips-named": {
      const named = (ask: ThreadAsk) => isSkipped(ask) && command.askIds.includes(ask.id);
      return asks.some(named)
        ? withAsks(
            asks.map((ask) => (named(ask) ? { ...ask, skipToldIn: command.attemptId } : ask)),
          )
        : thread;
    }
    case "thread.ask.dismiss": {
      const dismissed = (ask: ThreadAsk) =>
        ask.status === "open" && (command.askId === undefined || ask.id === command.askId);
      return asks.some(dismissed)
        ? withAsks(asks.map((ask) => (dismissed(ask) ? skip(ask, now) : ask)))
        : thread;
    }
  }
}

/** A run that started after a failure and completed ends that failure's ask: the thread went on. */
export function withdrawFailedRunAsks(
  asks: ReadonlyArray<ThreadAsk>,
  completed: Pick<OrchestrationV2Run, "startedAt">,
  now: DateTime.Utc,
): ReadonlyArray<ThreadAsk> {
  const { startedAt } = completed;
  if (startedAt === null) return asks;
  const moot = (ask: ThreadAsk) =>
    isOpenFailedRun(ask) && Date.parse(ask.failedRun.failedAt) < DateTime.toEpochMillis(startedAt);
  return asks.some(moot)
    ? asks.map((ask) => (moot(ask) ? resolve(ask, "withdrawn", now) : ask))
    : asks;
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
export type AskReplyBond = ThreadAskAnswer &
  Pick<AskReplyContextRecord, "askId" | "text" | "question">;

const answerOf = ({ choiceIds, decide }: ThreadAskAnswer): ThreadAskAnswer => ({
  ...(choiceIds === undefined || choiceIds.length === 0 ? {} : { choiceIds }),
  ...(decide === true ? { decide } : {}),
});

/** The ask as `messageId` answered it, with what it picked. */
function answeredWith(
  ask: ThreadAsk,
  messageId: MessageId,
  bound: ReadonlyArray<AskReplyBond> | undefined,
): ThreadAsk {
  const { answer: _previous, ...rest } = ask;
  const answer = answerOf(bound?.find((bond) => bond.askId === ask.id) ?? {});
  return {
    ...rest,
    answeredBy: messageId,
    ...(Object.keys(answer).length === 0 ? {} : { answer }),
  };
}

/**
 * The asks a reply names, or undefined for a reply that names none. A reply sent from an ask
 * answers that ask alone, and only while it asks what the user saw. A page's send is bound too
 * (`withPageAskBinding`), also to nothing when its client names the version.
 */
export function boundAskReplies(
  context: { readonly records: ReadonlyArray<unknown> } | undefined,
): ReadonlyArray<AskReplyBond> | undefined {
  const bonds = (context?.records ?? []).flatMap((record) =>
    isAskReply(record)
      ? [
          {
            askId: record.askId,
            text: record.text,
            ...(record.question === undefined ? {} : { question: record.question }),
            ...answerOf(record),
          },
        ]
      : [],
  );
  return bonds.length === 0 && pageSendOf(context)?.versionId === undefined ? undefined : bonds;
}

/**
 * A page's send bound to the page's ask with the line its version recorded (`ThreadAsk.shown`),
 * whatever the client named. A version that showed or recorded none answers no ask, and neither does
 * an objection. A send without a version (older apps) answers the page's open ask.
 */
export function withPageAskBinding<
  M extends { readonly text: string; readonly context?: OrchestrationMessageContext | undefined },
>(message: M, asks: ReadonlyArray<ThreadAsk> | undefined): M {
  const page = pageSendOf(message.context);
  if (message.context === undefined || page === undefined) return message;
  const pageAsks = (asks ?? []).filter(
    (ask) => ask.source.type === "page" && ask.source.renderId === page.renderId,
  );
  const named = message.context.records.filter(isAskReply);
  if (page.versionId === undefined) {
    const open = pageAsks.find((ask) => ask.status === "open");
    return open === undefined || named.length > 0
      ? message
      : withOnlyAskReply({ ...message, context: message.context }, open);
  }
  const recorded =
    page.objectsTo === undefined
      ? pageAsks.flatMap((ask) =>
          (ask.shown ?? []).flatMap((entry) =>
            entry.attachmentId === page.versionId ? [{ ask, text: entry.text }] : [],
          ),
        )[0]
      : undefined;
  const bond =
    recorded === undefined || recorded.text === null
      ? null
      : { id: recorded.ask.id, text: recorded.text };
  const [only] = named;
  if (bond === null ? only === undefined : named.length === 1 && isReplyToAsk(only!, bond)) {
    return message;
  }
  return withOnlyAskReply({ ...message, context: message.context }, bond);
}

/**
 * An ask T3 raised itself, about a failed run or a lost question. Any message settles it: it restarts
 * the run, or carries the question to the agent.
 */
export const isOwnAsk = (ask: ThreadAsk) => ask.source.type === "turn_end" && !isDeclaredAsk(ask);

/** A reply that names no ask answers only T3's own. The agent closes the others it answers. */
const replyAnswers = (bound: ReadonlyArray<AskReplyBond> | undefined, ask: ThreadAsk) =>
  bound === undefined ? isOwnAsk(ask) : bound.some((bond) => isReplyToAsk(bond, ask));

/**
 * A user reply answers asks; a command (`isSlashCommand`: `/compact`, `/goal`, a provider's own)
 * does not. A client sends `/compact` just ahead of the reply when the session went stale, and a
 * lost question's quote ahead of a command would turn it into an ordinary prompt.
 */
export const isAskAnswer = (message: Parameters<typeof isUserReply>[0]) =>
  isUserReply(message) && !isSlashCommand(message);

/** Ends the asks a user-authored message answers by itself (`replyAnswers`). */
export function threadAfterUserReply(
  thread: OrchestrationV2AppThread,
  messageId: MessageId,
  now: DateTime.Utc,
  bound?: ReadonlyArray<AskReplyBond>,
): OrchestrationV2AppThread {
  const asks = thread.asks ?? [];
  const answered = (ask: ThreadAsk) => ask.status === "open" && replyAnswers(bound, ask);
  if (!asks.some(answered)) return thread;
  // No trim: answering adds no ask, and a lost question it answers waits on this reply to run.
  return {
    ...thread,
    asks: asks.map((ask) =>
      answered(ask) ? answeredWith(resolve(ask, "answered", now), messageId, bound) : ask,
    ),
    updatedAt: now,
  };
}

type AgentReplies = Pick<OrchestrationV2AppThread, "asks" | "objections">;

const answeredAnAsk = (asks: ReadonlyArray<ThreadAsk>, messageId: MessageId) =>
  asks.some((ask) => ask.status === "answered" && ask.answeredBy === messageId);

/**
 * Whether the thread counts on the agent getting this message: it answered an ask or objected to a
 * decision. If the agent doesn't get it, `cancelledReplyEvents` takes that back.
 */
export const agentMustGet = (thread: AgentReplies | undefined, messageId: MessageId) =>
  thread !== undefined &&
  (answeredAnAsk(thread.asks ?? [], messageId) || objectedWith(thread, messageId));

/** Whether the message says which ask it answers or which decision it objects to. */
export const namesItsSubject = (
  context: { readonly records: ReadonlyArray<unknown> } | undefined,
) => (boundAskReplies(context)?.length ?? 0) > 0 || objectionOf(context) !== undefined;

type ReplyMessage = Parameters<typeof isUserReply>[0] &
  Pick<OrchestrationV2ConversationMessage, "id" | "runId" | "createdAt">;

/**
 * A reply the agent will not get as one (cancelled, edited, dropped by Stop) passes each ask it
 * answered to the user's next reply after that ask, else opens it, unless a newer ask of the same
 * page, or a newer failure, took its place. A lost question goes only to a reply still queued.
 */
export function threadAfterCancelledReply(
  thread: OrchestrationV2AppThread,
  messageId: MessageId,
  now: DateTime.Utc,
  /** The thread's user messages, their runs and turn items, read before the cancellation. */
  transcript: {
    readonly messages: ReadonlyArray<ReplyMessage>;
    readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status" | "startedAt">>;
  },
  /** The reply as the user edited it, which keeps the asks it still answers. */
  edited?: ReplyMessage,
): OrchestrationV2AppThread {
  const asks = thread.asks ?? [];
  if (!answeredAnAsk(asks, messageId)) return thread;
  // A thread has one failure waiting, so a newer failed run's ask holds an older one's slot.
  const sameSlot = (left: ThreadAsk, right: ThreadAsk) =>
    left.source.type === "turn_end"
      ? left.failedRun !== undefined && right.failedRun !== undefined
      : right.source.type === "page" && right.source.renderId === left.source.renderId;
  const droppedSteer = (message: ReplyMessage) =>
    transcript.turnItems?.some(
      (item) =>
        item.type === "user_message" &&
        item.messageId === message.id &&
        item.status === "cancelled",
    ) === true;
  // The rule of `ProjectionStore.getLatestUserReply`: a send cancelled before it ran is no reply.
  const replies = transcript.messages
    .filter((message) => {
      if (message.id === messageId || !isAskAnswer(message) || droppedSteer(message)) return false;
      const run = transcript.runs.find((candidate) => candidate.id === message.runId);
      return !(run?.status === "cancelled" && run.startedAt === null);
    })
    .toSorted((left, right) => DateTime.Order(left.createdAt, right.createdAt));
  const stillQueued = (message: ReplyMessage) =>
    transcript.runs.find((run) => run.id === message.runId)?.status === "queued";
  const kept = edited === undefined ? undefined : boundAskReplies(edited.context);
  const stillAnswers = (ask: ThreadAsk) =>
    edited !== undefined && isAskAnswer(edited) && replyAnswers(kept, ask);
  let changed = false;
  const next = asks.map((ask, index): ThreadAsk => {
    if (ask.status !== "answered" || ask.answeredBy !== messageId) return ask;
    if (stillAnswers(ask)) {
      // In the user's new words, which no longer pick what the reply picked before.
      if (ask.answer !== undefined) changed = true;
      return answeredWith(ask, messageId, kept);
    }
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
        // its stamp; a run that started, failed or ended keeps what it was told. So does a lost
        // question, which the agent gets with the reply that answers it.
        ((bound === undefined && ask.lostQuestion === undefined) || stillQueued(message))
      );
    });
    if (reply !== undefined) return answeredWith(ask, reply.id, boundAskReplies(reply.context));
    const { resolvedAt: _resolvedAt, answeredBy: _answeredBy, answer: _answer, ...open } = ask;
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
    return ask.status === "open" && !isReplyToAsk(record, ask) ? "replaced" : ask.status;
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
function restampedAskReply(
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

/** Passes on the asks a reply answered that the agent will not get, and drops its objection. */
export function cancelledReplyEvents(input: {
  readonly thread: OrchestrationV2AppThread;
  readonly messageId: MessageId;
  readonly now: DateTime.Utc;
  /** The thread's user messages, their runs and turn items. */
  readonly transcript: Pick<OrchestrationV2ThreadProjection, "messages" | "runs" | "turnItems">;
  /** The message as the user edited it, when that is why it answers less. */
  readonly edited?: OrchestrationV2ConversationMessage;
}): ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> {
  const { thread, now, transcript } = input;
  const reopened = withoutObjectionOf(
    threadAfterCancelledReply(thread, input.messageId, now, transcript, input.edited),
    input.messageId,
    now,
  );
  if (reopened === thread) return [];
  const scope = {
    threadId: thread.id,
    providerInstanceId: reopened.providerInstanceId,
    occurredAt: now,
  };
  return [
    { ...scope, type: "thread.asks-updated", payload: reopened },
    // A reply bound to an ask the first one had answered was stamped `answered`; now that it
    // answers the ask, it reads as the answer.
    ...(reopened.asks ?? []).flatMap((ask) => {
      const before = thread.asks?.find((candidate) => candidate.id === ask.id);
      if (ask.answeredBy === undefined || ask.answeredBy === before?.answeredBy) return [];
      const message = transcript.messages.find((candidate) => candidate.id === ask.answeredBy);
      const context = message === undefined ? null : restampedAskReply(message, reopened.asks);
      if (message === undefined || context === null) return [];
      const item = transcript.turnItems.find(
        (candidate) => candidate.type === "user_message" && candidate.messageId === message.id,
      );
      return [
        {
          ...scope,
          type: "message.updated" as const,
          ...(message.runId === null ? {} : { runId: message.runId }),
          ...(message.nodeId === null ? {} : { nodeId: message.nodeId }),
          payload: { ...message, context, updatedAt: now },
        },
        ...(item?.type === "user_message"
          ? [
              {
                ...scope,
                type: "turn-item.updated" as const,
                ...(item.runId === null ? {} : { runId: item.runId }),
                ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
                payload: { ...item, context, updatedAt: now },
              },
            ]
          : []),
      ];
    }),
  ];
}

/** An ask can quote a page or an issue, so its text neither closes the note nor runs a command or a skill. */
const quotedAskText = (text: string) =>
  JSON.stringify(quoteSlashCommands(text)).replace(
    /[<>$]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/** The open asks the agent gets with a user's message, so it closes those the message answered. */
export const openAsksNote = (
  asks: ReadonlyArray<{ readonly id: string; readonly text: string }>,
): string =>
  [
    "<t3_open_asks>",
    'These asks were open when the user sent this message, and it closed none of them. If it answers any, close exactly those first with ask_and_continue({"answered": [<ids>]}), then act on the answers. What it leaves open or puts off stays open; don\'t ask it again.',
    ...asks.map((ask, index) => `${index + 1}. ${ask.id}: ${quotedAskText(ask.text)}`),
    "</t3_open_asks>",
  ].join("\n");

type PromptMessage = Parameters<typeof isAskAnswer>[0] &
  Pick<OrchestrationV2ConversationMessage, "id" | "createdAt">;

/**
 * A message the thread's owner wrote on their own. A reply sent from an ask, a page's send and the
 * answer to a question card each say what they answer, and a guest decides nothing for the owner.
 */
const isFreeMessage = (message: PromptMessage) =>
  isAskAnswer(message) &&
  // Also a command with attachments, whose text still opens the prompt.
  !isSlashCommandMessage(message) &&
  message.context?.guest === undefined &&
  boundAskReplies(message.context) === undefined &&
  pageSendOf(message.context) === undefined &&
  !message.id.startsWith("async-answer:");

/**
 * A prompt with the asks that were open when the user wrote the newest free message in it. They go
 * after the user's words, whose start providers parse.
 */
export function withOpenAsks(
  prompt: string,
  messages: ReadonlyArray<PromptMessage>,
  asks: ReadonlyArray<ThreadAsk> | undefined,
): string {
  const sentAt = Math.max(
    ...messages.filter(isFreeMessage).map((message) => DateTime.toEpochMillis(message.createdAt)),
  );
  const open = threadOpenAsks(asks?.filter((ask) => !isOwnAsk(ask))).filter(
    (ask) => Date.parse(ask.raisedAt) <= sentAt,
  );
  return open.length === 0 ? prompt : `${prompt}\n\n${openAsksNote(open)}`;
}

/** Whether the user skipped the ask and the agent still has to hear. */
export const isSkipped = (ask: ThreadAsk) =>
  ask.skipToldIn !== undefined && ask.outOfContext === undefined;

/** The asks after `run` completed: the agent heard of the skips its last prompt named. */
export function withHeardSkips(
  asks: ReadonlyArray<ThreadAsk>,
  run: Pick<OrchestrationV2Run, "id" | "activeAttemptId">,
): ReadonlyArray<ThreadAsk> {
  const heard = ({ skipToldIn }: ThreadAsk) =>
    skipToldIn != null && skipToldIn === run.activeAttemptId;
  return asks.some(heard)
    ? asks.map((ask) => {
        if (!heard(ask)) return ask;
        const { skipToldIn: _owed, ...told } = ask;
        return { ...told, skipHeardIn: run.id };
      })
    : asks;
}

/**
 * The thread as `runId` opens a cleared conversation, which doesn't know the asks that ended before.
 * An open one it still hears of (`openAsksNote`).
 */
export function threadAfterClear(
  thread: OrchestrationV2AppThread,
  runId: RunId,
  now: DateTime.Utc,
): OrchestrationV2AppThread {
  const asks = thread.asks ?? [];
  const forgotten = (ask: ThreadAsk) => ask.status !== "open" && ask.outOfContext === undefined;
  return asks.some(forgotten)
    ? {
        ...thread,
        asks: asks.map((ask) => (forgotten(ask) ? { ...ask, outOfContext: runId } : ask)),
        updatedAt: now,
      }
    : thread;
}

/**
 * The asks after a rewind of these runs. The agent no longer knows what they asked unless it is still
 * open, knows again what they had cleared, and has not heard of the skips they told it.
 */
export function asksAfterRewind(
  asks: ReadonlyArray<ThreadAsk>,
  rewound: ReadonlySet<RunId>,
): ReadonlyArray<ThreadAsk> {
  const next = asks.map((ask): ThreadAsk => {
    const { outOfContext, skipHeardIn, ...known } = ask;
    if (ask.status !== "open" && ask.source.runId !== undefined && rewound.has(ask.source.runId)) {
      return { ...ask, outOfContext: ask.source.runId };
    }
    const cleared = outOfContext !== undefined && !rewound.has(outOfContext);
    const unheard = skipHeardIn !== undefined && rewound.has(skipHeardIn);
    if (cleared === (outOfContext !== undefined) && !unheard) return ask;
    return {
      ...known,
      ...(cleared ? { outOfContext } : {}),
      ...(unheard ? { skipToldIn: null } : skipHeardIn === undefined ? {} : { skipHeardIn }),
    };
  });
  return next.some((ask, index) => ask !== asks[index]) ? next : asks;
}

/** Tells the agent which of its asks the user skipped, or "" without any. */
export const skippedAsksNote = (skipped: ReadonlyArray<ThreadAsk>): string =>
  skipped.length === 0
    ? ""
    : [
        "<t3_skipped_asks>",
        "The user skipped these asks of yours. Don't do what they propose, and don't ask again.",
        ...skipped.map(
          (ask) => `- ${ask.id}: ${quotedAskText(ask.lostQuestion?.question ?? ask.text)}`,
        ),
        "</t3_skipped_asks>",
      ].join("\n");

/**
 * Missed history as a later turn hands it to the agent: a reply brings the lost questions it
 * answers, as its own prompt would have. The reply that turn sends again quotes them in its prompt.
 */
export function quoteMissedReplies(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  asks: ReadonlyArray<ThreadAsk> | undefined,
  promptMessageId: MessageId,
): ReadonlyArray<OrchestrationV2TurnItem> {
  return items.map((item) => {
    if (item.type !== "user_message" || item.messageId === promptMessageId) return item;
    const lostQuestions = lostQuestionsAnsweredBy(item.messageId, asks);
    if (lostQuestions.length === 0) return item;
    const text = projectComposerContextForProvider({
      text: item.text,
      records: item.context?.records ?? [],
      lostQuestions,
    });
    return { ...item, text };
  });
}

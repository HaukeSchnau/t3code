// Fork: notification replies and the Apple Watch. See patches/notification-replies.md and
// patches/apple-watch.md.
import { AskReplyContextRecord } from "@t3tools/contracts/composerContext";
import { CommandId, MessageId, ThreadAskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import {
  type ThreadGlance,
  type ThreadGlanceList,
  type ThreadGlanceRow,
  type ThreadReplyResult,
} from "@t3tools/contracts/agentAwareness";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import { askReplyMessage } from "@t3tools/shared/composerContextReferences";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  ALERT_REPLY_PREFIX,
  alertReplyTarget,
  apnsCollapseId,
  isAlertAbout,
} from "../agentAwareness/ApnsProvider.ts";
import {
  askReplacedFailure,
  type NeedsYouThread,
  needsYouThreads,
} from "../agentAwareness/needsYouRules.ts";
import { isOwnAsk } from "../orchestration-v2/ThreadAskDecider.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";

export class ThreadControlThreadNotFoundError extends Schema.TaggedError<ThreadControlThreadNotFoundError>()(
  "ThreadControlThreadNotFoundError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Thread ${this.threadId} was not found.`;
  }
}

export class ThreadControlReplyRejectedError extends Schema.TaggedError<ThreadControlReplyRejectedError>()(
  "ThreadControlReplyRejectedError",
  { threadId: ThreadId, commandId: CommandId },
) {
  override get message(): string {
    return `The server rejected reply ${this.commandId} earlier.`;
  }
}

type ReadError =
  | ThreadControlThreadNotFoundError
  | Orchestrator.OrchestratorV2Error
  | ProjectStore.ProjectStoreV2Error;
type DispatchError =
  | ReadError
  | ThreadManagement.ThreadManagementProviderInstanceDisabledError
  | CommandReceiptStore.CommandReceiptStoreV2Error
  | ThreadControlReplyRejectedError;

export class ThreadControl extends Context.Service<
  ThreadControl,
  {
    /**
     * Decides what a free-text reply means: the answer to the question or ask its notification was
     * about, or the thread's next message. Retries with the same `replyId` deliver at most once.
     */
    readonly reply: (input: {
      readonly threadId: ThreadId;
      readonly replyId: string;
      readonly text: string;
      /** The alert the reply came from (`alertReplyTarget`), and the decision it showed. */
      readonly askId?: string | undefined;
      readonly askText?: string | undefined;
    }) => Effect.Effect<ThreadReplyResult, DispatchError>;
    /** Stops the thread the way the app's Stop button does. */
    readonly stop: (threadId: ThreadId) => Effect.Effect<void, DispatchError>;
    readonly listGlances: () => Effect.Effect<ThreadGlanceList, ReadError>;
    readonly getGlance: (threadId: ThreadId) => Effect.Effect<ThreadGlance, ReadError>;
  }
>()("t3/threadControl/ThreadControl") {}

const RECENT_WINDOW_MS = 24 * 60 * 60 * 1_000;
const MAX_RECENT_ROWS = 20;
const EXCERPT_LIMIT = 280;

type Phase = ThreadGlanceRow["phase"];
const isFinished = (phase: Phase) => phase === "completed" || phase === "failed";

/** What the thread waits on the user for, by the app icon count's rule, else its own phase. */
const needPhase = <P extends Phase | null | undefined>(entry: NeedsYouThread | undefined, own: P) =>
  entry?.need == null
    ? own
    : entry.need === "approval"
      ? ("waiting_for_approval" as const)
      : ("waiting_for_input" as const);

// Attention first, then failures, then work in flight, then finished work.
function phaseRank(phase: Phase): number {
  switch (phase) {
    case "waiting_for_approval":
    case "waiting_for_input":
      return 0;
    case "failed":
      return 1;
    case "starting":
    case "running":
      return 2;
    default:
      return 3;
  }
}

/** What a bound reply quotes when neither the thread nor the notification has the decision. */
const UNKNOWN_ASK_TEXT = "An earlier ask";
const UNKNOWN_QUESTION_TEXT = "An earlier question";
/** What a reply to a Done, a failure or a guest's message quotes while T3's own asks wait. */
const EARLIER_ALERT_TEXT = "An earlier notification";
const isAskReply = Schema.is(AskReplyContextRecord);

/**
 * Retries of one reply share this id, which makes them idempotent. The phone's `replyId` is its
 * notification's, which all of a thread's alerts share, so what that one was about and asked is
 * part of it: a page can ask something else under the same ask id.
 */
const threadReplyId = (input: {
  readonly replyId: string;
  readonly askId?: string | undefined;
  readonly askText?: string | undefined;
}) =>
  // An alert from before they named themselves has its own `replyId`, and a retry of a reply an
  // older server took must find that reply.
  input.askId === undefined || !input.askId.startsWith(ALERT_REPLY_PREFIX)
    ? `thread-reply:${input.replyId}`
    : `thread-reply:${input.replyId}:${apnsCollapseId(`${input.askId}\n${input.askText ?? ""}`)}`;

/** The id a phone gives a notification: an `apnsCollapseId`. The watch's thread view sends a UUID. */
const isNotificationId = (replyId: string) => /^[\w-]{32}$/.test(replyId);

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const random = yield* SecureRandom.SecureRandom;

  const readShell = Effect.fn("ThreadControl.readShell")(function* (threadId: ThreadId) {
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null || shell.deletedAt !== null) {
      return yield* new ThreadControlThreadNotFoundError({ threadId });
    }
    return shell;
  });

  /**
   * What a notification or the watch can do about these pending runtime requests of a thread:
   * nothing pending, an approval (which needs the app), several questions or a multi-part one (which
   * need the full client), or exactly one single-part question it can answer.
   */
  const replyTargetOf = (
    pending: ReadonlyArray<OrchestrationV2RuntimeRequest>,
    turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  ) => {
    const [request] = pending;
    if (request === undefined) return { kind: "none" } as const;
    if (pending.some((candidate) => candidate.kind !== "user_input")) {
      return { kind: "approval" } as const;
    }
    const item = turnItems.find(
      (candidate) => candidate.type === "user_input_request" && candidate.requestId === request.id,
    );
    if (pending.length !== 1 || item?.type !== "user_input_request" || item.questions.length !== 1)
      return { kind: "needs_client" } as const;
    return { kind: "question", requestId: request.id, question: item.questions[0]! } as const;
  };

  /** The shell summarizes only the newest request, so every pending one is read. */
  const pendingReplyTarget = Effect.fn("ThreadControl.pendingReplyTarget")(function* (
    shell: OrchestrationV2ThreadShell,
  ) {
    const { runtimeRequests, turnItems } = yield* threads.getThreadRecords(
      shell.id,
      ["runtimeRequests", "turnItems"],
      { turnItemTypes: ["user_input_request"] },
    );
    return replyTargetOf(
      runtimeRequests.filter(
        (request) => request.status === "pending" && request.kind !== "auth_refresh",
      ),
      turnItems,
    );
  });

  /**
   * The question a notification was about, by its id: where it lives, which can be a side chat of
   * the notified thread, and what it asked. A secret or link card waits like a question, but text
   * cannot answer it.
   */
  const askedQuestion = Effect.fn("ThreadControl.askedQuestion")(function* (
    notified: ThreadId,
    requestId: string,
  ) {
    const child = (yield* threads.getShellSnapshot()).threads.find(
      (candidate) => candidate.pendingRuntimeRequest?.id === requestId,
    );
    const threadId = child?.id ?? notified;
    const { thread, runtimeRequests, turnItems } = yield* threads.getThreadRecords(
      threadId,
      ["runtimeRequests", "turnItems"],
      { turnItemTypes: ["user_input_request", "secret_request", "link_request"] },
    );
    const item = turnItems.find((candidate) =>
      candidate.type === "user_input_request"
        ? candidate.requestId === requestId
        : candidate.id === requestId,
    );
    return {
      id: requestId,
      threadId,
      target: replyTargetOf(
        runtimeRequests.filter(({ id, status }) => id === requestId && status === "pending"),
        turnItems,
      ),
      isCard: item !== undefined && item.type !== "user_input_request",
      text:
        item?.type === "user_input_request"
          ? item.questions.map(({ question }) => question).join("\n")
          : UNKNOWN_QUESTION_TEXT,
      // A run that failed takes its question with it, which then lives on as an ask.
      ask: thread.asks?.find(({ lostQuestion }) => lostQuestion?.requestId === requestId),
    };
  });

  /**
   * What a reply from a notification that names nothing is about. An older server gave each alert
   * the digest of its subject, so the one thing that waits is what it showed only if the digest is
   * that thing's. Anything else ended, or came up since.
   */
  const unnamedAlertTarget = Effect.fn("ThreadControl.unnamedAlertTarget")(function* (
    shell: OrchestrationV2ThreadShell,
    replyId: string,
  ) {
    const { thread, runtimeRequests, turnItems } = yield* threads.getThreadRecords(
      shell.id,
      ["runtimeRequests", "turnItems"],
      {
        runtimeRequestStatuses: ["pending"],
        turnItemTypes: ["secret_request", "link_request"],
        turnItemStatuses: ["waiting"],
      },
    );
    const waiting = [
      ...runtimeRequests.filter(({ kind }) => kind !== "auth_refresh").map(({ id }) => id),
      ...turnItems.map(({ id }) => id),
    ];
    // A card's reply may be a secret, so it is known also beside something else that waits.
    const shown = waiting.find((id) => isAlertAbout(replyId, id));
    const others =
      waiting.length -
      1 +
      (shell.pendingGuestMessageCount ?? 0) +
      (thread.asks ?? []).filter(({ status }) => status === "open").length;
    return shown !== undefined && (others === 0 || turnItems.some(({ id }) => id === shown))
      ? ({ kind: "request", id: shown } as const)
      : ({ kind: "news", id: replyId } as const);
  });

  // Shell rows never carry message bodies, so the excerpt comes from the latest run's messages.
  const latestAgentExcerpt = Effect.fn("ThreadControl.latestAgentExcerpt")(function* (
    shell: OrchestrationV2ThreadShell,
  ) {
    if (shell.latestRunId === null) return undefined;
    const { messages } = yield* threads.getThreadRecords(shell.id, ["messages"], {
      messageRoles: ["assistant"],
      messageRunIds: [shell.latestRunId],
    });
    const text = messages.findLast((message) => message.text.trim() !== "")?.text;
    return text === undefined ? undefined : glanceExcerpt(text);
  });

  // How the committed reply's ask stood when it arrived, as the orchestrator stamped it, so a
  // first response and a retry report the same thing.
  const repliedToOlderAsk = Effect.fn("ThreadControl.repliedToOlderAsk")(function* (
    threadId: ThreadId,
    messageId: MessageId,
  ) {
    const message = (yield* threads.getMessagesById(threadId, [messageId])).get(messageId);
    return (message?.context?.records ?? []).some(
      (record) => isAskReply(record) && record.status !== undefined && record.status !== "open",
    );
  });
  const sent = (outcome: "sent" | "already_delivered", olderAsk: boolean) =>
    olderAsk ? ({ outcome, olderAsk: true } as const) : ({ outcome } as const);

  const reply: ThreadControl["Service"]["reply"] = Effect.fn("ThreadControl.reply")(
    function* (input) {
      const commandId = CommandId.make(threadReplyId(input));
      const messageId = MessageId.make(threadReplyId(input));
      // A retry after a lost response finds the first attempt's receipt. This check comes first
      // because the answered question is gone by now, so planning again would decide differently.
      const receipt = yield* receipts.getByCommandId(commandId);
      if (Option.isSome(receipt)) {
        if (receipt.value.status === "accepted") {
          return sent("already_delivered", yield* repliedToOlderAsk(input.threadId, messageId));
        }
        return yield* new ThreadControlReplyRejectedError({ threadId: input.threadId, commandId });
      }

      const shell = yield* readShell(input.threadId);
      const about =
        input.askId !== undefined
          ? alertReplyTarget(input.askId)
          : isNotificationId(input.replyId)
            ? yield* unnamedAlertTarget(shell, input.replyId)
            : undefined;
      const question =
        about?.kind === "request" ? yield* askedQuestion(shell.id, about.id) : undefined;
      if (question?.isCard === true) {
        return { outcome: "rejected", reason: "question_needs_client" } as const;
      }
      // A reply answers what its notification was about, never what came up since. One from the
      // watch's thread view is about what the thread asks now.
      const target =
        about === undefined
          ? yield* pendingReplyTarget(shell)
          : (question?.target ?? ({ kind: "none" } as const));
      switch (target.kind) {
        case "approval":
          return { outcome: "rejected", reason: "approval_pending" } as const;
        case "needs_client":
          return { outcome: "rejected", reason: "question_needs_client" } as const;
        case "question": {
          const answer = matchUserInputAnswer(target.question, input.text);
          if (answer === null) {
            return { outcome: "rejected", reason: "no_matching_option" } as const;
          }
          yield* threads.dispatch({
            type: "runtime-request.respond",
            commandId,
            threadId: question?.threadId ?? shell.id,
            requestId: target.requestId,
            answers: { [target.question.id]: answer },
          });
          return { outcome: "answered" } as const;
        }
        case "none":
          break;
      }

      // The record quotes the decision the notification showed, so a reply to a page's ask whose
      // line changed since answers the earlier decision; older apps send no line. A question that
      // ended is quoted the same way: the thread keeps no such ask, which stamps the reply as late.
      const asks =
        about === undefined || about.kind === "request"
          ? []
          : ((yield* threads.getThreadRecords(shell.id, [])).thread.asks ?? []);
      const answered = ((): { readonly id: ThreadAskId; readonly text: string } | undefined => {
        switch (about?.kind) {
          case undefined:
            return undefined;
          case "ask":
            return {
              id: ThreadAskId.make(about.id),
              text:
                input.askText ?? asks.find(({ id }) => id === about.id)?.text ?? UNKNOWN_ASK_TEXT,
            };
          case "request":
            return (
              question?.ask ?? {
                id: ThreadAskId.make(`request:${about.id}`),
                text: question?.text ?? UNKNOWN_QUESTION_TEXT,
              }
            );
          case "news": {
            // A message that names nothing settles every ask T3 raised itself, and a link card. Its
            // failure's ask is the one it answers; anything else came up since, so the message
            // names its notification.
            const own = asks.filter((ask) => ask.status === "open" && isOwnAsk(ask));
            return own.length === 0 && shell.pendingRuntimeRequest?.card !== "link"
              ? undefined
              : (own.find((ask) => askReplacedFailure(ask) === about.id) ?? {
                  id: ThreadAskId.make(about.id),
                  text: EARLIER_ALERT_TEXT,
                });
          }
        }
      })();
      const message =
        answered === undefined ? { text: input.text } : askReplyMessage(answered, input.text);
      // Queues behind a running turn, or starts one when the thread is idle.
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId,
        threadId: shell.id,
        messageId,
        ...message,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "mobile",
      });
      return sent("sent", yield* repliedToOlderAsk(shell.id, messageId));
    },
  );

  const stop: ThreadControl["Service"]["stop"] = Effect.fn("ThreadControl.stop")(
    function* (threadId) {
      const shell = yield* readShell(threadId);
      const uuid = yield* random.uuidV4();
      yield* threads.dispatch({
        type: "thread.stop",
        commandId: CommandId.make(`thread-stop:${uuid}`),
        threadId: shell.id,
      });
    },
  );

  const listGlances: ThreadControl["Service"]["listGlances"] = Effect.fn(
    "ThreadControl.listGlances",
  )(function* () {
    const [snapshot, projectShells] = yield* Effect.all([
      threads.getShellSnapshot(),
      projects.listShells(),
    ]);
    return buildThreadGlanceList({
      environmentId: yield* environment.getEnvironmentId,
      projects: projectShells,
      threads: snapshot.threads,
      nowMs: (yield* DateTime.now).epochMilliseconds,
    });
  });

  const getGlance: ThreadControl["Service"]["getGlance"] = Effect.fn("ThreadControl.getGlance")(
    function* (threadId) {
      const shell = yield* readShell(threadId);
      const project = yield* projects.getShell(shell.projectId);
      const projectTitle = Option.match(project, { onNone: () => "", onSome: (p) => p.title });
      const environmentId = yield* environment.getEnvironmentId;
      const ownPhase =
        projectThreadAwarenessV2({ environmentId, project: { title: projectTitle }, thread: shell })
          ?.phase ?? null;
      // As in the list, so a child's request shows as a wait instead of offering to message this
      // thread.
      const snapshot = yield* threads.getShellSnapshot();
      const phase = needPhase(
        needsYouThreads(snapshot.threads, (yield* DateTime.now).epochMilliseconds).find(
          (entry) => entry.shell.id === shell.id,
        ),
        ownPhase,
      );
      const excerpt = yield* latestAgentExcerpt(shell);
      const target = yield* pendingReplyTarget(shell);
      const pending = target.kind === "question" ? target : null;
      return {
        environmentId,
        threadId: shell.id,
        projectTitle,
        threadTitle: shell.title,
        modelTitle: shell.modelSelection.model,
        phase,
        updatedAt: DateTime.formatIso(shell.updatedAt),
        ...(excerpt === undefined ? {} : { excerpt }),
        ...(pending === null
          ? {}
          : {
              question: {
                text: pending.question.question,
                options: pending.question.options.map((option) => option.label),
                allowsFreeText: pending.question.allowCustomAnswer !== false,
              },
            }),
        // Work is in flight, including work blocked on the user. Stop also ends background work.
        canStop: ownPhase !== null && !isFinished(ownPhase),
      };
    },
  );

  return ThreadControl.of({ reply, stop, listGlances, getGlance });
});

export const layer = Layer.effect(ThreadControl, make);

/**
 * The watch's thread list for one environment: every thread whose agent needs the user or is
 * working, plus finished threads from the last day that haven't been settled.
 */
export function buildThreadGlanceList(input: {
  readonly environmentId: ThreadGlanceRow["environmentId"];
  readonly projects: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly nowMs: number;
}): ThreadGlanceList {
  const projectsById = new Map(input.projects.map((project) => [project.id, project]));
  // The app icon count's rule: child requests wait on their parent, guests' messages count, and
  // a snoozed thread's wait shows again when the snooze ends. One in Older is left out.
  const needs = new Map(
    needsYouThreads(input.threads, input.nowMs).map((entry) => [entry.shell.id, entry]),
  );
  const rows = input.threads.flatMap((thread): ReadonlyArray<ThreadGlanceRow> => {
    const project = projectsById.get(thread.projectId);
    if (!project || thread.archivedAt !== null) return [];
    const state = projectThreadAwarenessV2({ environmentId: input.environmentId, project, thread });
    const entry = needs.get(thread.id);
    if (entry?.need != null && (entry.snoozed || entry.older)) return [];
    const phase = needPhase(entry, state?.phase);
    if (phase === undefined) return [];
    if (
      isFinished(phase) &&
      input.nowMs - DateTime.toEpochMillis(thread.updatedAt) > RECENT_WINDOW_MS
    ) {
      return [];
    }
    return [
      {
        environmentId: input.environmentId,
        threadId: thread.id,
        projectTitle: project.title,
        threadTitle: thread.title,
        phase,
        updatedAt: state?.updatedAt ?? DateTime.formatIso(thread.updatedAt),
      },
    ];
  });
  const sorted = rows.toSorted(
    (left, right) =>
      phaseRank(left.phase) - phaseRank(right.phase) ||
      right.updatedAt.localeCompare(left.updatedAt),
  );
  const active = sorted.filter((row) => row.phase !== "completed");
  const finished = sorted.filter((row) => row.phase === "completed").slice(0, MAX_RECENT_ROWS);
  return { threads: [...active, ...finished] };
}

/**
 * Agent messages are Markdown. A watch shows plain text, so this drops code blocks and
 * formatting, collapses whitespace, and keeps the opening, which is usually the summary.
 */
function glanceExcerpt(markdown: string, limit = EXCERPT_LIMIT): string | undefined {
  const plain = markdown
    .replace(/```[\s\S]*?(```|$)/gu, " ")
    .replace(/`([^`]*)`/gu, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|[-*+]|\d+\.|>)\s+/gmu, "")
    .replace(/(\*\*|__|\*|_|~~)(\S(?:.*?\S)?)\1/gu, "$2")
    .replace(/\s+/gu, " ")
    .trim();
  if (plain === "") return undefined;
  if (plain.length <= limit) return plain;
  const cut = plain.slice(0, limit);
  const wordEnd = cut.lastIndexOf(" ");
  return `${(wordEnd > limit * 0.6 ? cut.slice(0, wordEnd) : cut).trimEnd()}…`;
}

const NUMBER_WORDS = [
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
];

const normalize = (value: string) =>
  value
    .trim()
    .toLowerCase()
    .replace(/[.!?,;:]+$/u, "")
    .trim();

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Maps a spoken or typed reply onto a question's options, the way the composer would submit
 * it: an option's value (or label), or the text itself when the question takes free answers.
 * Returns null when the question only accepts its options and the reply matched none.
 */
export function matchUserInputAnswer(
  question: Pick<OrchestrationV2UserInputQuestion, "options" | "multiSelect" | "allowCustomAnswer">,
  text: string,
): string | ReadonlyArray<string> | null {
  const reply = normalize(text);
  const pick = (index: number) => {
    const option = question.options[index]!;
    const value = option.value ?? option.label;
    return question.multiSelect ? [value] : value;
  };

  const exact = question.options.findIndex(
    (option) =>
      normalize(option.label) === reply ||
      (option.value !== undefined && normalize(option.value) === reply),
  );
  if (exact >= 0) return pick(exact);

  // "2", "two", "option 2": dictation produces both digits and words.
  const position = reply.match(/^(?:option\s+|number\s+)?(\w+)$/u)?.[1];
  if (position !== undefined) {
    const index = /^\d+$/u.test(position) ? Number(position) - 1 : NUMBER_WORDS.indexOf(position);
    if (index >= 0 && index < question.options.length) return pick(index);
  }

  // "Vitest please": exactly one option named inside a longer reply.
  const mentioned = question.options.flatMap((option, index) =>
    new RegExp(`(^|\\W)${escapeRegExp(normalize(option.label))}(\\W|$)`, "u").test(reply)
      ? [index]
      : [],
  );
  if (mentioned.length === 1) return pick(mentioned[0]!);

  return question.allowCustomAnswer === false ? null : text.trim();
}

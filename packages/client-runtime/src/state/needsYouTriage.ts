import {
  AskReplyContextRecord,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import { type HtmlRenderPage } from "@t3tools/contracts/htmlRenderPages";
import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { type MessageId } from "@t3tools/contracts/baseSchemas";
import { type ThreadOpenAsk } from "@t3tools/contracts/threadAsks";
import * as Schema from "effect/Schema";
import {
  HTML_RENDER_MIN_HEIGHT,
  htmlRenderVersion,
  type HtmlRenderReference,
  type HtmlRenderVersionEntry,
} from "@t3tools/shared/htmlRender";
import { isBoundMessage } from "@t3tools/shared/composerContextReferences";
import { htmlRenderFromToolItem, htmlRenderUpdateFromToolItem } from "@t3tools/shared/toolOutput";
import { HtmlRenderHostRefusal } from "../htmlRender/host.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { buildPendingUserInputAnswers, type PendingUserInputQuestion } from "./pendingUserInput.ts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "./runtime.ts";
import {
  askOptions,
  lostQuestionDetail,
  oldestOpenAsk,
  sortThreadsByNeed,
  needsYouIsOlder,
  splitOlderNeeds,
  threadNeedsYou,
} from "./threadInbox.ts";
import type { PendingThreadRequests } from "./threadRequests.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

/** How long the triage Snooze hides a thread. */
export const TRIAGE_SNOOZE_MS = 60 * 60_000;

type DeckThreadInput = Parameters<typeof needsYouIsOlder>[0] &
  Pick<EnvironmentThreadShell, "id" | "environmentId" | "updatedAt" | "archivedAt">;

/**
 * The triage deck: the threads the client's Needs you section lists, in its order, those of its
 * "Older" group last. `isListed` is
 * the list's own filter (its project or environment filter, subagents under their parent), and
 * `honorsSnooze` tells whether the list applies a thread's snooze, as the list decides it.
 */
export function needsYouDeckThreads<T extends DeckThreadInput>(
  threads: readonly T[],
  options: {
    readonly now: string;
    readonly isListed: (thread: T) => boolean;
    readonly honorsSnooze: (thread: T) => boolean;
  },
): T[] {
  const { recent, older } = splitOlderNeeds(
    sortThreadsByNeed(
      threads.filter(
        (thread) =>
          thread.archivedAt == null &&
          options.isListed(thread) &&
          !(options.honorsSnooze(thread) && effectiveSnoozed(thread, { now: options.now })) &&
          threadNeedsYou(thread) !== null,
      ),
    ),
    options,
  );
  return [...recent, ...older];
}

export function needsYouDeckKey(thread: { readonly environmentId: string; readonly id: string }) {
  return `${thread.environmentId}:${thread.id}`;
}

/**
 * Where the user is in the deck. `order` is the deck as last reconciled, so a card that leaves
 * can hand over to the card that came after it.
 */
export interface NeedsYouDeck {
  readonly current: string | null;
  readonly order: readonly string[];
}

export const EMPTY_NEEDS_YOU_DECK: NeedsYouDeck = { current: null, order: [] };

/** A deck that opens on this thread's card, or on the first card when the thread isn't in it. */
export function needsYouDeckAt(thread: {
  readonly environmentId: string;
  readonly id: string;
}): NeedsYouDeck {
  return { current: needsYouDeckKey(thread), order: [] };
}

function sameKeys(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

/**
 * The deck against its threads now: it stays on the current card while that card is there.
 * When it leaves (answered elsewhere, dismissed, snoozed), the card that came after it and is
 * still there comes next; when none is, the first card not before it, else the last card.
 * Returns the same object when nothing changed.
 */
export function reconcileNeedsYouDeck(deck: NeedsYouDeck, keys: readonly string[]): NeedsYouDeck {
  let current = deck.current;
  if (current === null || !keys.includes(current)) {
    const at = current === null ? -1 : deck.order.indexOf(current);
    const after = at === -1 ? [] : deck.order.slice(at + 1);
    const before = new Set(at === -1 ? [] : deck.order.slice(0, at));
    current =
      after.find((key) => keys.includes(key)) ??
      keys.find((key) => !before.has(key)) ??
      keys.at(-1) ??
      null;
  }
  if (current === deck.current && sameKeys(keys, deck.order)) return deck;
  return { current, order: keys };
}

/** The current card's index in `deck.order`, or -1 for an empty deck. Reconcile first. */
export function needsYouDeckIndex(deck: NeedsYouDeck): number {
  return deck.current === null ? -1 : deck.order.indexOf(deck.current);
}

/** Moves to the next or previous card, stopping at either end. Reconcile first. */
export function stepNeedsYouDeck(deck: NeedsYouDeck, delta: 1 | -1): NeedsYouDeck {
  const index = needsYouDeckIndex(deck);
  if (index === -1) return deck;
  const next = deck.order[Math.min(Math.max(index + delta, 0), deck.order.length - 1)] ?? null;
  return next === deck.current ? deck : { ...deck, current: next };
}

type NeedsYouDrafts = Readonly<Record<string, string>>;

function withDraft(drafts: NeedsYouDrafts, key: string, text: string): NeedsYouDrafts {
  if ((drafts[key] ?? "") === text) return drafts;
  const { [key]: _previous, ...rest } = drafts;
  return text.length === 0 ? rest : { ...rest, [key]: text };
}

/** The ask a reply from a card answers. Every reply from a card names one. */
export type NeedsYouDraftAsk = Pick<ThreadOpenAsk, "id" | "text">;

/** What a draft was started for: the agent's question on the card, or a reply to its ask. */
export type NeedsYouDraftTarget =
  | { readonly kind: "question"; readonly requestId: string }
  | { readonly kind: "message"; readonly ask: NeedsYouDraftAsk };

interface ReplyCard {
  readonly replyMode: "message" | "answer" | null;
  readonly ask: NeedsYouDraftAsk | null;
  readonly question: { readonly requestId: string } | null;
}

/**
 * What a draft started on the card now is for, or null when the card takes no typed reply. A
 * message needs the card's ask, so a reply from a card is never unbound.
 */
export function needsYouDraftTarget(card: ReplyCard): NeedsYouDraftTarget | null {
  if (card.replyMode === "answer" && card.question !== null) {
    return { kind: "question", requestId: card.question.requestId };
  }
  return card.replyMode === "message" && card.ask !== null
    ? { kind: "message", ask: card.ask }
    : null;
}

/**
 * Where the card's typed reply goes: the question it was started for, or a message bound to the
 * ask it was started for. A draft keeps its target while the card changes, so a reply typed for an
 * ask never answers a question, and an answer typed for a question never goes to another question
 * or out as a message; once that question has ended the draft is `ended` and does not send.
 */
export type NeedsYouReplyTarget =
  | { readonly kind: "answer" }
  | { readonly kind: "message"; readonly ask: NeedsYouDraftAsk }
  | { readonly kind: "ended" };

export function needsYouReplyTarget(
  card: ReplyCard,
  /** The draft's target, undefined while there is no draft. */
  draftTarget: NeedsYouDraftTarget | undefined,
): NeedsYouReplyTarget | null {
  if (card.replyMode === null) return null;
  const target = draftTarget ?? needsYouDraftTarget(card);
  if (target === null) return null;
  if (target.kind === "message") return target;
  return card.replyMode === "answer" && card.question?.requestId === target.requestId
    ? { kind: "answer" }
    : { kind: "ended" };
}

/**
 * Whether a transcript spoken for `spokenFor` may still join the card's draft: its question is
 * open, and no draft was started for another ask while it was recorded.
 */
export function needsYouDraftTakes(
  spokenFor: NeedsYouDraftTarget | null,
  draftTarget: NeedsYouDraftTarget | undefined,
  pending: PendingThreadRequests | null,
): boolean {
  if (spokenFor === null) return true;
  if (spokenFor.kind === "question") {
    // Requests that are not loaded count as open.
    if (pending?.userInputs.some((request) => request.requestId === spokenFor.requestId) === false)
      return false;
    return (
      draftTarget === undefined ||
      (draftTarget.kind === "question" && draftTarget.requestId === spokenFor.requestId)
    );
  }
  return (
    draftTarget === undefined ||
    (draftTarget.kind === "message" &&
      draftTarget.ask.id === spokenFor.ask.id &&
      draftTarget.ask.text === spokenFor.ask.text)
  );
}

/**
 * The draft's ask when it is an earlier decision than the card shows now: an ask that a newer one
 * replaced, or a page's ask whose line changed since the draft started. Null otherwise.
 */
export function needsYouEarlierAsk(
  draftAsk: NeedsYouDraftAsk | null,
  cardAsk: NeedsYouDraftAsk | null,
): NeedsYouDraftAsk | null {
  return draftAsk !== null && (draftAsk.id !== cardAsk?.id || draftAsk.text !== cardAsk.text)
    ? draftAsk
    : null;
}

export interface NeedsYouSession {
  readonly drafts: NeedsYouDrafts;
  /**
   * What each draft is for, taken when the draft was started and kept through the send
   * (`needsYouReplyTarget`).
   */
  readonly draftTargets: Readonly<Record<string, NeedsYouDraftTarget>>;
}

/** The client's command outbox, which keeps a message until it is delivered or dropped. */
export interface NeedsYouOutbox {
  /** Settles once it has read the messages it saved before the app started. */
  readonly loaded: () => Promise<unknown>;
  /** Whether it holds a message for the thread (by deck key), also one restored at app start. */
  readonly holdsThread: (key: string) => boolean;
  readonly subscribe: (listener: () => void) => () => void;
}

/** What a page's send from a card is refused with while the thread's last send is on its way. */
export const NEEDS_YOU_SEND_BUSY =
  "A reply to this thread is still on its way. Try again once it has gone out.";

/**
 * The replies started in triage, per thread, for the app session, and the sends still on their
 * way. Drafts outlive closing triage and a card leaving the deck, and a send that finishes after
 * triage closed still clears its own draft. A thread's send is on its way while it is handed over
 * and then while the outbox holds a message for the thread, offline or after a restart too.
 */
export function makeNeedsYouDraftStore(outbox: NeedsYouOutbox) {
  let session: NeedsYouSession = { drafts: {}, draftTargets: {} };
  const handingOver = new Set<string>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const set = (key: string, text: string, start?: NeedsYouDraftTarget) => {
    const drafts = withDraft(session.drafts, key, text);
    if (drafts === session.drafts) return;
    const { [key]: previous, ...others } = session.draftTargets;
    const started = (session.drafts[key] ?? "") === "";
    const target = text === "" ? undefined : started ? start : previous;
    session = {
      drafts,
      draftTargets: target === undefined ? others : { ...others, [key]: target },
    };
    notify();
  };
  // Until the outbox has read what it saved, any thread may hold a reply. The read starts with the
  // first reader, since the clients start their outbox with the app, not with this store.
  let outboxLoaded = false;
  let loading: Promise<void> | null = null;
  const loadOutbox = () => {
    const done = () => {
      outboxLoaded = true;
      notify();
    };
    loading ??= outbox.loaded().then(done, done);
    return loading;
  };
  const sending = (key: string) => !outboxLoaded || handingOver.has(key) || outbox.holdsThread(key);
  /**
   * Sends for the thread unless a send of it is still on its way, and then resolves false. A send
   * with `text` that went out clears the draft only while it still holds that text.
   */
  const send = async (key: string, deliver: () => Promise<boolean>, text?: string) => {
    if (handingOver.has(key)) return false;
    handingOver.add(key);
    notify();
    let sent = false;
    try {
      if (!outboxLoaded) await loadOutbox();
      if (outbox.holdsThread(key)) return false;
      sent = await deliver();
    } finally {
      if (sent && text !== undefined && session.drafts[key] === text) set(key, "");
      handingOver.delete(key);
      notify();
    }
    return true;
  };
  return {
    getSnapshot: () => session,
    /** Also hears the outbox and starts its read, so `sending` can be read under it. */
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      const stop = outbox.subscribe(listener);
      void loadOutbox();
      return () => {
        listeners.delete(listener);
        stop();
      };
    },
    set,
    /** Whether a reply or answer of the thread is still on its way. */
    sending,
    send,
    /**
     * A page's `t3.send` from the card, one at a time with the card's own sends. The refusal
     * reaches the page, which may try again.
     */
    sendFromPage: async (key: string, deliver: () => Promise<boolean>) => {
      if (!(await send(key, deliver))) throw new HtmlRenderHostRefusal(NEEDS_YOU_SEND_BUSY);
    },
  };
}

type CardRow = { readonly item: OrchestrationV2TurnItem };

/** A reply to an ask the server accepted, until its stamp is read. */
export interface PendingAskReply {
  readonly environmentId: string;
  readonly threadId: string;
  readonly messageId: MessageId;
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
}

/**
 * Accepted replies to an ask, and page sends the server binds, apart from any card, until their
 * stamp is read (`claim`), so the user hears of an older ask once the card is gone. The outbox
 * reports each message it delivered (`accepted`) before it drops it, so a page never sees an answer
 * between the two. All are kept; the snapshot is the oldest `watches`.
 */
export function makePendingAskReplies(watches = 8) {
  let pending: ReadonlyArray<PendingAskReply> = [];
  let watched: ReadonlyArray<PendingAskReply> = [];
  // Messages already taken, so a delivery the outbox repeats is not watched twice.
  let known: ReadonlyArray<string> = [];
  const listeners = new Set<() => void>();
  const changed = (next: ReadonlyArray<PendingAskReply>) => {
    pending = next;
    watched = next.slice(0, watches);
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => watched,
    /** Every accepted reply that its thread has yet to show. */
    all: () => pending,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    accepted: ({ environmentId, threadId, messageId, text, context }: PendingAskReply) => {
      if (!isBoundMessage({ context })) return;
      if (known.includes(messageId)) return;
      known = [...known, messageId].slice(-256);
      changed([...pending, { environmentId, threadId, messageId, text, context }]);
    },
    /** Takes the reply once its stamp is read; false when it was taken already. */
    claim: (messageId: string) => {
      if (!pending.some((entry) => entry.messageId === messageId)) return false;
      changed(pending.filter((entry) => entry.messageId !== messageId));
      return true;
    },
  };
}

/**
 * How the server stamped the asks a reply answers, read from the accepted message by id, which
 * the thread holds also while its run waits in the queue or after it was cancelled: `ended` with
 * the first ask that had ended on arrival, `open` when none had, `gone` once the thread was
 * deleted, undefined until the message is there.
 */
export function askReplyOutcome(
  thread: {
    readonly deleted: boolean;
    readonly messages: ReadonlyArray<Pick<OrchestrationV2ConversationMessage, "id" | "context">>;
  },
  messageId: string,
): { readonly ended: string } | "open" | "gone" | undefined {
  if (thread.deleted) return "gone";
  const message = thread.messages.find((candidate) => candidate.id === messageId);
  if (message === undefined) return undefined;
  const ended = message.context?.records
    .filter(isAskReplyRecord)
    .find(({ status }) => status !== undefined && status !== "open");
  return ended === undefined ? "open" : { ended: ended.question ?? ended.text };
}

const isAskReplyRecord = Schema.is(AskReplyContextRecord);

/** The agent's newest message in the thread's rows, or null before it said anything. */
function latestAssistantMessage(rows: ReadonlyArray<CardRow>) {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const item = rows[index]!.item;
    if (item.type === "assistant_message" && item.text.trim().length > 0) {
      return { itemId: item.id, text: item.text, streaming: item.streaming };
    }
  }
  return null;
}

/** A page's versions in the thread's rows, oldest first, or null when the rows do not hold it. */
function htmlRenderVersionsIn(
  rows: ReadonlyArray<CardRow>,
  renderId: string,
): HtmlRenderVersionEntry[] | null {
  let versions: HtmlRenderVersionEntry[] | null = null;
  for (const { item } of rows) {
    if (item.type !== "dynamic_tool" || item.status !== "completed") continue;
    if (versions === null) {
      const render = htmlRenderFromToolItem(item);
      if (render?.attachmentId === renderId) versions = [{ itemId: item.id, htmlRender: render }];
      continue;
    }
    const update = htmlRenderUpdateFromToolItem(item);
    if (update?.renderId !== renderId) continue;
    versions.push({
      itemId: item.id,
      htmlRender: htmlRenderVersion(versions.at(-1)!.htmlRender, update),
    });
  }
  return versions;
}

type IndexedPage = Pick<HtmlRenderPage, "renderId" | "title">;

/**
 * What a page card mounts beside its ask: only the version the server paired with the ask's
 * current line (`source.attachmentId`), under the page's render id so its saved state and answers
 * stay with the page; from the loaded timeline, else titled from the page index. Null without a
 * paired version or while neither holds the page.
 */
export interface NeedsYouPageFrame {
  readonly render: HtmlRenderReference;
  readonly versions: ReadonlyArray<HtmlRenderVersionEntry>;
}

export function needsYouPageFrame(
  page: {
    readonly renderId: string;
    readonly attachmentId: string | undefined;
    readonly versions: HtmlRenderVersionEntry[] | null;
  },
  indexed: ReadonlyArray<IndexedPage> | null,
): NeedsYouPageFrame | null {
  if (page.attachmentId === undefined) return null;
  const first = page.versions?.[0];
  const paired = page.versions?.find(
    (version) => version.htmlRender.attachmentId === page.attachmentId,
  );
  if (first !== undefined && paired !== undefined) {
    return { render: first.htmlRender, versions: [paired] };
  }
  const row = indexed?.find((candidate) => candidate.renderId === page.renderId);
  if (row === undefined) return null;
  const reference = (attachmentId: string) => ({
    attachmentId,
    title: row.title,
    height: HTML_RENDER_MIN_HEIGHT,
  });
  return {
    render: reference(row.renderId),
    versions: [{ itemId: page.attachmentId, htmlRender: reference(page.attachmentId) }],
  };
}

/** Whether a page card reads the page index: its paired version is not in the loaded timeline. */
export function needsYouPageFromIndex(page: {
  readonly attachmentId: string | undefined;
  readonly versions: HtmlRenderVersionEntry[] | null;
}): boolean {
  return (
    page.attachmentId !== undefined &&
    page.versions?.some((version) => version.htmlRender.attachmentId === page.attachmentId) !== true
  );
}

/**
 * The answers a card sends for its question, built as the thread's own question card builds
 * them: a picked option resolves to the option's value, typed text as the question takes it.
 * Null when there is nothing to send.
 */
export function needsYouAnswers(
  question: PendingUserInputQuestion,
  reply: { readonly option: string } | { readonly text: string },
) {
  return buildPendingUserInputAnswers([question], {
    [question.id]:
      "option" in reply ? { selectedOptionValues: [reply.option] } : { customAnswer: reply.text },
  });
}

/**
 * Whether a card's answer went out. An interrupted one may not have reached the environment, so
 * it keeps its draft like any failure, but only a failure that is not an interrupt is reported.
 */
export function needsYouAnswerSent(
  result: AtomCommandResult<unknown, unknown>,
  report: (error: unknown) => void,
): boolean {
  if (result._tag === "Success") return true;
  if (!isAtomCommandInterrupted(result)) report(squashAtomCommandFailure(result));
  return false;
}

/**
 * What a card offers for its thread. A thread's own reply ends its asks; a single question is
 * answered with one of its options or, when it allows one, typed text. Approvals, requests,
 * questions with several parts and prompts that hand the user text to edit open the thread instead.
 */
export function needsYouCard(input: {
  readonly thread: Parameters<typeof threadNeedsYou>[0];
  readonly rows: ReadonlyArray<CardRow>;
  /** The thread's pending requests, or null while its detail loads. */
  readonly requests: PendingThreadRequests | null;
  /** The thread's asks from its detail: a lost question in full, and what each option means. */
  readonly asks?: Parameters<typeof lostQuestionDetail>[1] & Parameters<typeof askOptions>[1];
}) {
  const need = threadNeedsYou(input.thread);
  const ask = oldestOpenAsk(input.thread);
  const pending = need?.kind === "question" ? input.requests?.userInputs[0] : undefined;
  const approval = need?.kind === "approval" ? input.requests?.approvals[0] : undefined;
  const only = pending?.questions.length === 1 ? pending.questions[0] : undefined;
  const question =
    pending !== undefined &&
    only !== undefined &&
    only.multiSelect !== true &&
    only.initialAnswer === undefined &&
    pending.responseCapability !== "not_resumable"
      ? { requestId: pending.requestId, ...only }
      : null;
  const replyMode: "message" | "answer" | null =
    need?.kind === "turn_end" || need?.kind === "page"
      ? "message"
      : question !== null && question.allowCustomAnswer !== false
        ? "answer"
        : null;
  return {
    need,
    /** The ask the card answers: a reply from it carries the ask's id. */
    ask: need?.ask ?? null,
    /** A lost question's questions and choices beyond the ask's line. */
    lostQuestion: lostQuestionDetail(need?.ask, input.asks),
    askOptions: askOptions(need?.ask, input.asks),
    latest: latestAssistantMessage(input.rows),
    page:
      need?.kind === "page" && ask?.source.type === "page"
        ? {
            renderId: ask.source.renderId,
            attachmentId: ask.source.attachmentId,
            versions: htmlRenderVersionsIn(input.rows, ask.source.renderId),
          }
        : null,
    question,
    /** What a card that opens the thread waits on: each question, or what the approval is for. */
    waitingOn:
      question !== null
        ? []
        : (pending?.questions.map((entry) => entry.question) ??
          [approval?.detail ?? approval?.reason].filter((text) => text !== undefined)),
    replyMode,
    answersHere: replyMode !== null || question !== null,
  };
}

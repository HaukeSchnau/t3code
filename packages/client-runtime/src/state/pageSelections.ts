import {
  AskReplyContextRecord,
  HtmlRenderContextRecord,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import { type MessageId } from "@t3tools/contracts/baseSchemas";
import {
  type ThreadAsk,
  type ThreadAskAnswer,
  type ThreadAskChoice,
  threadAskLine,
} from "@t3tools/contracts/threadAsks";
import { type ThreadObjection } from "@t3tools/contracts/threadFrontPage";
import { askRepliesMessage } from "@t3tools/shared/composerContextReferences";
import { DECIDE_CHOICE_ID, readHtmlRenderPick } from "@t3tools/shared/htmlRenderParts";
import * as Schema from "effect/Schema";
import { msg, type M } from "gt-i18n";
import {
  htmlRenderMessage,
  type HtmlRenderPick,
  type HtmlRenderVersion,
} from "../htmlRender/host.ts";

/** What the user picked or wrote for an ask on a page. */
export interface AskDraft extends ThreadAskAnswer {
  /** Only an ask without choices takes a written answer here. Empty once the user took it back. */
  readonly text?: string | undefined;
  /** The message that carried it, since the ask itself doesn't keep a written answer. */
  readonly sentAs?: MessageId;
}

/** What the user selected on a thread's pages. T3's bar sends it (patches/front-page.md). */
export interface PageSelections {
  /** By ask and question, so a choice never carries over to a question that replaced it. */
  readonly answers: ReadonlyMap<string, AskDraft>;
  /** The decisions objected to, each with the page version that showed it. */
  readonly objections: ReadonlyMap<string, HtmlRenderVersion>;
}

/** What a thread says about its asks and decisions, and what this device still has to deliver. */
export interface PageThread {
  readonly asks: ReadonlyArray<ThreadAsk> | undefined;
  readonly objections: ReadonlyArray<ThreadObjection> | undefined;
  readonly outgoing: ReadonlyArray<OrchestrationMessageContext | undefined>;
  readonly selections: PageSelections;
}

type SelectedAsk = Pick<ThreadAsk, "id" | "text" | "choices" | "options" | "multiSelect">;

const NO_SELECTIONS: PageSelections = { answers: new Map(), objections: new Map() };
const isAskReply = Schema.is(AskReplyContextRecord);
const isPageRecord = Schema.is(HtmlRenderContextRecord);
const answerKey = (ask: Pick<ThreadAsk, "id" | "text">) => `${ask.id}\n${ask.text}`;

/** An ask's choices. Asks from before `choices` have labels alone. */
export const askChoices = (ask: Pick<ThreadAsk, "choices" | "options">) =>
  ask.choices ?? (ask.options ?? []).map((label): ThreadAskChoice => ({ id: label, label }));

/** The draft without choices the ask no longer offers. */
export function askDraft({ answers }: PageSelections, ask: SelectedAsk): AskDraft {
  const draft = answers.get(answerKey(ask)) ?? {};
  if (draft.choiceIds === undefined) return draft;
  const offered = new Set(askChoices(ask).map((choice) => choice.id));
  return { ...draft, choiceIds: draft.choiceIds.filter((id) => offered.has(id)) };
}

/** An answer in the user's words, or null when it says nothing. */
export function askAnswerText(ask: SelectedAsk, answer: AskDraft, decide: string): string | null {
  if (answer.decide === true) return decide;
  const labels = askChoices(ask).flatMap(({ id, label }) =>
    answer.choiceIds?.includes(id) === true ? [label] : [],
  );
  return labels.join(", ") || writtenAnswer(answer.text ?? "") || null;
}

/** A written answer as T3's bar shows it and as it goes out: without gaps that would hide its end. */
const writtenAnswer = (text: string) =>
  text
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

/** The answer that leaves an ask to its agent, as the user's words. */
export const decideText = (resolve: M) =>
  resolve(msg({ context: "the user's answer: the agent decides" })`You decide`);

/** The answer to an ask that still waits in the outbox. */
export const outgoingAnswer = (
  outgoing: PageThread["outgoing"],
  ask: Pick<ThreadAsk, "id" | "text">,
): ThreadAskAnswer | undefined =>
  outgoing
    .flatMap((context) => context?.records.filter(isAskReply) ?? [])
    .find((record) => record.askId === ask.id && record.text === threadAskLine(ask.text));

export const objectionIsOutgoing = (outgoing: PageThread["outgoing"], decision: string) =>
  outgoing.some((context) =>
    context?.records.some((record) => isPageRecord(record) && record.objectsTo === decision),
  );

function withAnswer(
  selections: PageSelections,
  ask: Pick<ThreadAsk, "id" | "text">,
  draft: AskDraft,
): PageSelections {
  return { ...selections, answers: new Map(selections.answers).set(answerKey(ask), draft) };
}

function toggled(ask: SelectedAsk, picked: ReadonlyArray<string>, choiceId: string) {
  if (picked.includes(choiceId)) return picked.filter((id) => id !== choiceId);
  return ask.multiSelect === true ? [...picked, choiceId] : [choiceId];
}

/**
 * The selections after a tap or a keystroke in a page, which selects or takes back. A pick of
 * nothing on offer changes nothing.
 */
export function selectedOnPage(
  selections: PageSelections,
  asks: ReadonlyArray<ThreadAsk>,
  page: HtmlRenderVersion,
  pick: HtmlRenderPick,
): PageSelections {
  if ("decision" in pick) {
    const objections = new Map(selections.objections);
    if (!objections.delete(pick.decision)) objections.set(pick.decision, page);
    return { ...selections, objections };
  }
  const open = asks.filter((ask) => ask.status === "open");
  const drawn =
    "pick" in pick
      ? readHtmlRenderPick(
          pick.pick,
          open.map((ask) => ask.id),
        )
      : undefined;
  const askId = "pick" in pick ? drawn?.askId : pick.askId;
  const ask = open.find(({ id }) => id === askId);
  if (ask === undefined) return selections;
  if ("text" in pick) {
    // Such an ask has no text field, so the user wrote nothing.
    if (askChoices(ask).length > 0) return selections;
    return withAnswer(selections, ask, pick.text === "" ? {} : { text: pick.text });
  }
  const draft = askDraft(selections, ask);
  if ("choiceId" in pick && pick.choiceId === DECIDE_CHOICE_ID) {
    return withAnswer(selections, ask, draft.decide === true ? {} : { decide: true });
  }
  const choice = askChoices(ask).find(({ id, label }) =>
    "choiceId" in pick ? id === pick.choiceId : label === drawn?.label,
  );
  return choice === undefined
    ? selections
    : withAnswer(selections, ask, {
        choiceIds: toggled(ask, draft.choiceIds ?? [], choice.id),
      });
}

/** One row of T3's bar, which shows it as it will go out. */
export type UnsentSelection = {
  readonly key: string;
  readonly title: string;
  readonly text: string;
} & (
  | { readonly kind: "answer"; readonly ask: ThreadAsk; readonly draft: AskDraft }
  | { readonly kind: "objection"; readonly decision: string; readonly page: HtmlRenderVersion }
);

/** The button that objects to a decision, and what the bar calls it. */
export const objectLabel = (resolve: M) =>
  resolve(msg({ context: "verb: tell the agent it decided wrongly" })`Object`);

/** What the user selected and has not sent. A message that never reached the agent brings it back. */
export function unsentSelections(
  { asks, objections, outgoing, selections }: PageThread,
  resolve: M,
): ReadonlyArray<UnsentSelection> {
  const decide = decideText(resolve);
  return [
    ...(asks ?? []).flatMap((ask) => {
      if (ask.status !== "open" || outgoingAnswer(outgoing, ask) !== undefined) return [];
      const draft = askDraft(selections, ask);
      const text = askAnswerText(ask, draft, decide);
      if (text === null) return [];
      return [{ kind: "answer" as const, key: ask.id, title: ask.text, text, ask, draft }];
    }),
    ...[...selections.objections].flatMap(([decision, page]) =>
      objections?.some((objection) => objection.decision === decision) === true ||
      objectionIsOutgoing(outgoing, decision)
        ? []
        : [
            {
              kind: "objection" as const,
              key: `object:${decision}`,
              title: objectLabel(resolve),
              text: decision,
              decision,
              page,
            },
          ],
    ),
  ];
}

export function withoutSelection(
  selections: PageSelections,
  selection: UnsentSelection,
): PageSelections {
  if (selection.kind === "answer") return withAnswer(selections, selection.ask, { text: "" });
  const objections = new Map(selections.objections);
  objections.delete(selection.decision);
  return { ...selections, objections };
}

interface OutgoingMessage {
  readonly threadKey: string;
  readonly messageId: MessageId;
  readonly context?: OrchestrationMessageContext | undefined;
}

/** The app's outbox. It leaves out messages the server refused. */
export interface PageOutbox {
  readonly subscribe: (listener: () => void) => () => void;
  readonly waiting: () => ReadonlyArray<OutgoingMessage>;
}

const LANDING_MS = 3_000;

export type PageSelectionStore = ReturnType<typeof makePageSelectionStore>;

/** The selections of an app session, by thread. They outlive the page that shows them. */
export function makePageSelectionStore(outbox: PageOutbox) {
  const byThread = new Map<string, PageSelections>();
  const listeners = new Set<() => void>();
  let outgoing: ReadonlyArray<OutgoingMessage> = [];
  const landing = new Set<MessageId>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const follow = () => {
    const waiting = outbox.waiting();
    const waits = new Set(waiting.map(({ messageId }) => messageId));
    const left = outgoing.filter(({ messageId }) => !waits.has(messageId));
    outgoing = [...waiting, ...left];
    for (const { messageId } of left) {
      if (landing.has(messageId)) continue;
      landing.add(messageId);
      // oxlint-disable-next-line effecttsgo/global-timers -- a plain store for React, outside any Effect runtime
      setTimeout(() => {
        landing.delete(messageId);
        // A refused message that the user sends again waits once more.
        if (outbox.waiting().some((message) => message.messageId === messageId)) return;
        outgoing = outgoing.filter((message) => message.messageId !== messageId);
        notify();
      }, LANDING_MS);
    }
    notify();
  };
  let stop: (() => void) | undefined;
  return {
    read: (threadKey: string) => byThread.get(threadKey) ?? NO_SELECTIONS,
    /** Of every thread, since a snapshot must stay the same object until it changes. */
    outgoing: () => outgoing,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      if (stop === undefined) {
        stop = outbox.subscribe(follow);
        follow();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        stop?.();
        stop = undefined;
      };
    },
    update: (threadKey: string, change: (selections: PageSelections) => PageSelections) => {
      byThread.set(threadKey, change(byThread.get(threadKey) ?? NO_SELECTIONS));
      notify();
    },
  };
}

/** The thread's part of what is on its way. */
export const outgoingContexts = (
  outgoing: ReadonlyArray<OutgoingMessage>,
  threadKey: string,
): PageThread["outgoing"] =>
  outgoing.flatMap((message) => (message.threadKey === threadKey ? [message.context] : []));

/**
 * Sends what the bar lists: the answers as one message, since the server closes each ask its
 * records name, and each objection as its own, since the server reads one per message.
 */
export async function sendSelections(
  store: PageSelectionStore,
  threadKey: string,
  selections: ReadonlyArray<UnsentSelection>,
  resolve: M,
  send: (message: {
    readonly text: string;
    readonly context: OrchestrationMessageContext;
  }) => Promise<MessageId>,
): Promise<void> {
  const answers = selections.filter((selection) => selection.kind === "answer");
  const sendAnswers = async () => {
    const sentAs = await send(
      askRepliesMessage(
        answers.map(({ ask, text, draft: { choiceIds, decide } }) => ({
          ask,
          text,
          ...(choiceIds === undefined ? {} : { choiceIds }),
          ...(decide === undefined ? {} : { decide }),
        })),
      ),
    );
    store.update(threadKey, (current) =>
      answers.reduce(
        (next, { ask, draft }) => withAnswer(next, ask, { ...draft, sentAs }),
        current,
      ),
    );
  };
  await Promise.all([
    ...(answers.length === 0 ? [] : [sendAnswers()]),
    ...selections.flatMap((selection) => {
      if (selection.kind !== "objection") return [];
      const { decision, page } = selection;
      const text = resolve(msg`I object to this decision: “${{ decision }}”`);
      return [send(htmlRenderMessage(page, text, resolve, decision))];
    }),
  ]);
}

/** How long the list's end must stand in sight, unchanged, before the bar sends it. */
export const SELECTIONS_SETTLE_MS = 500;

/** Names what the bar shows. */
export const selectionsKey = (selections: ReadonlyArray<UnsentSelection>) =>
  JSON.stringify(selections.map(({ key, title, text }) => [key, title, text]));

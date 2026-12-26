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
} from "@t3tools/contracts/threadAsks";
import { type OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { type ThreadObjection } from "@t3tools/contracts/threadFrontPage";
import {
  askRepliesMessage,
  askReplyWords,
  isReplyToAsk,
} from "@t3tools/shared/composerContextReferences";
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
}

/** A message as the outbox and the thread hold it. */
export interface PageMessage {
  readonly messageId: MessageId;
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
}

/** A message this device still has to deliver, or that its thread has yet to show. */
export interface OutgoingPageMessage extends PageMessage {
  /**
   * Set once the server refused the message, which then waits in the outbox for the user: takes it
   * out, or resolves to false when it is being sent again after all.
   */
  readonly takeBack?: (() => Promise<boolean>) | undefined;
}

/** What the user selected on a thread's pages. T3's bar sends it (patches/front-page.md). */
export interface PageSelections {
  /** By ask and question, so a choice never carries over to a question that replaced it. */
  readonly answers: ReadonlyMap<string, AskDraft>;
  /** The decisions objected to, each with the page version that showed it. */
  readonly objections: ReadonlyMap<string, HtmlRenderVersion>;
}

/**
 * What a thread says about its asks and decisions, and what is on its way there. The message that
 * carries an answer owns it, from the outbox until the ask names it (`answeredBy`): while there is
 * one, a selection of the same ask is only a draft that nobody sent.
 */
export interface PageThread {
  readonly asks: ReadonlyArray<ThreadAsk> | undefined;
  readonly objections: ReadonlyArray<ThreadObjection> | undefined;
  /** What the thread holds of its messages, among them the words that answered an ask. */
  readonly messages:
    | ReadonlyArray<Pick<OrchestrationV2ConversationMessage, "id" | "text" | "context">>
    | undefined;
  /** Oldest first, since the first answer to arrive is the one that counts. */
  readonly outgoing: ReadonlyArray<OutgoingPageMessage>;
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

/** What a message answers to an ask, with the words it says it in. */
export function answerIn(
  { context, text }: Pick<PageMessage, "text" | "context">,
  ask: Pick<ThreadAsk, "id" | "text">,
): (ThreadAskAnswer & { readonly text: string }) | undefined {
  const record = context?.records.filter(isAskReply).find((reply) => isReplyToAsk(reply, ask));
  if (record === undefined) return undefined;
  const { choiceIds, decide } = record;
  return { choiceIds, decide, text: askReplyWords(text, record) };
}

/** The answer on its way to an ask. */
export const outgoingAnswer = (
  outgoing: PageThread["outgoing"],
  ask: Pick<ThreadAsk, "id" | "text">,
) =>
  outgoing
    .filter((message) => message.takeBack === undefined)
    .map((message) => answerIn(message, ask))
    .find((answer) => answer !== undefined);

/** A refused answer is a draft again, also in a tab or after a reload that never had the selection. */
function refusedDraft(outgoing: PageThread["outgoing"], ask: SelectedAsk): AskDraft | undefined {
  const refused = outgoing
    .filter((message) => message.takeBack !== undefined)
    .map((message) => answerIn(message, ask))
    .findLast((answer) => answer !== undefined);
  if (refused === undefined) return undefined;
  const { choiceIds, decide, text } = refused;
  return choiceIds === undefined && decide === undefined ? { text } : { choiceIds, decide };
}

/** What the user selected for an ask, as far as the ask still takes it. */
export function askDraft(
  { outgoing, selections }: Pick<PageThread, "outgoing" | "selections">,
  ask: SelectedAsk,
): AskDraft {
  const { choiceIds, decide, text } =
    selections.answers.get(answerKey(ask)) ?? refusedDraft(outgoing, ask) ?? {};
  const offered = askChoices(ask).map((choice) => choice.id);
  return {
    ...(decide === undefined ? {} : { decide }),
    ...(offered.length === 0
      ? { text }
      : { choiceIds: choiceIds?.filter((id) => offered.includes(id)) }),
  };
}

/** An answer in the user's words, or null when it says nothing. */
function askAnswerText(ask: SelectedAsk, answer: AskDraft, decide: string): string | null {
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

const objectsTo = ({ context }: PageMessage, decision: string) =>
  context?.records.some((record) => isPageRecord(record) && record.objectsTo === decision) === true;

export const objectionIsOutgoing = (outgoing: PageThread["outgoing"], decision: string) =>
  outgoing.some((message) => message.takeBack === undefined && objectsTo(message, decision));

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
  { asks, outgoing, selections }: Pick<PageThread, "asks" | "outgoing" | "selections">,
  page: HtmlRenderVersion,
  pick: HtmlRenderPick,
): PageSelections {
  if ("decision" in pick) {
    const objections = new Map(selections.objections);
    if (!objections.delete(pick.decision)) objections.set(pick.decision, page);
    return { ...selections, objections };
  }
  const open = asks?.filter((ask) => ask.status === "open") ?? [];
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
  const draft = askDraft({ outgoing, selections }, ask);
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

/** What the user selected and has not sent. A message that was refused or discarded brings it back. */
export function unsentSelections(
  { asks, objections, outgoing, selections }: PageThread,
  resolve: M,
): ReadonlyArray<UnsentSelection> {
  const decide = decideText(resolve);
  return [
    ...(asks ?? []).flatMap((ask) => {
      if (ask.status !== "open" || outgoingAnswer(outgoing, ask) !== undefined) return [];
      const draft = askDraft({ outgoing, selections }, ask);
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

export type PageSelectionStore = ReturnType<typeof makePageSelectionStore>;

/** The selections of an app session, by thread. They outlive the page that shows them. */
export function makePageSelectionStore() {
  const byThread = new Map<string, PageSelections>();
  const listeners = new Set<() => void>();
  return {
    read: (threadKey: string) => byThread.get(threadKey) ?? NO_SELECTIONS,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update: (threadKey: string, change: (selections: PageSelections) => PageSelections) => {
      byThread.set(threadKey, change(byThread.get(threadKey) ?? NO_SELECTIONS));
      for (const listener of listeners) listener();
    },
  };
}

/**
 * Sends what the bar lists: the answers as one message, since the server closes each ask its
 * records name, and each objection as its own, since the server reads one per message. A refused
 * message that said any of it leaves the outbox first, or Retry there would send it once more.
 */
export async function sendSelections(
  selections: ReadonlyArray<UnsentSelection>,
  outgoing: PageThread["outgoing"],
  resolve: M,
  send: (message: {
    readonly text: string;
    readonly context: OrchestrationMessageContext;
  }) => Promise<unknown>,
): Promise<void> {
  const answers = selections.filter((selection) => selection.kind === "answer");
  for (const message of outgoing) {
    const said = selections.some((selection) =>
      selection.kind === "answer"
        ? answerIn(message, selection.ask) !== undefined
        : objectsTo(message, selection.decision),
    );
    if (said && message.takeBack !== undefined && !(await message.takeBack())) return;
  }
  await Promise.all([
    ...(answers.length === 0
      ? []
      : [
          send(
            askRepliesMessage(
              answers.map(({ ask, text, draft: { choiceIds, decide } }) => ({
                ask,
                text,
                ...(choiceIds === undefined ? {} : { choiceIds }),
                ...(decide === undefined ? {} : { decide }),
              })),
            ),
          ),
        ]),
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

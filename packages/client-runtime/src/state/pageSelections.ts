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
  /** Its outbox entry, once the server refused it. What it says is a draft again. */
  readonly refusedEntry?: number | undefined;
}

/** What the user selected on a thread's pages. T3's bar sends it (patches/front-page.md). */
export interface PageSelections {
  /** By ask and question, so a choice never carries over to a question that replaced it. */
  readonly answers: ReadonlyMap<string, AskDraft>;
  /** The decisions objected to, each with the page version that showed it. Null once taken back. */
  readonly objections: ReadonlyMap<string, HtmlRenderVersion | null>;
}

/**
 * What a thread says about its asks and decisions, and what is on its way there. The message that
 * carries an answer owns it, from the outbox until the ask names it (`answeredBy`): sending moves a
 * selection into it, so one made while there is a message is only a draft that nobody sent.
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
const isRefused = (message: OutgoingPageMessage) => message.refusedEntry !== undefined;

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
    .filter((message) => !isRefused(message))
    .map((message) => answerIn(message, ask))
    .find((answer) => answer !== undefined);

const asDraft = ({ choiceIds, decide, text }: AskDraft): AskDraft =>
  choiceIds === undefined && decide === undefined ? { text } : { choiceIds, decide };

/** A refused answer is a draft again, also in a tab or after a reload that never had the selection. */
function refusedDraft(outgoing: PageThread["outgoing"], ask: SelectedAsk): AskDraft | undefined {
  const refused = outgoing
    .filter(isRefused)
    .map((message) => answerIn(message, ask))
    .findLast((answer) => answer !== undefined);
  return refused === undefined ? undefined : asDraft(refused);
}

/** What the user selected for an ask, as far as the ask still takes it. */
export function askDraft(
  { outgoing, selections }: Pick<PageThread, "outgoing" | "selections">,
  ask: SelectedAsk,
): AskDraft {
  const { choiceIds, decide, text } =
    selections.answers.get(answerKey(ask)) ?? refusedDraft(outgoing, ask) ?? {};
  const offered = askChoices(ask).map((choice) => choice.id);
  if (offered.length === 0) return { ...(decide === undefined ? {} : { decide }), text };
  const picked = choiceIds?.filter((id) => offered.includes(id));
  return {
    ...(decide === undefined ? {} : { decide }),
    // Of several picks, nobody but the user knows which one an ask that now takes one should get.
    choiceIds: ask.multiSelect !== true && (picked?.length ?? 0) > 1 ? [] : picked,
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

/** The decision a message objects to, with the page version that showed it. */
function objectionIn({
  context,
}: Pick<PageMessage, "context">): readonly [string, HtmlRenderVersion] | undefined {
  const record = context?.records.find(isPageRecord);
  if (record?.objectsTo === undefined || record.versionId === undefined) return undefined;
  const { objectsTo, renderId, title, versionId } = record;
  return [objectsTo, { renderId, attachmentId: versionId, title }];
}

const objectsTo = (message: PageMessage, decision: string) =>
  objectionIn(message)?.[0] === decision;

export const objectionIsOutgoing = (outgoing: PageThread["outgoing"], decision: string) =>
  outgoing.some((message) => !isRefused(message) && objectsTo(message, decision));

/** The objections nobody sent, or that the server refused. */
export function objectionDrafts({
  outgoing,
  selections,
}: Pick<PageThread, "outgoing" | "selections">): ReadonlyMap<string, HtmlRenderVersion> {
  const refused = outgoing.filter(isRefused).map(objectionIn);
  const drafts = new Map([
    ...refused.filter((objection) => objection !== undefined),
    ...selections.objections,
  ]);
  return new Map([...drafts].flatMap(([decision, page]) => (page ? [[decision, page]] : [])));
}

function withAnswer(
  selections: PageSelections,
  ask: Pick<ThreadAsk, "id" | "text">,
  draft: AskDraft,
): PageSelections {
  return { ...selections, answers: new Map(selections.answers).set(answerKey(ask), draft) };
}

const withObjection = (
  selections: PageSelections,
  decision: string,
  page: HtmlRenderVersion | null,
): PageSelections => ({
  ...selections,
  objections: new Map(selections.objections).set(decision, page),
});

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
    const taken = objectionDrafts({ outgoing, selections }).has(pick.decision);
    return withObjection(selections, pick.decision, taken ? null : page);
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

/** What the user selected and has not sent, and what the server refused. */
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
    ...[...objectionDrafts({ outgoing, selections })].flatMap(([decision, page]) =>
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
  return withObjection(selections, selection.decision, null);
}

/**
 * The selections with what a refused message said, for an app whose outbox doesn't keep it. What the
 * user selected since stays.
 */
export function withRefusedMessage(
  selections: PageSelections,
  message: Pick<PageMessage, "text" | "context">,
): PageSelections {
  const answers = new Map<string, AskDraft>();
  for (const { askId, question, text } of message.context?.records.filter(isAskReply) ?? []) {
    const ask = { id: askId, text: question ?? text };
    const answer = answerIn(message, ask);
    if (answer !== undefined) answers.set(answerKey(ask), asDraft(answer));
  }
  const objection = objectionIn(message);
  return {
    answers: new Map([...answers, ...selections.answers]),
    objections: new Map([
      ...(objection === undefined ? [] : [objection]),
      ...selections.objections,
    ]),
  };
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
 * records name, and each objection as its own, since the server reads one per message. A message
 * takes the place of the refused ones that said any of it, or Retry there would send that once more.
 * Once saved, it alone holds what it says.
 */
export async function sendSelections(
  rows: ReadonlyArray<UnsentSelection>,
  { outgoing, selections }: Pick<PageThread, "outgoing" | "selections">,
  resolve: M,
  /**
   * Saves the message and takes out the refused entries in one step. Resolves to false, with nothing
   * saved, when one of those is on its way again.
   */
  send: (
    message: { readonly text: string; readonly context: OrchestrationMessageContext },
    replaces: ReadonlyArray<number>,
  ) => Promise<boolean>,
  update: (change: (selections: PageSelections) => PageSelections) => void,
): Promise<void> {
  const refused = (says: (message: PageMessage) => boolean) =>
    outgoing.flatMap((message) =>
      message.refusedEntry !== undefined && says(message) ? [message.refusedEntry] : [],
    );
  const answers = rows.filter((row) => row.kind === "answer");
  const sendAnswers = async () => {
    const message = askRepliesMessage(
      answers.map(({ ask, text, draft: { choiceIds, decide } }) => ({
        ask,
        text,
        ...(choiceIds === undefined ? {} : { choiceIds }),
        ...(decide === undefined ? {} : { decide }),
      })),
    );
    const says = (sent: PageMessage) =>
      answers.some(({ ask }) => answerIn(sent, ask) !== undefined);
    if (!(await send(message, refused(says)))) return;
    const keys = answers.map(({ ask }) => answerKey(ask));
    update((now) => ({ ...now, answers: without(now.answers, selections.answers, keys) }));
  };
  const sendObjection = async (decision: string, page: HtmlRenderVersion) => {
    const text = resolve(msg`I object to this decision: “${{ decision }}”`);
    const message = htmlRenderMessage(page, text, resolve, decision);
    if (
      !(await send(
        message,
        refused((sent) => objectsTo(sent, decision)),
      ))
    )
      return;
    update((now) => ({
      ...now,
      objections: without(now.objections, selections.objections, [decision]),
    }));
  };
  await Promise.all([
    ...(answers.length === 0 ? [] : [sendAnswers()]),
    ...rows.flatMap((row) =>
      row.kind === "objection" ? [sendObjection(row.decision, row.page)] : [],
    ),
  ]);
}

/** Drops what was sent, but not what the user changed while it was being saved. */
const without = <A>(
  now: ReadonlyMap<string, A>,
  sent: ReadonlyMap<string, A>,
  keys: ReadonlyArray<string>,
): ReadonlyMap<string, A> =>
  new Map([...now].filter(([key, value]) => !keys.includes(key) || value !== sent.get(key)));

/** Whether a row is new or says something else than before, so that the user has yet to read it. */
export const hasUnreadRow = (
  before: ReadonlyArray<UnsentSelection>,
  now: ReadonlyArray<UnsentSelection>,
): boolean =>
  now.some(
    ({ key, title, text }) =>
      !before.some((row) => row.key === key && row.title === title && row.text === text),
  );

/** How long the list's end must stand in sight, unchanged, before the bar sends it. */
export const SELECTIONS_SETTLE_MS = 500;

/** Names what the bar shows. */
export const selectionsKey = (selections: ReadonlyArray<UnsentSelection>) =>
  JSON.stringify(selections.map(({ key, title, text }) => [key, title, text]));

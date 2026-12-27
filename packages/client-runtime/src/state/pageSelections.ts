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
  replaceComposerContextReferences,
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
  /** The server refused it. It keeps what it says and waits in the outbox for the user. */
  readonly refused?: boolean | undefined;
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
 * carries an answer owns it, from the outbox until the ask names it (`answeredBy`), also while it is
 * refused: sending moves a selection into it, and only the user takes it out again (`takeBack`).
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

/** The answer to an ask that has left the selections and that the ask doesn't name yet. */
export const outgoingAnswer = (
  outgoing: PageThread["outgoing"],
  ask: Pick<ThreadAsk, "id" | "text">,
) => {
  for (const message of outgoing) {
    const answer = answerIn(message, ask);
    if (answer !== undefined) return { ...answer, refused: message.refused === true };
  }
  return undefined;
};

/**
 * Whether an ask has its answer, so that no place offers its options for a second one. Thread lists
 * can still call an ask open that the thread itself has closed.
 */
export const isAnswered = (
  { asks, outgoing }: Pick<PageThread, "asks" | "outgoing">,
  ask: Pick<ThreadAsk, "id" | "text">,
): boolean =>
  outgoingAnswer(outgoing, ask) !== undefined ||
  asks?.some(({ id, status }) => id === ask.id && status !== "open") === true;

/** What the user selected for an ask, as far as the ask still takes it. */
export const askDraft = (selections: PageSelections, ask: SelectedAsk): AskDraft =>
  takenBy(ask, selections.answers.get(answerKey(ask)) ?? {});

function takenBy(ask: SelectedAsk, { choiceIds, decide, text }: AskDraft): AskDraft {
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

/** The message that takes an objection to the agent. */
export const outgoingObjection = (outgoing: PageThread["outgoing"], decision: string) =>
  outgoing.find((message) => objectionIn(message)?.[0] === decision);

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
): PageSelections => {
  const objections = new Map(selections.objections);
  if (page === null) objections.delete(decision);
  else objections.set(decision, page);
  return { ...selections, objections };
};

function toggled(ask: SelectedAsk, picked: ReadonlyArray<string>, choiceId: string) {
  if (picked.includes(choiceId)) return picked.filter((id) => id !== choiceId);
  return ask.multiSelect === true ? [...picked, choiceId] : [choiceId];
}

/**
 * The selections after a tap or a keystroke in a page, which selects or takes back. A pick of
 * nothing on offer changes nothing.
 */
export function selectedOnPage(
  { asks, selections }: Pick<PageThread, "asks" | "selections">,
  page: HtmlRenderVersion,
  pick: HtmlRenderPick,
): PageSelections {
  if ("decision" in pick) {
    const objected = selections.objections.has(pick.decision);
    return withObjection(selections, pick.decision, objected ? null : page);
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

/** What the user selected and has not sent. */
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
      outgoingObjection(outgoing, decision) !== undefined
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

/** A message as the outbox shows it: each question it answers in full, then the user's words. */
export function messageWords({ context, text }: Pick<PageMessage, "text" | "context">): string {
  const replies = context?.records.filter(isAskReply) ?? [];
  return replaceComposerContextReferences(
    text,
    ({ contextId, label }) =>
      replies.find((reply) => reply.contextId === contextId)?.question ?? label,
  );
}

/**
 * What the bar sent, once the user takes it out of the outbox to edit it: selections again, over any
 * made since. An answer its ask no longer takes, because the question or its options changed, is
 * `rest`, the user's own words for the composer.
 */
export function takeBack(
  { asks, selections }: Pick<PageThread, "asks" | "selections">,
  message: Pick<PageMessage, "text" | "context">,
): { readonly selections: PageSelections; readonly rest: string } {
  const objection = objectionIn(message);
  let next = objection === undefined ? selections : withObjection(selections, ...objection);
  const rest: Array<string> = [];
  for (const record of message.context?.records.filter(isAskReply) ?? []) {
    const { choiceIds, decide, question } = record;
    const text = askReplyWords(message.text, record);
    const draft =
      choiceIds === undefined && decide === undefined ? { text } : { choiceIds, decide };
    const ask = asks?.find((asked) => asked.status === "open" && isReplyToAsk(record, asked));
    if (ask !== undefined && askAnswerText(ask, takenBy(ask, draft), text) === text) {
      next = withAnswer(next, ask, draft);
    } else rest.push(`${question ?? record.text} ${text}`);
  }
  return { selections: next, rest: rest.join("\n\n") };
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
 * records name, and each objection as its own, since the server reads one per message. Once a
 * message is saved, it alone holds what it says.
 */
export async function sendSelections(
  rows: ReadonlyArray<UnsentSelection>,
  selections: PageSelections,
  resolve: M,
  send: (message: {
    readonly text: string;
    readonly context: OrchestrationMessageContext;
  }) => Promise<unknown>,
  update: (change: (selections: PageSelections) => PageSelections) => void,
): Promise<void> {
  const answers = rows.filter((row) => row.kind === "answer");
  const sendAnswers = async () => {
    await send(
      askRepliesMessage(
        answers.map(({ ask, text, draft: { choiceIds, decide } }) => ({
          ask,
          text,
          ...(choiceIds === undefined ? {} : { choiceIds }),
          ...(decide === undefined ? {} : { decide }),
        })),
      ),
    );
    const keys = answers.map(({ ask }) => answerKey(ask));
    update((now) => ({ ...now, answers: without(now.answers, selections.answers, keys) }));
  };
  const sendObjection = async (decision: string, page: HtmlRenderVersion) => {
    const text = resolve(msg`I object to this decision: “${{ decision }}”`);
    await send(htmlRenderMessage(page, text, resolve, decision));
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

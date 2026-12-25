import type { OrchestrationMessageContext, ThreadAsk, ThreadAskId } from "@t3tools/contracts";
import { askRepliesMessage } from "@t3tools/shared/composerContextReferences";

import {
  normalizeSelectedOptionValues,
  resolvePendingUserInputAnswer,
  type PendingUserInputDraftAnswer,
  type PendingUserInputQuestion,
} from "./pendingUserInput.ts";
import { lostQuestionDetail } from "./threadInbox.ts";

/** An option as the question dialog draws it. `value` is what an answer names. */
export interface DialogOption {
  readonly value: string;
  readonly label: string;
  readonly description: string | null;
  readonly recommended: boolean;
  readonly preview: string | null;
}

/** A question as the dialog draws it, whether its agent stopped for it or keeps working. */
export interface DialogQuestion extends PendingUserInputQuestion {
  readonly header: string | null;
  readonly question: string;
  readonly background: string | null;
  readonly options: ReadonlyArray<DialogOption>;
}

/** What the user picked or wrote so far. `decide` leaves the question to the agent. */
export interface DialogDraft extends PendingUserInputDraftAnswer {
  readonly decide?: boolean;
}

export type DialogDrafts = Readonly<Record<string, DialogDraft>>;

// Agents mark a recommendation in the question tool only by ending the label with it.
const RECOMMENDED_SUFFIX = /\s*\(recommended\)\s*$/i;

export function toolDialogQuestion(
  question: Omit<PendingUserInputQuestion, "options"> & {
    readonly header: string;
    readonly question: string;
    readonly options: ReadonlyArray<{
      readonly label: string;
      readonly description?: string | undefined;
      readonly value?: string | undefined;
      readonly preview?: string | undefined;
    }>;
  },
): DialogQuestion {
  return {
    ...question,
    background: null,
    options: question.options.map((option) => {
      const label = option.label.replace(RECOMMENDED_SUFFIX, "");
      return {
        value: option.value ?? option.label,
        label: label === "" ? option.label : label,
        description:
          option.description && option.description !== option.label ? option.description : null,
        recommended: label !== "" && label !== option.label,
        preview: option.preview ?? null,
      };
    }),
  };
}

/** The asks the dialog shows, oldest first. A page asks beside its page (patches/needs-you.md). */
export function dialogAsks<A extends Pick<ThreadAsk, "source" | "raisedAt" | "status">>(
  asks: ReadonlyArray<A> | null | undefined,
): ReadonlyArray<A> {
  return (asks ?? [])
    .filter((ask) => ask.status === "open" && ask.source.type === "turn_end")
    .sort((left, right) => Date.parse(left.raisedAt) - Date.parse(right.raisedAt));
}

export function askDialogQuestion(ask: ThreadAsk): DialogQuestion {
  const detail = lostQuestionDetail(ask, [ask]);
  // Asks from before `choices` have labels alone.
  const choices =
    ask.choices ?? (ask.options ?? []).map((label) => ({ id: label, label, description: null }));
  return {
    id: ask.id,
    header: ask.header ?? null,
    question: ask.text,
    background:
      [ask.why, choices.length === 0 ? detail : null].filter((text) => text).join("\n\n") || null,
    multiSelect: ask.multiSelect === true,
    options: choices.map((choice) => ({
      value: choice.id,
      label: choice.label,
      description: choice.description ?? null,
      recommended: "recommended" in choice && choice.recommended === true,
      preview: null,
    })),
  };
}

/** Whether the draft says anything the agent can act on. */
export function isDialogQuestionAnswered(
  question: DialogQuestion,
  draft: DialogDraft | undefined,
): boolean {
  return (
    draft?.decide === true || (resolvePendingUserInputAnswer(question, draft)?.length ?? 0) > 0
  );
}

/** Picks what the agents recommend for every question still without an answer. */
export function takeRecommendations(
  questions: ReadonlyArray<DialogQuestion>,
  drafts: DialogDrafts,
): DialogDrafts {
  return Object.fromEntries([
    ...Object.entries(drafts),
    ...questions.flatMap((question) => {
      const values = recommendedValues(question);
      return values.length === 0 || isDialogQuestionAnswered(question, drafts[question.id])
        ? []
        : [[question.id, { selectedOptionValues: values }] as const];
    }),
  ]);
}

function recommendedValues(question: DialogQuestion): ReadonlyArray<string> {
  const values = question.options.flatMap((option) => (option.recommended ? [option.value] : []));
  return question.multiSelect === true ? values : values.slice(0, 1);
}

/** Whether "Take all recommendations" would answer anything. */
export function hasOpenRecommendations(
  questions: ReadonlyArray<DialogQuestion>,
  drafts: DialogDrafts,
): boolean {
  return questions.some(
    (question) =>
      recommendedValues(question).length > 0 &&
      !isDialogQuestionAnswered(question, drafts[question.id]),
  );
}

/** The next question without an answer after `index`, else the first one, else `index`. */
export function nextUnansweredIndex(
  questions: ReadonlyArray<DialogQuestion>,
  drafts: DialogDrafts,
  index: number,
): number {
  const open = questions.flatMap((question, at) =>
    isDialogQuestionAnswered(question, drafts[question.id]) ? [] : [at],
  );
  return open.find((at) => at > index) ?? open[0] ?? index;
}

/**
 * The one message that answers every ask with a draft, or null when none has one. It names each
 * ask and the choices picked, so the server closes exactly those.
 */
export function askAnswersMessage(
  asks: ReadonlyArray<ThreadAsk>,
  drafts: DialogDrafts,
  decideText: string,
): {
  readonly askIds: ReadonlyArray<ThreadAskId>;
  readonly text: string;
  readonly context: OrchestrationMessageContext;
} | null {
  const replies = asks.flatMap((ask) => {
    const question = askDialogQuestion(ask);
    const draft = drafts[ask.id];
    if (!isDialogQuestionAnswered(question, draft)) return [];
    if (draft?.decide === true) return [{ ask, text: decideText, decide: true as const }];
    const picked = normalizeSelectedOptionValues(question, draft?.selectedOptionValues);
    const custom = draft?.customAnswer?.trim() ?? "";
    return custom === ""
      ? [
          {
            ask,
            text: question.options
              .filter((option) => picked.includes(option.value))
              .map((option) => option.label)
              .join(", "),
            choiceIds: picked,
          },
        ]
      : [{ ask, text: custom }];
  });
  return replies.length === 0
    ? null
    : { askIds: replies.map(({ ask }) => ask.id), ...askRepliesMessage(replies) };
}

/** The asks a message answers, so one that never went out brings them back to the dialog. */
export const answeredAskIds = (
  context: { readonly records: ReadonlyArray<{ readonly kind: string }> } | undefined,
): ReadonlyArray<string> =>
  (context?.records ?? []).flatMap((record) =>
    record.kind === "ask" && "askId" in record && typeof record.askId === "string"
      ? [record.askId]
      : [],
  );

/** `sending` and `skipped` asks are out of the dialog before the server has closed them. */
type AskLeaving = "sending" | "skipped";

export interface AskDialogState {
  readonly drafts: DialogDrafts;
  readonly leaving: Readonly<Record<string, AskLeaving>>;
}

function without<T>(record: Readonly<Record<string, T>>, ids: ReadonlyArray<string>) {
  return ids.some((id) => id in record)
    ? Object.fromEntries(Object.entries(record).filter(([id]) => !ids.includes(id)))
    : record;
}

/**
 * The answers started in the dialog, by ask id, for the app session. The thread and its Needs you
 * card read the same ones, and they outlive both.
 */
export function makeAskDialogStore() {
  let state: AskDialogState = { drafts: {}, leaving: {} };
  const listeners = new Set<() => void>();
  const set = (next: AskDialogState) => {
    if (next.drafts === state.drafts && next.leaving === state.leaving) return;
    state = next;
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setDraft: (askId: string, draft: DialogDraft) =>
      set({ ...state, drafts: { ...state.drafts, [askId]: draft } }),
    setDrafts: (drafts: DialogDrafts) => set({ ...state, drafts }),
    leave: (askIds: ReadonlyArray<string>, how: AskLeaving) =>
      set({
        ...state,
        leaving: { ...state.leaving, ...Object.fromEntries(askIds.map((id) => [id, how])) },
      }),
    /** The send or skip failed or was undone: the asks are back with what was drafted. */
    comeBack: (askIds: ReadonlyArray<string>) =>
      set({ ...state, leaving: without(state.leaving, askIds) }),
    /**
     * Forgets asks the thread no longer has open, so one the server opens again (a queued answer
     * was cancelled, a skip undone) shows afresh.
     */
    settle: (openAskIds: ReadonlyArray<string>) => {
      const ended = Object.keys(state.leaving).filter((id) => !openAskIds.includes(id));
      const answered = ended.filter((id) => state.leaving[id] === "sending");
      set({ drafts: without(state.drafts, answered), leaving: without(state.leaving, ended) });
    },
  };
}

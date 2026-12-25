import type {
  OrchestrationMessageContext,
  ThreadAsk,
  ThreadAskAnswer,
  ThreadAskChoice,
} from "@t3tools/contracts";
import { askRepliesMessage } from "@t3tools/shared/composerContextReferences";
import { DECIDE_CHOICE_ID, readHtmlRenderPick } from "@t3tools/shared/htmlRenderParts";

import type { HtmlRenderPick } from "../htmlRender/host.ts";

/** What the user picked or wrote for an ask and has not sent. */
export interface AskDraft extends ThreadAskAnswer {
  /** Only an ask without choices takes a written answer here. */
  readonly text?: string;
}

/** Drafts by ask and question, so a choice never carries over to a question that replaced it. */
export type AskDrafts = ReadonlyMap<string, AskDraft>;

type DraftedAsk = Pick<ThreadAsk, "id" | "text" | "choices" | "options" | "multiSelect">;

const draftKey = (ask: Pick<ThreadAsk, "id" | "text">) => `${ask.id}\n${ask.text}`;

/** An ask's choices. Asks from before `choices` have labels alone. */
export const askChoices = (ask: Pick<ThreadAsk, "choices" | "options">) =>
  ask.choices ?? (ask.options ?? []).map((label): ThreadAskChoice => ({ id: label, label }));

/** The draft without choices the ask no longer offers. */
export function askDraft(drafts: AskDrafts, ask: DraftedAsk): AskDraft {
  const draft = drafts.get(draftKey(ask)) ?? {};
  if (draft.choiceIds === undefined) return draft;
  const offered = new Set(askChoices(ask).map((choice) => choice.id));
  return { choiceIds: draft.choiceIds.filter((id) => offered.has(id)) };
}

/** The draft after a tap on a choice. Several stay picked only where the ask allows it. */
export function withPickedChoice(ask: DraftedAsk, draft: AskDraft, choiceId: string): AskDraft {
  if (ask.multiSelect !== true) return { choiceIds: [choiceId] };
  const picked = draft.choiceIds ?? [];
  return {
    choiceIds: picked.includes(choiceId)
      ? picked.filter((id) => id !== choiceId)
      : [...picked, choiceId],
  };
}

/** Applies a pick in a page to the draft of the ask it means. A pick of nothing on offer is ignored. */
export function draftPick(
  store: AskDraftStore,
  asks: ReadonlyArray<ThreadAsk>,
  pick: HtmlRenderPick,
): void {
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
  if (ask === undefined) return;
  const draft = askDraft(store.getSnapshot(), ask);
  if ("text" in pick) {
    store.set(ask, { text: pick.text });
    return;
  }
  if ("choiceId" in pick && pick.choiceId === DECIDE_CHOICE_ID) {
    store.set(ask, { decide: true });
    return;
  }
  const choice = askChoices(ask).find(({ id, label }) =>
    "choiceId" in pick ? id === pick.choiceId : label === drawn?.label,
  );
  if (choice !== undefined) store.set(ask, withPickedChoice(ask, draft, choice.id));
}

/** An answer in the user's words, or null when it says nothing. */
export function askAnswerText(ask: DraftedAsk, answer: AskDraft, decide: string): string | null {
  if (answer.decide === true) return decide;
  const labels = askChoices(ask).flatMap(({ id, label }) =>
    answer.choiceIds?.includes(id) === true ? [label] : [],
  );
  return labels.join(", ") || answer.text?.trim() || null;
}

/**
 * The message that sends a draft, as a reply from the ask's own card, so the server closes exactly
 * that ask. Null when the draft says nothing.
 */
export function askAnswerMessage(
  ask: DraftedAsk,
  draft: AskDraft,
  decide: string,
): { readonly text: string; readonly context: OrchestrationMessageContext } | null {
  const text = askAnswerText(ask, draft, decide);
  if (text === null) return null;
  const { choiceIds, decide: leftToAgent } = draft;
  return askRepliesMessage([
    {
      ask,
      text,
      ...(choiceIds === undefined ? {} : { choiceIds }),
      ...(leftToAgent === undefined ? {} : { decide: leftToAgent }),
    },
  ]);
}

/**
 * The drafts of an app session. They outlive the page that shows them, and its next version. A
 * sent draft stays: it shows again when its message never reached the agent.
 */
export type AskDraftStore = ReturnType<typeof makeAskDraftStore>;

export function makeAskDraftStore() {
  let drafts: AskDrafts = new Map();
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => drafts,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (ask: Pick<ThreadAsk, "id" | "text">, draft: AskDraft) => {
      drafts = new Map(drafts).set(draftKey(ask), draft);
      for (const listener of listeners) listener();
    },
  };
}

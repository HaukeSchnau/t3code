import { RunId, type ThreadAsk, ThreadAskId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  askAnswerMessage,
  askDraft,
  type AskDraft,
  draftPick,
  makeAskDraftStore,
  withPickedChoice,
} from "./askAnswers.ts";

const inbox = {
  id: ThreadAskId.make("inbox"),
  text: "Which inbox should I build?",
  choices: [
    { id: "1", label: "Dense list" },
    { id: "2", label: "Cards" },
    { id: "4", label: "Timeline", recommended: true },
  ],
};

describe("ask answers", () => {
  it("name the ask and what was picked, in the reply an ask's own card sends", () => {
    const send = (ask: Parameters<typeof askAnswerMessage>[0], draft: AskDraft) => {
      const message = askAnswerMessage(ask, draft, "You decide");
      return message && [message.text.replace(/^\S+ .*?\) /, ""), message.context.records[0]];
    };
    expect(send(inbox, { choiceIds: ["4"] })).toMatchObject([
      "Timeline",
      { kind: "ask", askId: "inbox", text: inbox.text, choiceIds: ["4"] },
    ]);
    expect(send(inbox, { decide: true })).toMatchObject(["You decide", { decide: true }]);
    expect(send({ ...inbox, choices: [] }, { text: " The terrace " })?.[0]).toBe("The terrace");
    expect(send(inbox, {})).toBeNull();
    expect(send(inbox, { choiceIds: [] })).toBeNull();
  });

  it("replace each other, unless the ask takes several", () => {
    const pick = (ask: Parameters<typeof withPickedChoice>[0], ...ids: ReadonlyArray<string>) =>
      ids.reduce<AskDraft>((draft, id) => withPickedChoice(ask, draft, id), {});
    expect(pick(inbox, "1", "4")).toEqual({ choiceIds: ["4"] });
    expect(pick({ ...inbox, multiSelect: true }, "1", "2", "4", "1")).toEqual({
      choiceIds: ["2", "4"],
    });
  });

  it("take a tap on an option, on a drawing of one, and what the user writes", () => {
    const ask: ThreadAsk = {
      ...inbox,
      source: { type: "turn_end", runId: RunId.make("run") },
      raisedAt: "2026-12-25T19:40:00.000Z",
      status: "open",
    };
    const store = makeAskDraftStore();
    const after = (pick: Parameters<typeof draftPick>[2], asks = [ask]) => {
      draftPick(store, asks, pick);
      return askDraft(store.getSnapshot(), ask);
    };
    expect(after({ pick: "inbox:Cards" })).toEqual({ choiceIds: ["2"] });
    expect(after({ pick: "inbox:Nothing on offer" })).toEqual({ choiceIds: ["2"] });
    expect(after({ askId: "inbox", choiceId: "decide" })).toEqual({ decide: true });
    expect(after({ askId: "inbox", choiceId: "4" })).toEqual({ choiceIds: ["4"] });
    expect(after({ askId: "inbox", text: "None of them" })).toEqual({ text: "None of them" });
    expect(after({ pick: "inbox:Cards" }, [{ ...ask, status: "answered" }])).toEqual({
      text: "None of them",
    });
  });

  it("stay with their question, and drop an option the agent took back", () => {
    const store = makeAskDraftStore();
    store.set(inbox, { choiceIds: ["4"] });
    const drafts = store.getSnapshot();
    expect(askDraft(drafts, { ...inbox, choices: inbox.choices.toReversed() })).toEqual({
      choiceIds: ["4"],
    });
    expect(askDraft(drafts, { ...inbox, choices: inbox.choices.slice(0, 2) })).toEqual({
      choiceIds: [],
    });
    expect(askDraft(drafts, { ...inbox, text: "Which inbox should I delete?" })).toEqual({});
  });
});

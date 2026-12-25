import { ThreadAskId, type ThreadAsk } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  askAnswersMessage,
  askDialogQuestion,
  dialogAsks,
  makeAskDialogStore,
  nextUnansweredIndex,
  takeRecommendations,
  toolDialogQuestion,
} from "./questionDialog.ts";

const ask = (id: string, extra: Partial<ThreadAsk> = {}): ThreadAsk => ({
  id: ThreadAskId.make(id),
  source: { type: "turn_end", runId: "run-1" as never },
  text: `Question ${id}?`,
  raisedAt: "2026-12-25T04:58:00.000Z",
  status: "open",
  ...extra,
});
const fixes = ask("fixes", {
  multiSelect: true,
  choices: [
    { id: "1", label: "Restart", recommended: true },
    { id: "2", label: "Swap", recommended: true },
    { id: "3", label: "Updater" },
  ],
});
const token = ask("token", {
  raisedAt: "2026-12-25T05:07:00.000Z",
  choices: [
    { id: "1", label: "Yes", recommended: true },
    { id: "2", label: "No" },
  ],
});
const sensor = ask("sensor", { raisedAt: "2026-12-25T05:42:00.000Z" });
const questions = [fixes, token, sensor].map(askDialogQuestion);

describe("answers", () => {
  it("go out as one message that names each answered ask and its choices", () => {
    const message = askAnswersMessage(
      [fixes, token, sensor],
      {
        fixes: { selectedOptionValues: ["1", "3"] },
        token: { decide: true },
        sensor: { customAnswer: "  " },
      },
      "You decide",
    );
    expect(message?.askIds).toEqual(["fixes", "token"]);
    expect(message?.context.records).toMatchObject([
      { askId: "fixes", text: "Question fixes?", choiceIds: ["1", "3"] },
      { askId: "token", decide: true },
    ]);
    expect(message?.text).toMatch(/Restart, Updater\n\n.*You decide$/s);
    expect(askAnswersMessage([sensor], {}, "You decide")).toBeNull();
  });

  it("take every recommendation the user has not answered otherwise", () => {
    const drafts = takeRecommendations(questions, { token: { selectedOptionValues: ["2"] } });
    expect(drafts).toEqual({
      fixes: { selectedOptionValues: ["1", "2"] },
      token: { selectedOptionValues: ["2"] },
    });
    expect(nextUnansweredIndex(questions, drafts, 0)).toBe(2);
  });

  it("read the question tool's recommendation from its label, and send the label it offered", () => {
    const [option] = toolDialogQuestion({
      id: "q",
      header: "Sensor",
      question: "Which one?",
      options: [{ label: "Greenhouse (Recommended)", description: "Its reading is old." }],
    }).options;
    expect(option).toMatchObject({
      value: "Greenhouse (Recommended)",
      label: "Greenhouse",
      recommended: true,
    });
  });
});

it("shows open asks of the agent, oldest first, and leaves pages to their own line", () => {
  const page = ask("page", { source: { type: "page", renderId: "render-1" } });
  expect(dialogAsks([token, page, { ...sensor, status: "answered" }, fixes])).toEqual([
    fixes,
    token,
  ]);
});

it("shows an ask again once the server opened it again after a send", () => {
  const store = makeAskDialogStore();
  store.setDraft("token", { selectedOptionValues: ["1"] });
  store.leave(["token"], "sending");
  store.settle(["token"]);
  expect(store.getSnapshot().leaving).toEqual({ token: "sending" });
  store.settle([]);
  expect(store.getSnapshot()).toEqual({ drafts: {}, leaving: {} });
});

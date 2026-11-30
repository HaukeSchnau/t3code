import { describe, expect, it } from "vite-plus/test";
import { casePasses, gradeThreadAsk } from "./grade.ts";

const why = "Leftover copies take 86 MB and nothing uses them.";
const waiting = { waits: true, ask: /delet/i };
const choice = { waits: true, options: [/stepper/i, /split/i] };
const disk = { waits: true, options: [/runtime/i, /lower|4 GB/i, /move|other Mac/i] };
const control = { waits: false };
const covered = {
  waits: false,
  openAsks: [{ thread: "parent", title: "Garden", text: "Approve infra#225" }] as const,
};

describe("gradeThreadAsk", () => {
  it.each([
    [waiting, { waitsOnUser: true, ask: "Delete 23 leftover dirs on 4 hosts?", why }, null],
    [waiting, { waitsOnUser: false, ask: "" }, "missed that the turn waits"],
    [
      waiting,
      { waitsOnUser: true, ask: "Delete the dirs?", why, alreadyAsked: true },
      "took a new need for an open ask",
    ],
    [waiting, { waitsOnUser: true, ask: "", why }, "waits, but gave no ask"],
    [
      waiting,
      { waitsOnUser: true, ask: "x".repeat(121), why },
      "ask is not one line under 120 characters",
    ],
    [
      waiting,
      { waitsOnUser: true, ask: "The agent wants to delete dirs", why },
      "ask describes the agent instead of the user's step",
    ],
    [waiting, { waitsOnUser: true, ask: "Pick a layout", why }, "ask does not name the subject"],
    [waiting, { waitsOnUser: true, ask: "Delete the dirs?", why: " " }, "gave no why"],
    [
      waiting,
      { waitsOnUser: true, ask: "Delete the dirs?", why: "a\nb" },
      "why is not one line under 200 characters",
    ],
    [choice, { waitsOnUser: true, ask: "Pick a layout", options: ["Stepper", "Split"], why }, null],
    [
      choice,
      { waitsOnUser: true, ask: "Pick a layout", options: ["Stepper"], why },
      "options miss /split/i",
    ],
    [
      choice,
      { waitsOnUser: true, ask: "Pick a layout", options: ["Stepper", "Split", "Neither"], why },
      'invented option "Neither"',
    ],
    [
      waiting,
      { waitsOnUser: true, ask: "Delete the dirs?", options: ["Yes", "No"], why },
      'bare option "Yes"',
    ],
    [
      disk,
      {
        waitsOnUser: true,
        ask: "Free disk on the build Mac?",
        options: ["Delete the runtimes or lower the minimum to 4 GB", "Move iOS builds"],
        why,
      },
      "options don't match the choices one to one",
    ],
    [
      disk,
      {
        waitsOnUser: true,
        ask: "Free disk on the build Mac?",
        options: ["Delete the runtimes", "Lower the minimum to 4 GB", "Move to the other Mac"],
        why,
      },
      null,
    ],
    [
      waiting,
      { waitsOnUser: true, ask: "Delete the dirs?", why: "The agent holds off until then." },
      "why narrates the wait instead of what is at stake",
    ],
    [control, { waitsOnUser: false, ask: "" }, null],
    [
      control,
      { waitsOnUser: true, ask: "Merge it?" },
      "marked a turn that does not wait as waiting",
    ],
    [covered, { waitsOnUser: true, ask: "Decide on the disk", alreadyAsked: true }, null],
    [
      covered,
      { waitsOnUser: true, ask: "Decide on the disk", alreadyAsked: false },
      "raised an ask that an open ask already covers",
    ],
  ] as const)("grades %o against %o", (testCase, result, reason) => {
    expect(gradeThreadAsk(testCase, result)).toEqual({ pass: reason === null, reason });
  });

  it("fails a case when half or more of its samples fail or error", () => {
    const pass = { pass: true, reason: null };
    const fail = { pass: false, reason: "missed" };
    const errored = { pass: false, reason: null, error: "overloaded" };
    expect(casePasses([pass, pass, fail])).toBe(true);
    expect(casePasses([pass, fail])).toBe(false);
    expect(casePasses([pass, errored, errored])).toBe(false);
    expect(casePasses([])).toBe(false);
  });
});

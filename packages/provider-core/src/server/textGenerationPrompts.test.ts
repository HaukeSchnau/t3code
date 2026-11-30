import { describe, expect, it } from "vite-plus/test";

import {
  buildPrContentPrompt,
  buildThreadTitlePrompt,
  buildTurnEndAskPrompt,
} from "./textGenerationPrompts.ts";
import { normalizeCliError, sanitizeTurnEndAskResult } from "./textGenerationUtils.ts";

describe("buildThreadTitlePrompt", () => {
  it("prefers stability during automatic title refreshes", () => {
    const result = buildThreadTitlePrompt({
      message: "USER:\nContinue implementing the reconnect fix",
      previousTitle: "Fix reconnect recovery",
      automaticRefresh: true,
    });

    expect(result.prompt).toContain(
      "Keep the previous title exactly when it remains accurate. Change it only for a meaningful specificity gain or a clear user-led topic shift.",
    );
    expect(result.prompt).not.toContain("Otherwise return a meaningfully improved title");
  });
});

describe("buildTurnEndAskPrompt", () => {
  it("keeps the end of a long final message without half an emoji", () => {
    // The cut falls between the two halves of the emoji.
    const ending = `${"a".repeat(2_990)} Ship it?`;
    const { prompt } = buildTurnEndAskPrompt({ finalMessage: `x\u{1F600}${ending}` });
    expect(prompt.endsWith(`[Earlier content truncated]\n\n${ending}`)).toBe(true);
  });
});

describe("buildTurnEndAskPrompt open asks", () => {
  it("lists the orchestration's open asks, each on one line with where it waits", () => {
    const { prompt } = buildTurnEndAskPrompt({
      finalMessage: "Slice 5 waits on your decision about the build Mac's disk.",
      openAsks: [
        { thread: "this", title: "Builder", text: "Approve the export half?" },
        { thread: "parent", title: "Garden\nrequirements", text: "Approve infra#225\nnow?" },
        { thread: "sibling", title: "Legal", text: "x".repeat(300) },
      ],
    });
    const listed = prompt.slice(
      prompt.indexOf("Open asks already waiting on the user:"),
      prompt.indexOf("The agent's final message:"),
    );
    expect(listed.split("\n").filter((line) => line.startsWith("- "))).toEqual([
      "- this thread: Approve the export half?",
      '- the thread that started this one ("Garden requirements"): Approve infra#225 now?',
      `- a thread started by the same parent ("Legal"): ${"x".repeat(197)}...`,
    ]);
  });

  it("says so when nothing is open", () => {
    const { prompt } = buildTurnEndAskPrompt({ finalMessage: "Done." });
    expect(prompt).toContain("Open asks already waiting on the user:\n(none)");
  });
});

describe("sanitizeTurnEndAskResult", () => {
  const waiting = { waitsOnUser: true, ask: " Pick a fix ", stakes: "Builds\nstop." };

  it("keeps the choices the message offered and drops ways out it never offered", () => {
    expect(
      sanitizeTurnEndAskResult(
        { ...waiting, options: ["Add the gate", "add the gate", "Move agents", "Neither for now"] },
        0,
      ),
    ).toEqual({
      waitsOnUser: true,
      alreadyAsked: false,
      ask: "Pick a fix",
      options: ["Add the gate", "Move agents"],
      why: "Builds stop.",
    });
  });

  it("keeps a way out the message offered, while dropping one the model made up", () => {
    const options = ["Rotate it now", "Not now, rotate on Monday", "Neither for now"];
    expect(
      sanitizeTurnEndAskResult(
        { ...waiting, options },
        0,
        "Rotate the token now, or not now and rotate on Monday with the others?",
      ).options,
    ).toEqual(["Rotate it now", "Not now, rotate on Monday"]);
  });

  it("reads a typographic apostrophe like a straight one, keeping the option's own", () => {
    const options = ["Merge it", "Hold it", "I\u2019ll decide later"];
    expect(
      sanitizeTurnEndAskResult({ ...waiting, options }, 0, "Merge it or hold it?").options,
    ).toEqual(["Merge it", "Hold it"]);
    expect(
      sanitizeTurnEndAskResult(
        { ...waiting, options },
        0,
        "Merge it, hold it, or tell me I'll decide later and I'll wait.",
      ).options,
    ).toEqual(options);
  });

  it("drops a lone option, which is no choice", () => {
    expect(sanitizeTurnEndAskResult({ ...waiting, options: ["Approve"] }, 0).options).toEqual([]);
  });

  it("counts alreadyAsked only when the prompt listed open asks", () => {
    expect(sanitizeTurnEndAskResult({ ...waiting, alreadyAsked: true }, 0).alreadyAsked).toBe(
      false,
    );
    expect(sanitizeTurnEndAskResult({ ...waiting, alreadyAsked: true }, 2).alreadyAsked).toBe(true);
  });

  it("raises nothing for a turn that does not wait", () => {
    expect(
      sanitizeTurnEndAskResult(
        { waitsOnUser: false, alreadyAsked: true, ask: "x", options: ["a", "b"], stakes: "y" },
        1,
      ),
    ).toEqual({ waitsOnUser: false, alreadyAsked: false, ask: "", options: [], why: "" });
  });
});

describe("normalizeCliError", () => {
  it("does not expose CLI failure details in the public error message", () => {
    const result = normalizeCliError(
      "codex",
      "generateCommitMessage",
      new Error("request failed with access_token=secret-token"),
      "Failed to generate a commit message",
    );

    expect(result.detail).toBe("Failed to generate a commit message");
    expect(result.message).not.toContain("secret-token");
  });
});

describe("buildPrContentPrompt", () => {
  const change = {
    baseBranch: "main",
    headBranch: "feature/subtract",
    commitSummary: "Add subtract helper",
    diffSummary: "math.ts | 4 ++++",
    diffPatch: "+export function subtract(a: number, b: number) {",
  };
  const requiredHeadings =
    "body must be markdown and include headings '## Summary' and '## Testing'";

  it("lets custom instructions replace the default body format", () => {
    const { prompt } = buildPrContentPrompt({
      ...change,
      policy: {
        kind: "custom",
        inferRepositoryConventions: false,
        changeRequestInstructions:
          "Always leave the PR/MR description completely empty. Do not include headings, summaries, testing notes, or attribution.",
      },
    });
    expect(prompt).toContain("Always leave the PR/MR description completely empty.");
    expect(prompt).not.toContain(requiredHeadings);
  });
});

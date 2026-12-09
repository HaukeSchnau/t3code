import { describe, expect, it } from "vite-plus/test";

import {
  buildPrContentPrompt,
  buildThreadTitlePrompt,
  buildTurnEndAskPrompt,
} from "./textGenerationPrompts.ts";
import { normalizeCliError } from "./textGenerationUtils.ts";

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

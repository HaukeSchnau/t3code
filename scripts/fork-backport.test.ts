import { assert, describe, it } from "@effect/vitest";

import { backportDescription, pullRequestNumber } from "./fork-backport.ts";

describe("fork backport", () => {
  it("finds the pull request number in a squash title Gitea wrapped", () => {
    const landed =
      "fix(server): a pull request merged after its thread settled no\nlonger shows open (#324)\n";

    assert.strictEqual(
      backportDescription(landed),
      "fix(server): a pull request merged after its thread settled no longer shows open (backport #324)",
    );
    assert.strictEqual(pullRequestNumber(backportDescription(landed)), 324);
  });

  it("keeps the commit body", () => {
    assert.strictEqual(
      backportDescription("fix: a (#7)\n\nWhy it changed.\n\nCo-authored-by: A <a@b>\n"),
      "fix: a (backport #7)\n\nWhy it changed.\n\nCo-authored-by: A <a@b>",
    );
  });
});

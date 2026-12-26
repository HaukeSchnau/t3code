import { ThreadAskId } from "@t3tools/contracts/baseSchemas";
import { type ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { describe, expect, it } from "vite-plus/test";
import { htmlRenderPartProblems, pullRequestOfPart } from "./htmlRenderParts.ts";

const link = (repository: string, number: number) => ({
  repository,
  number,
  url: `https://git.example/${repository}/pulls/${number}`,
  source: "agent" as ThreadPullRequestLink["source"],
});
const pullRequests = [link("acme/app", 541), link("acme/app", 7), link("acme/site", 7)];

describe("pullRequestOfPart", () => {
  it("finds a linked pull request by number, repository or URL, and never guesses", () => {
    expect(pullRequestOfPart("541", pullRequests)?.number).toBe(541);
    expect(pullRequestOfPart("#541", pullRequests)?.number).toBe(541);
    expect(pullRequestOfPart("7", pullRequests)).toBeUndefined();
    expect(pullRequestOfPart("acme/site#7", pullRequests)?.repository).toBe("acme/site");
    expect(
      pullRequestOfPart("https://git.example/acme/site/pulls/7/", pullRequests)?.repository,
    ).toBe("acme/site");
    expect(
      pullRequestOfPart("https://git.example/acme/site/pulls/9", pullRequests),
    ).toBeUndefined();
    expect(pullRequestOfPart("", pullRequests)).toBeUndefined();
  });
});

describe("htmlRenderPartProblems", () => {
  const askId = ThreadAskId.make("declared:command:mcp:1:ask-and-continue:2");
  const thread = { openAsks: [{ id: askId, options: ["Dense list", "R&D"] }], pullRequests };

  it("has nothing to say about parts that work, or about scripts and comments", () => {
    expect(
      htmlRenderPartProblems(
        `<t3-status></t3-status><t3-ask id="${askId}"></t3-ask><t3-change id=541></t3-change>
        <t3-decided>Merged it</t3-decided><button data-pick="${askId}:R&amp;D">R</button>
        <!-- <t3-poll></t3-poll> --><script>const s = '<t3-ask id="' + id + '">';</script>`,
        thread,
      ),
    ).toEqual([]);
  });

  it("names each part, ask, option and pull request that would show nothing", () => {
    const problems = htmlRenderPartProblems(
      `<t3-poll></t3-poll><t3-ask id="ask-1"></t3-ask><t3-ask id="ask-1"></t3-ask>
      <t3-change id="7"></t3-change><button data-pick="${askId}:Cards">C</button>
      <button data-pick="ask-1:Cards">C</button>`,
      thread,
    );
    expect(problems).toEqual([
      expect.stringContaining("<t3-poll> does not exist"),
      expect.stringContaining('<t3-ask id="ask-1"> names no open ask'),
      expect.stringContaining('<t3-change id="7"> names no single pull request'),
      expect.stringContaining('no option "Cards", only ["Dense list","R&D"]'),
      expect.stringContaining('data-pick="ask-1:Cards" names no open ask'),
    ]);
  });
});

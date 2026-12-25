import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ForgejoCommit,
  ForgejoPullRequest,
  forgejoChangeRequest,
  forgejoCheckReporters,
  forgejoCommit,
  forgejoMergeQueueRemoval,
} from "./forgejoPullRequestJson.ts";

const decodeCommit = Schema.decodeUnknownEffect(ForgejoCommit);
const decodePullRequest = Schema.decodeUnknownEffect(ForgejoPullRequest);

it.effect("keeps the Git author of a commit with no linked Forgejo account", () =>
  Effect.gen(function* () {
    const commit = yield* decodeCommit({
      sha: "abc123",
      author: null,
      commit: {
        message: "Greeting\n\nBody",
        author: { name: "  Ada Lovelace  " },
        committer: { date: "2026-01-02T03:04:05Z" },
      },
      parents: [],
    });

    expect(forgejoCommit(commit).authors).toEqual([
      { login: "Ada Lovelace", name: "Ada Lovelace", avatarUrl: null },
    ]);
  }),
);

it.effect("ignores null entries in requested_reviewers", () =>
  Effect.gen(function* () {
    const pr = yield* decodePullRequest({
      number: 209,
      title: "WIP: example",
      body: "",
      html_url: "https://forge.example/owner/repo/pulls/209",
      user: { login: "alice" },
      state: "open",
      merged: false,
      head: { ref: "feat", sha: "head-sha", repo: null },
      base: { ref: "main", sha: "base-sha", repo: null },
      created_at: "2026-12-16T00:00:00Z",
      updated_at: "2026-12-16T23:45:07Z",
      closed_at: null,
      merged_at: null,
      labels: [],
      requested_reviewers: [null, { login: "bob" }],
    });

    expect(forgejoChangeRequest(pr).reviewRequestLogins).toEqual(["bob"]);
  }),
);

it("counts an account as a check reporter only for checks that carry its name", () => {
  const status = (context: string, login: string | null) => ({
    context,
    status: "success",
    description: null,
    target_url: null,
    updated_at: "2026-12-24T00:00:00Z",
    creator: login === null ? null : { login },
  });
  expect(
    forgejoCheckReporters([
      status("calder", "calder"),
      status("Calder/test", "calder"),
      status("deploy/preview", "alice"),
      status("alice-ci", "alice"),
      status("legacy", null),
    ]),
  ).toEqual(["calder"]);
});

it("reads the latest merge queue removal from Calder's comments", () => {
  const comment = (id: number, body: string) => ({
    type: "comment",
    id,
    body,
    created_at: `2026-12-24T20:20:0${id}+01:00`,
  });
  const train = comment(1, "Calder lands this in a train: run fleet-3837.");
  const cancelled = comment(2, "Calder didn't merge this yet: its run fleet-1 failed; it waits.");
  expect(forgejoMergeQueueRemoval([train, cancelled])).toBeUndefined();
  const dropped = comment(
    3,
    "Calder took this out of the merge queue: merging main conflicts in a.py; push a rebase.",
  );
  expect(forgejoMergeQueueRemoval([train, dropped, cancelled])).toEqual({
    id: "3",
    removedAt: "2026-12-24T19:20:03.000Z",
    reason: "merging main conflicts in a.py; push a rebase",
  });
  const unchecked = comment(
    4,
    "Calder didn't merge this yet: its head abc has no .calder/ci.ts, so no run checks it.",
  );
  expect(forgejoMergeQueueRemoval([dropped, unchecked])?.reason).toBe(
    "its head abc has no .calder/ci.ts, so no run checks it",
  );
  const refused = comment(5, "Calder didn't merge this: Gitea refused the merge.");
  expect(forgejoMergeQueueRemoval([dropped, refused])?.reason).toBe("Gitea refused the merge");
});

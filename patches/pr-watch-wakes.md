# Pull request watch wakes

## Fork requirement

A pull request watch wakes its thread when something happened, and only then. Each wake is a paid
turn over the thread's whole context. Upstream wakes for every edit of a comment, and Calder and
CodeRabbit rewrite one status comment all through a run: from 16 to 18 November 2026 one thread woke
341 times, and 136 of those turns said that nothing was new. Upstream also counts a required check
that no job reports as still running. On 14 December 2026 #441 removed seven jobs that `main` still
required, so its green run never woke the thread.

## Required behavior

- An edit is not news. The watermark over remarks uses the time a comment was posted. Upstream
  wakes when an edited CodeRabbit summary shows new failed pre-merge checks; here it doesn't.
- A machine's plain comment waits for the next wake and is listed there. A machine is an account the
  host marks as a bot, or one whose checks on the head carry its own name (`checkReporters`), as in
  `calder/test` by `calder`. A person whose token posts someone else's checks still wakes. Reviews
  and inline comments always wake, whoever wrote them, because that is where bots put findings.
- Calder reports a queue drop or a refused merge only as a comment. The Forgejo provider reads it as
  `mergeQueueRemoval`, which wakes. This depends on the wording in Calder's `Merges.ts`.
- Once every reported check finished, unreported required ones hold the result for five minutes. The
  wake then names them, because they block the merge.
- A pass the agent was told about stays told when another account's push only merged the base branch
  in (`baseMergeOf`). A failure on that head still wakes.
- News settles for a minute before it is sent. The stored watch doesn't have it until then, so a
  restart finds the news again.

## Upstream hooks

- `apps/server/src/orchestration-v2/pullRequestWatch.ts` and `PullRequestWatchReactor.ts`.
- `packages/contracts/src/pullRequest.ts`: `unreported`, `baseMergeOf` and `checkReporters`, which
  `packages/source-control-forgejo` fills in and `PullRequestService.ts` passes on, and
  `checksUnreportedSince` in `threadPullRequest.ts`.

## Removal

Drop each rule once upstream has it. Drop the Calder comment rule when Calder reports a queue drop
as a commit status.

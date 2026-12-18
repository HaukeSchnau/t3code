# Buffered wakes start behind a usage limit

## Requirement

A buffered provider wake starts even when a usage limit holds the queue. A buffered wake prompts
nothing: it replays output the CLI already produced, so it cannot use up the limit. The other
queued messages keep waiting for the reset, as before.

The replay leaves the limit where it was. Whether the wake completes or fails, the queue hold,
the shell's reset time and automatic recovery keep following the failed run until a run that is
not such a replay supersedes it.

## Why upstream doesn't meet it

`startNextQueuedRun` returns as soon as `usageLimitHoldsQueue` is true. That happens whenever the
latest executed run is the usage-limited one, and it has no deadline. Upstream exempts buffered wakes
only from the provider-failure hold that comes after it. On 16 Dec 2026 a Claude thread on tower
queued a wake while the wake before it was still settling, and that run then failed with a 429.
The queued wake never started, so the Claude adapter's wake latch never released. Its wake buffer
and two ended Monitors kept the session's background work pending, and the session's idle release
was deferred from 18:56 until the 04:30 restart.

## Implementation

`isBufferedWakeRun` in `apps/server/src/orchestration-v2/Orchestrator.ts` marks the runs no hold
applies to. When the usage limit holds the queue, `startNextQueuedRunOnce` hands back the first
buffered wake and `startNextQueuedRun` starts it in a second pass. The provider-failure hold uses
the same helper.

A wake that starts while the limit holds, from the queue or straight from dispatch, is stored with
`replayedBehindUsageLimit`. `latestLimitRun` in `packages/shared/src/orchestrationV2ThreadError.ts`
skips those runs, and every usage-limit decision reads it: `usageLimitBlockedRun`, the queue hold,
manual and automatic continuation, Stop, and the client's resume button. Its SQL mirrors are the
shell's blocking run, `getLimitRecoveryCandidates` and the `includeLatestExecutedRun` run filter.
`stories/QueueAndHolds.story.ts` covers both failure classes, and a completed and a limited wake
through to the resume at the reset.

## Removal

Drop this patch once upstream starts buffered wakes behind a usage limit.

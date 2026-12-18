# Buffered wakes start behind a usage limit

## Requirement

A buffered provider wake starts even when a usage limit holds the queue. A buffered wake prompts
nothing: it replays output the CLI already produced, so it cannot use up the limit. The other
queued messages keep waiting for the reset, as before.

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
the same helper. `stories/QueueAndHolds.story.ts` covers both failure classes.

## Removal

Drop this patch once upstream starts buffered wakes behind a usage limit.

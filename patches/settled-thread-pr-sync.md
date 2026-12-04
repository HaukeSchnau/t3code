# Settled thread pull request sync

## Context

`PullRequestSyncReactor` reads a settled thread's links once when it settles, then never again
upstream. A link still open at that moment keeps its old snapshot for good, so a pull request
merged a week later still shows open in the thread. Threads settle by hand or by inactivity while
their pull requests are still open, so this happens on every forge.

## Required behavior

- A group whose threads are all settled is due on the slow cadence (`SLOW_SYNC_INTERVAL_MS`, 15
  minutes) until its snapshot is final: merged with a merge time, or closed for a day. `isDue` in
  `PullRequestSyncReactor.ts` holds the rule.
- Settling still reads the thread's open and closed links at once, and a sync on a settled thread
  does not change its `updatedAt`, so the thread stays where it is in the sidebar.

## Removal

Drop this once upstream refreshes the links of settled threads, by sweeping them or by reading
them when a client shows them.

# A restart starts what it held back, and the queue behind it

## Requirement

A restart loses no start that waited, for memory (patches/fleet-placement.md) or behind the release
lease (patches/release-lease.md): a watched pull request's update, a check-in, a finished delegate's
result or a workflow step's prompt starts after the restart as if nothing happened, and so does the
queue behind it.

Agents message each other's threads with `t3_thread_send`, and those messages queue behind the
target's running turn. A server restart must not strand them. Once the target's interrupted turn
ends, its queued messages run, whether a person or another thread sent them.

## Why upstream doesn't meet it

Restart recovery holds every queued run. A message sent from the web or mobile client, or
**Resume**, releases the hold. Since #27221, a run that completes also releases held messages that
agents and scheduled tasks queued, but it keeps user-queued messages held for the person to review.
The fork releases those too: a person who queued a message behind an interrupted turn expects it to
run once that turn resumes.

Upstream sends an unstarted prompt again only when an agent or a scheduled task sent it, and
cancels every other one nobody typed. The thread then never woke, and its queue stayed held, since
no run completed to release it. On 24 Dec a restart of tower cut a watch's wake that had waited for
memory since 09:20, and 15 queued wakes and messages, the oldest from 23 Dec, stayed held behind it.

## Implementation

`dispatchMessage` in `apps/server/src/orchestration-v2/Orchestrator.ts` releases held runs for a
message with `restartContinuationOfRunId`, as it does for client messages, including runs a person
queued. Recovery still holds the queue, so a restart without a continuation (the preference is off,
the turn was stopped, or it never started and recovery requeued it) keeps upstream's behavior.

`resendCandidates` in `ProviderRuntimeRecoveryService.ts` sends every unstarted prompt again that
nobody typed, while `continueThreadsAfterServerUpdate` is on, as it is by default. Three kinds are
left out:

- a usage limit's resume, which its worker repeats;
- a wake whose output died with its provider process, whose work a restart continuation reports;
- an automatic `/compact` with nothing queued behind it, which pays off only before the prompt cache
  expires. With a queue behind it, it is sent again, since that turn reads the whole context anyway
  and would otherwise stay held.

An automatic wake starts in a snoozed thread too, as it does without a restart, and a request an
earlier turn left pending doesn't hold back a run that never started. Recovery holds no queue behind
a run it sends again.

`runtimeLayer.test.ts` ("delivers a restart-held queue, including a provider wake, after the
continuation") covers the release and the queue draining after the continuation. "Fork: Starts
Waiting for Memory Across Restarts" in `apps/server/stories/RestartAndRecovery.story.ts` restarts
the server while each kind of start waits.

## Removal

Delete the release if upstream releases user-queued runs when a restart continuation starts, or
Hauke accepts holding them for review. Delete the rest if upstream sends every unstarted prompt
again that nobody typed, and holds no queue behind one.

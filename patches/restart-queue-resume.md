# A restart starts what it held back, and the queue behind it

## Requirement

A restart loses no start that waited, for memory (patches/fleet-placement.md) or behind the release
lease (patches/release-lease.md): a watched pull request's update, a check-in, a finished delegate's
result or a workflow step's prompt starts after the restart as if nothing happened, and so does the
queue behind it. A prompt whose reason ended meanwhile starts nothing.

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
queued. Recovery still holds the queue behind a turn the restart cut, so a restart without a
continuation (the preference is off, the turn was stopped, or it is a person's unstarted message)
keeps upstream's behavior.

Recovery doesn't decide itself whether an unstarted prompt is still wanted. At startup it puts one
that nobody typed back at the head of its queue, as a moving thread does (patches/capsules.md), and
`resumeQueuedRuns` then starts the queues before the effect worker. `startNextQueuedRun` decides, for
a returned run as for any other:

- A pull request's news that a push, a merge or an unwatch ended is dropped, and so are a child's
  question that closed and a delegate's result the parent already read. A wake of which only a part
  is over says the rest (`refreshQueuedWakes`).
- Under a usage limit the queue waits, first of all for the limit worker's resume where one is armed.
  Without one, a run that was already starting goes on at the first restart after the reported reset,
  or at once when the limit named none. Everything else waits until the user continues the limited
  turn, as it does without a restart, since a follow-up was written for that turn's result.
- An automatic `/compact` starts only with a turn behind it. It pays off before the prompt cache
  expires, or for a turn that reads the whole context anyway.
- Snooze doesn't hold a run that was already on its way.

A `/compact` a restart cut while it ran is sent again as its own continuation (upstream #67005) and
releases the queue as it starts, like any restart continuation. Upstream keeps the queue held until the
compaction completes, and holds it for a person when the compaction fails inside a completed turn.
Here the queue goes on then, as it does without a restart.

Recovery decides only what ends with the process or the thread:

- A usage limit's resume is cancelled, because its worker sends it again.
- A wake whose output died with its provider process is cancelled. A restart continuation, or the
  next turn's note, reports its work.
- The prompt of a workflow step that ended is cancelled. One whose step still runs is recorded as
  that step's turn, as upstream does for its resend, so a cancel of the workflow reaches it.
- A prompt cut while T3 still prepared its workspace keeps upstream's behavior: the user's goes to
  the held queue, and a delegated, scheduled or workflow one is cancelled.
- A stopped run, and any in an archived or deleted thread, is cancelled. A settled thread has none:
  T3 settles no thread with a run going, and settling cancels the automatic ones in its queue.
- After three more starts that a restart cut, a prompt is cancelled. A delegate's result is held in the
  queue instead, since cancelling it reserves a new wake with new retries. A later turn that completes
  doesn't release it, however old its starts are. A person does, and so does a restart continuation,
  which releases the whole queue.
- Upstream's resend of agents' and scheduled tasks' prompts stays. Where upstream would cancel them,
  such as in a snoozed thread or beside an earlier turn's approval, the queue takes them.

A returned wake's row waits as a hidden message, as a steer's does that falls back to the queue, so
the transcript shows a wake only once it starts, and never one that was dropped (`returnedPromptItem`).

All of this needs `continueThreadsAfterServerUpdate`, which is on by default. A queue ahead of which
the restart cut nothing stays unheld, so a second restart strands nothing the first one returned.

The start effect carries `waitsSince`, so a returned turn keeps its place in the line for memory and
its three minutes until it moves to another host (patches/capsules.md).

`runtimeLayer.test.ts` ("delivers a restart-held queue, including a provider wake, after the
continuation") covers the release and the queue draining after the continuation, and "counts the wait
of a prompt" the waiting time. "Fork: Starts Waiting for Memory Across Restarts" in
`apps/server/stories/RestartAndRecovery.story.ts` restarts the server while each kind of start waits.

## Removal

Delete the release if upstream releases user-queued runs when a restart continuation starts, or
Hauke accepts holding them for review. Delete the rest if upstream starts every unstarted prompt
again that nobody typed and is still wanted, and holds no queue behind one.

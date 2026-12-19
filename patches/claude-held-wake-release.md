# A Claude wake held in the queue does not pin its session

## Requirement

A Claude session whose only remaining work is a wake that waits in T3's queue, such as behind a
usage limit, goes idle and is released like any idle session, once every CLI turn in the wake's
buffer has ended without output. The queue keeps the wake: at the reset, usage-limit recovery
continues the failed run first, and the wake then runs on a fresh process, which completes it empty
and sends no prompt. A restart cancels the queued wake, as before.

## Why upstream doesn't meet it

The Claude adapter's `hasPendingBackgroundWork` counts any buffered wake output, and every roster
task, as work that ends with the process. A wake buffers the CLI's own turns until T3 starts its
run, and a Monitor's end frames wait in that buffer too. On 16 Dec 2026 a thread on tower hit a
usage limit, and its second wake queued behind the limit with two ended Monitors in its buffer. The
session counted as process-bound, so `ProviderSessionManager` deferred its idle release 272 times
from 18:56 until the 04:30 restart, and the stale roster kept the server busy for the release.

## Implementation

`hasPendingBackgroundWork` in `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts` skips a
native thread's buffer, and the roster tasks it proves ended, when the thread has an offered,
unretired wake, no CLI turn runs after the buffer's last result, and every frame in the buffer
passes `isClaudeIdleWakeFrame`. That allowlist accepts only a turn's `init`, a `task_notification`,
a `rate_limit_event`, a root assistant `rate_limit` error the CLI wrote itself (model `<synthetic>`,
at most one text block), a 429 error result and an empty task-notification result. Any other frame,
such as assistant text, a tool call or result, or a `task_started`, keeps the session, because only
the wake's run replays it. A buffer that is not held keeps the session from its turn's `init`
onward, before any reply arrives. The idle release then clears the dead process's roster.

A restarted task keeps its task id under a new SDK `run_id`. The adapter records a task's latest run
before the task reaches a roster and forgets tasks on none, so no number of other tasks pushes a
live run out. A task can come back under its old id, so the probe and `retireOfferedWake` let a held
end free a roster task only when both carry the same run id; a task that arrives without one has an
unknown run and keeps the session. The roster handler and the wake eligibility a buffered end
consumes skip an end that names an earlier run and otherwise match on the task id, as `redesign`
does.

The probe and the removal are not atomic, and a CLI frame can add work, such as a new turn or a
background task, without an event. The adapter moves `backgroundWorkGeneration` as each CLI frame
arrives and counts a frame it is still handling as work, both set up uninterruptibly, and
`ProviderSessionManager` reads it before its probe and keeps the session, inside the same
`Ref.modify` that removes it, when it has moved. The idle release then checks again at its next
timeout.

Tests: the adapter test that replays tower's frames covers the held wake, the running turn and the
generation. "keeps a held wake that … before a usage limit" covers a flagged model reply, a refused
reply that called a tool, a reply with a tool round and a background Agent launch. "keeps a held
wake whose turn has started but not yet replied" covers the open turn, and the two "keeps a session
whose task runs again …" tests cover run ids, the second after 300 foreground task starts, and
"keeps a session whose task comes back by its …" covers missing run ids, and "wakes for a task's
live run after a late end of its earlier run" covers eligibility. "keeps a held wake's session when
… comes in after the probe" and "… while a new CLI turn's start is handled" cover the generation and
frames in flight. The session manager test "keeps an idle session that takes in work after its
probe" covers the race.

## Removal

Drop this patch once upstream lets a session go whose wake waits in the queue with nothing to show.

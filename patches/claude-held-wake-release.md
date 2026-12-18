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
native thread's buffer, and the roster tasks the buffer reports ended, when the thread has an
offered, unretired wake, no CLI turn runs after the buffer's last result, and every result in it
failed or was an empty task-notification result. A wake with real output, or a CLI turn still
running, keeps the session. The idle release then clears the dead process's roster. The adapter
test that replays tower's frames covers both the held wake and the running turn.

## Removal

Drop this patch once upstream lets a session go whose wake waits in the queue with nothing to show.

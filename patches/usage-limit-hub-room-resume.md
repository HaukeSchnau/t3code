# Usage limit hub room resume

## Why this patch exists

Claude Code threads reach Anthropic through a CLIProxyAPI account pool. When the pool answers with
a usage limit, upstream's `UsageLimitRecoveryWorker` arms auto-resume and can snooze the thread
until the reset time on the failure, often a day away. On 9 December 2026, 17 Opus threads slept
that way. One pool account then got its week back from a reset redeemed on claude.ai, and the usage
panel showed it at 100% left, but every thread kept sleeping until the old reset and had to be woken
by hand. Upstream resumes only when the reset time passes.

## Requirements

- An armed thread whose reset is still ahead resumes as soon as the hub that serves its provider
  instance reads room for its model. It gets the same continuation the reset would send.
- Room is positive evidence. At least one account the hub routes the model to was read successfully
  in the hub's latest refresh and after the failure, is available, and has every window that limits
  the model under 100%. An unread, throttled or unavailable account, or a reading from before the
  failure, proves nothing: the pool usually runs out between two polls, so the cached reading still
  shows room, and a failed or throttled read keeps its last good windows for display.
- An account that lists its models must list the thread's model, after known aliases resolve. The
  display's fallback to every account of the driver would let a Sonnet-only account wake an Opus
  thread.
- Only the server decides an early wake. The orchestrator reads the hub again under the thread lock,
  for the thread's current provider instance and model, so no client command and no stale sweep can
  skip the reset.
- Only a snooze the recovery set ends early. A snooze the user set holds, including one set before
  auto-resume armed.
- A failure gets at most one continuation, and no automatic one queues behind a moving thread. A
  queued one could not start after an aborted move, because the queue does not resume while the
  latest run is usage-limited, and it would hold the thread out of recovery for good. The
  continuation waits for the move to end instead, and so does one for an archived thread until it
  is unarchived. A thread that moved away waits too, so its recovery still runs if it moves back.
- The resume at the reset never runs as an early wake. If it reaches the orchestrator before the
  reset, because the clock stepped back between the sweep and the lock, it waits for the reset.
- A fresh hub reading re-runs the sweep instead of waiting for the old reset.
- One failure gets at most one early wake. If the pool still refuses and names a later reset, the new
  failure arms a new recovery, and only a reading taken after it can wake it again. If it names none,
  upstream retries after 2, 5 and 15 minutes and then stops. Room on the hub never shortens those
  waits: a stale pool cooldown would use them all up within minutes. schnau/fleet#259 makes the pool
  clear that cooldown itself.

## Implementation

- `hubPoolHasRoom` and `UsageLimitHubRoom` in `apps/server/src/usage/UsageLimitSources.ts` reuse
  upstream's hub matching: the hub whose origin is the instance's `auth.endpoint`, and `hubRoutes`
  with `windowLimitsModel` for the accounts and windows that serve the model.
- `getLimitRecoveryCandidates` in `apps/server/src/orchestration-v2/ProjectionStore.ts` also
  returns armed threads still waiting for their reset. `limitRecoveryEarlyResume`, next to
  upstream's `limitRecoveryCommand` in `apps/server/src/orchestration-v2/usageLimitRecovery.ts`,
  builds their continuation under a `limit-early:` command id, so a declined early wake leaves the
  `limit-resume:` one at the reset free to run. The command id also makes repeated sweeps a no-op
  once the early wake is accepted. `UsageLimitRecoveryWorker` asks `UsageLimitHubRoom` before it
  dispatches one, and re-runs its sweep on every hub reading.
- The orchestrator's continuation guard treats a continuation before the reset as an early wake. It
  asks `UsageLimitHubRoom` for room, lets the run end the snooze only when the recovery set it, and
  keeps the recovery request when it refuses, so the `limit-resume:` id at the reset still matches.
- A continuation that is still current but cannot start yet fails with
  `OrchestratorLimitContinuationDeferredError` and records no receipt, so its command id can start
  the recovery later. That covers a moving, moved or archived thread and a `limit-resume:` command
  before its reset. Command receipts stay on the source host, so a rejection recorded for a moved
  thread would stop the same id once the thread moves back. A receipt records only a continuation that started or is obsolete.
- Upstream gives a recovery a new request id when its continuation's receipt is replayed and the
  thread is still a candidate. The fork's candidates include threads before their reset, so the
  rotation waits for the reset; otherwise every sweep after a declined early wake would rotate it.
- `getLimitRecoveryCandidates` leaves out a moving or moved thread, so the sweep does not re-send
  its continuation every tick. The `thread.move-updated` event that ends the move, or that marks
  the thread `arrived` when it moves back, re-runs the sweep. Upstream's auto-settle check passes
  `includePendingResumes` and still sees such a thread's recovery.
- `autoArmLimitRecovery` arms without a snooze while a user snooze is active.

## Removal

Drop this when upstream resumes limited threads from a fresh hub or provider reading.

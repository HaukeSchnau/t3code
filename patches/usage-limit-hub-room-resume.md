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
- Room is positive evidence. At least one account the hub routes the model to was read after the
  failure, is available, and has every window that limits the model under 100%. An unread,
  throttled or unavailable account, or a reading from before the failure, proves nothing: the pool
  usually runs out between two polls, so the cached reading still shows room.
- Only a snooze the recovery set ends early. A snooze the user set holds.
- A fresh hub reading re-runs the sweep instead of waiting for the old reset.
- One failure gets at most one early wake. If the pool still refuses, the new failure arms a new
  recovery, and only a reading taken after it can wake it again, so a stale pool cooldown loops at
  the poll interval at worst. schnau/fleet#259 makes the pool clear that cooldown itself.

## Implementation

- `hubPoolHasRoom` and `UsageLimitHubRoom` in `apps/server/src/usage/UsageLimitSources.ts` reuse
  upstream's hub matching: the hub whose origin is the instance's `auth.endpoint`, and `hubRoutes`
  with `windowLimitsModel` for the accounts and windows that serve the model.
- `getLimitRecoveryCandidates` also returns armed threads still waiting for their reset. The
  worker's `limitRecoveryEarlyResume` builds their continuation under a `limit-early:` command id,
  so a declined early wake leaves the `limit-resume:` one at the reset free to run. The command id
  also makes repeated sweeps a no-op once the early wake is accepted.
- The continuation carries `usageLimitHubHasRoom`. The orchestrator's continuation guard then skips
  the reset-time check and lets the run end the snooze only when the recovery set it.

## Removal

Drop this when upstream resumes limited threads from a fresh hub or provider reading.

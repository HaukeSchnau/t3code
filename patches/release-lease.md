# Release lease and forced release restarts

## Requirement

A host installs a new T3 release only when the restart it needs cuts off no work
(patches/nix-flake-packaging.md). Two things went wrong with that:

- Hosts that run long agent turns, or have threads waiting on Hauke's answer, were almost never
  idle. On 1 Dec srv-2 had put off a release for 28 hours, and dev-hauke and tower had waited
  since the morning; on 2 Dec all three had logged dozens of put-offs in six hours. Nothing but a
  blind restart after a day ended the wait.
- The updater asks whether the server is idle and stops it a few seconds later. A message, a
  scheduled task or a placed thread that started in between was cut off, and a user's message the
  provider never accepted waited for **Resume** after the restart (fu-9198c868).

Hauke decided on 2 Dec (fu-263e788c): once a newer release has waited 6 hours, T3 restarts for it
although turns run, at a moment no turn runs a tool, and the cut turns go on through restart
continuations (patches/restart-queue-resume.md). Background waits the restart stops wake their
threads (patches/thread-waits.md). Below 6 hours the updater still waits for an idle server.

## Behavior

- **The lease.** `t3 status idle --drain` calls `POST /api/server/release-lease` (maintain scope).
  The server takes the lease before it reads its work, so whatever starts after the read waits for
  the restart:
  - The effect worker claims no `provider-turn.start`; starts wait in the outbox, and a Stop of a
    waiting start cancels it. Interrupts go on, and so does a steer or restart already on its way:
    holding it would lose the user's new prompt.
  - A send that would steer or restart a running turn queues behind the turn instead, and promoting
    a queued message to a steer is refused, so it stays queued. A steer that restarts the turn,
    and the stop cuts before the provider took the new prompt, can't be told from one that started,
    so recovery would lose it. The queued message runs once the restart continuation has carried the
    cut turn on (patches/restart-queue-resume.md). Every orchestrator command runs under
    `admitDispatch`, so a grant waits until a steer that read the lease before it has committed, and
    the check that follows sees its restart.
  - Placement reports the host as updating, so no placed thread starts here.
  - Claude's `PreToolUse` hook holds every tool call, a subagent's too, until the lease ends. The
    restart ends a held call before it ran. Claude Code records that as the user's rejection, with an
    order to stop and wait, so what T3 sends after the restart says that nobody
    rejected that call (`CUT_CALL_NOTE`).
  - A grant waits for turn-start claims in flight, so a worker that read the lease before the grant
    can't start a turn after the check.
  - A grant holds the lease from its first moment and then waits only for the claims and commands
    admitted before it. Admission never waits, so commands that nest or hold thread locks can't
    deadlock with a grant, and later arrivals, which read the lease, can't hold a grant off.

  A lease lives two minutes after its grant returns or its last renewal, so an updater that aborts
  frees the server on its own; a grant interrupted while it waits drops its lease. The stop ends it
  otherwise.

- **Below the restart time** the server keeps the lease only when it is idle; a busy server gives
  it back at once and wakes the effect worker, so a turn start held for that moment goes on. A start
  the worker claimed just before the lease shows as busy to the check, which reads after the lease.
- **Past the restart time** the server keeps the lease while turns run, and the CLI renews it every
  2 seconds until two reads in a row find no tool call running, or for at most 10 minutes. Then it
  exits 0 and the updater restarts T3. The second read catches a call that passed the hook just
  before the lease and reached the projection a moment later. The deploy's task timeout
  (`project.nix`, 15 minutes) leaves room for the wait.
  - The restart time is `T3CODE_RELEASE_RESTART_AFTER_HOURS`, host configuration fleet sets per
    host: a positive number of hours, fractions allowed for tests, 6 when unset or unreadable.
  - The wait starts when the host first put the release off. projects-sdk keeps that time across
    newer releases and passes it to the task as `PROJECT_RELEASE_DEFERRED_SINCE`; the idle action
    hands it to `--waiting-since`. Without it the server never forces a restart.
  - A running tool call is an open shell, file change, search or tool item of a running provider
    turn, which covers a native subagent's calls and a steered run's old attempt, or of a running
    or starting run. A call that waits for approval counts too, since the restart would close the
    approval, and so does a restart of a turn with a new prompt that the provider has not taken yet:
    recovery can't tell the new attempt never started, and the user's prompt would be lost. Calls the lease holds don't count, and neither do tools that only wait on other work
    (Claude's `Agent`, `Task`, `TaskOutput` and `AskUserQuestion`, and T3's `t3_thread_wait` and
    `delegate_task`): recovery wakes the turn for what they waited on.
  - Codex has no hook, so its turns keep starting tool calls; the 10 minutes bound that.
- **Questions don't hold a release.** For the lease, a turn whose only wait is its user's question
  does not make the server busy, when recovery keeps the question answerable by message: a question
  with text, in a thread a provider did not start as its own subagent, whose turn waits on no other
  request and runs no tool beside it, not even one that only waits. The answer starts the next turn. Plain `t3 status idle` still
  counts it, because tower's sleep check reads it, and a tower that slept could not take the
  answer.
- **After the restart.** The first thing shutdown does is record that a lease lives
  (`<stateDir>/release-lease-restart`), before anything the stop could cut short; the record says
  `forced` when the lease was granted past the restart time. Recovery reads the record in both
  passes and removes it once a startup has recovered. A user's message the provider never accepted
  is then sent again instead of waiting for **Resume**: the server held it on purpose. Prompts
  nobody typed start again after any restart, if they are still wanted
  (patches/restart-queue-resume.md). Upstream sends a user's message again too, but only a
  thread's first one, with `continueThreadsAfterServerUpdate` on, within five minutes of a clean
  shutdown; the lease's restart needs none of that. A thread that is snoozed, settled or archived
  still holds it. After a forced restart, startup recovery also stops the thread worlds the worldfs
  daemon's pending upgrade waits on, before the effect worker resumes any turn, so the daemon
  follows its release (patches/worldfs.md).

## Implementation

- `apps/server/src/status/ReleaseLease.ts`: the lease, the tool hold, the restart time and the
  restart record, which says whether the restart was forced. `server.ts` provides one for the server beside `ProviderInstallationGate`.
- `apps/server/src/status/http.ts`: the route. `IdleStatus.ts`: the question rule and
  `getRunningToolCalls`. `cli/status.ts`: `--waiting-since`, the forced wait, and the fallback to
  `drain` for an older running server.
- `EffectOutbox.ts`: `excludeTurnStarts` on `claimNext` and `nextClaimableAt`; `EffectWorker.ts`
  sets it while a lease lives, on the `turns` lane only, since no other lane claims a turn start. `placement/LocalPlacement.ts`: `updating` while a lease lives.
- `Adapters/ClaudeAdapter.ts`: `releaseLeasePreToolUse` in `makeClaudeQueryOptions`.
- `Orchestrator.ts`: `dispatchMessage` queues a steer or restart send while a lease lives,
  `dispatchQueuedMessagePromoteToSteer` refuses (a deferred steer then stays queued), and
  `dispatchWithReceiptEffect` runs every command under `ReleaseLease.admitDispatch`.
- `ProviderRuntimeRecoveryService.ts`: `leaseRestart` resends a user's unstarted message, and a
  forced one moves worldfs to its release (`followWorldfsRelease`).
  `serverRuntimeStartup.ts`: the shutdown finalizer records the lease first.
- `packages/contracts`: `ServerReleaseLease*` and the `releaseLease` endpoint.
- `flake.nix` (`idleAction`) and `project.nix` (`wait-for-idle` timeout).
- Tests: the "Fork: Release Lease" story in `apps/server/stories/SelectionRestart.story.ts` (a
  restart or steer queues behind the turn) and "Fork: Restart Under the Release Lease" in
  `RestartAndRecovery.story.ts` (recovery holds or sends again a message the restart cut, by the
  restart mark). `apps/server/testkit/ReleaseLeaseFixtures.ts` stands in for the updater's lease.

## Removal

Drop this if upstream gains release-aware restarts that wait for a tool boundary and resume cut
turns, or if the fork stops gating releases on an idle server.

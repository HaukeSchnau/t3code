# A failed run is resumed once, or lands in Needs you

## Requirement

A run that dies is never left unanswered. T3 resumes it once by itself when the failure was not the
turn's own, and otherwise, or when that resume fails too, the thread shows in Needs you with the
failure in one line and a one-tap continue. A delegated task's failure goes to its parent instead,
which decides whether to send it on. A run someone stopped (the user, the watchdog's force stop, a
parent's cancel), a usage limit and an overloaded Codex model stay with their own paths.

## Why upstream doesn't meet it

Upstream continues a turn only after a server restart. A failed run keeps its Failed status and
is not a need, so nothing answers it until the user writes. From 11 Nov to 11 Dec the fork
maintainer typed "Sorry for interrupting. Continue where you left off." 51 times, mostly right
after a run failed. 269 runs failed or were interrupted mid-thread, and in 103 the next run was
his message. 22 of his 41 lowest-rated threads ended on a run that died and that nothing answered.
On dev-hauke in that month, 30 runs died by signal, 21 by the OOM killer and 3 on a nonzero exit,
and every interrupted run (54) carried a Stop request.

## Implementation

`runEnding` in `apps/server/src/orchestration-v2/runEnding.ts` decides how a run ended, once, for
everything that acts on it: completed, stopped, recovering (usage limit, Codex overload), resumable,
or needs you. A failure is resumable when its producer marks it retryable, or when it is a transport
or unknown failure (process death, a dropped stream) that its producer did not mark not retryable,
and its thread is not a delegated task. A workspace that was never prepared is never resumable, also
when Git calls the failure temporary (upstream #68037 marks those retryable for its scheduler): a
resume would run in the project checkout. A run that already was T3's resume of a failed run needs
you, also when that resume failed before the provider took it. An interrupted run without a Stop
request needs you too. Force stop kills the process before it settles the run, so both of its paths
(the settle, and the interrupt when no provider turn exists yet) record the Stop on a run the killed
process already failed. A failed-run ask is refused for a run with a Stop, and on a thread settled,
archived or deleted since, so it never brings a settled thread back.

- `Orchestrator.answerFailedRun`, run from the terminal run reaction, writes a
  `provider-runtime.continue` effect with cause `run_failed`: under the restart continuation's id
  for a resumable run, or under `effect:failed-run:<run>@<end>` for a top-level run that needs you.
  A delegated task's failure is not resumed, so its parent never gets a result that a queued resume
  would contradict; a restart's start retry still keeps its task open
  (patches/restart-continuation-settlement.md). It replaces the start retry for continuations the
  provider never took, which it carries on with their cause and crash budget. Every failed source
  goes through `runEnding`, whichever effect woke it, so only a restart's continuation starts again.
  A failed wake for a delegated result gets neither while its results are pending or claimed again:
  upstream delivers them in another wake, with its own backoff, and only the last failure is answered.
- A process exit records the background work it cut on the run, as before, but wakes the run only
  when its turn already ended. A live turn ends from that exit: a failure is answered above, and a
  completion is woken by `Orchestrator.wakeCutWork`, which runs on the completion and on the
  note, whichever lands second. Before, a wake written for a live turn found it running and did
  nothing, and took the id the failure's answer needs.
- `RestartContinuation.continueFailedRun` reads the ending again and does nothing once a later run
  started, someone stopped the run, a request waits, or the thread was archived, deleted or
  settled. It resumes with `failedRunContinuationText`, which names the failure and asks the agent
  to check what finished, when the thread is not snoozed, its provider is the run's and
  `continueThreadsAfterServerUpdate` is on, inside the restart chain's cap. Only a resume that
  started counts: the message command rechecks the thread, a snooze included, and accepts a
  resume it no longer allows without starting it, which then raises the ask unless the thread was
  answered or put away since. That recheck is upstream's `restartContinuationBlockReason`, told that
  a failed run's turn has ended, or it would refuse every resume of one. A maintenance command
  such as `/compact` is not resumed; the user's gets the ask. Otherwise it raises the
  run's `turn_end` ask with `failedRun`: an older client reads it as an ordinary question. A run
  whose workspace never prepared gets no continue option, since a reply would run in the project
  checkout; the thread's Retry prepares it.
- The ask decider raises one ask per failure, not once the user wrote after it, keeps one failure
  open per thread (also when a queued reply that answered an older one is cancelled), and gives way
  to the run's lost question (patches/needs-you.md). A run that started after the failure and
  completed ends the ask (`withdrawFailedRunAsks`), unless it was maintenance such as idle
  compaction.
- Failure alerts (`NeedsYouNotifications`) skip a resumable failure, so a resume makes no sound;
  the ask alerts in its place, as a lost question's does (`askReplacedFailure`).
- Producers say what is transient: provider-core reports a provider process that exited (ACP,
  Codex app server) as a transport failure with Claude's process codes; Claude's adapter marks a
  turn that ended on repeated API errors, a 499 or a 5xx retryable; turn start marks a session that
  failed to open, other than for a missing workspace or sign-in, and a provider thread that failed
  to load retryable. `makeProviderFailure` keeps what only the user can fix not retryable whatever
  the stage says: a sign-in, and a model the agent rejected (ACP, Grok Build). A failed run's
  resume carries its own text, so Codex gets it as a prompt (`isRestartNoteContinuation`).

`runEnding.test.ts` holds the outcome table, `apps/server/stories/RunEndings.story.ts` the resume,
the ask and Force stop losing the race to the failure, `ThreadAskDecider.test.ts` the ask's
lifetime, and `runtimeLayer.test.ts` the threads put away before a resume or an ask. The exit
during a live turn has no test: upstream's Story testing (#53201) pruned the session manager case it
extended, and stories cannot fail a provider's event stream yet.
`evals/mcp-tool-use/cases/run-endings.ndjson` checks that an agent resumed after its process died
mid-script checks what finished before running a non-idempotent script again.

## Removal

Delete this once upstream resumes runs that die for reasons outside the turn and shows the rest as
needs. A single run supervisor (follow-up fu-5c1793a6) would own `runEnding` and the effects above,
and close three known gaps: a server exit between a run's failure and its answer leaves the failure
unanswered; work a process exit cut is recorded by the session's release, which can land after a
failed run's resume was written without it, and later turns then count that note as delivered;
and another reaction can report a delegated child to its parent before a restart's start retry is
queued, as before this change.

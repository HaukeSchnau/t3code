# A thread whose restart continuation waits doesn't settle

## Requirement

A T3 restart must not end running agents' work. A turn a restart cut goes on in a restart
continuation, and that holds for a task another environment delegated here as for any thread.

## Why upstream doesn't meet it

A restart cancels the cut run and records its continuation as a `provider-runtime.continue`
effect, which the effect worker runs a few seconds after startup. The settlement sweep reads that
cancelled run as finished work. A task delegated from a linked environment settles once its own
work is done (#42210), so the sweep settled such threads in that window, during the shutdown or
right after startup. The continuation then found them settled and didn't start, and the parent in
the other environment saw the task end cancelled.

On 11 Dec on dev-hauke, a release restart at 16:13 cut 14 tasks delegated from srv-2. The sweep
settled 8 of them during the shutdown and the other 6 right after startup, each before its
continuation ran, so none went on. At 09:03 only 2 of 12 went on. Which ran first was timing, and
at 00:56 every task went on.

## Implementation

`getSettlementCandidates` in `apps/server/src/orchestration-v2/ProjectionStore.ts` leaves out a
thread with a pending or running `provider-runtime.continue` effect, as it leaves out one with an
active run. Once the continuation has started a run, that run keeps the thread; once it declined,
the effect has succeeded and the thread settles as before. A continuation that hangs, or waits
behind another effect of its thread, keeps the thread out of settlement until it ends; the effect
worker sets it no time limit. The next startup requeues it as pending, so one that hangs every
time keeps its thread out across restarts.
`RestartDelegatedRuns.test.ts` restarts the server while three delegated tasks run and checks
that each goes on in a new run and none settles.

## Removal

Delete this once upstream's settlement leaves out threads that wait for a restart continuation.

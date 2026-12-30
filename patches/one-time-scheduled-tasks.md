# Scheduled task failure tracking

Upstream scheduled tasks report a run as succeeded once its thread is launched and tell nobody when
runs fail. An agent asked to check one upcoming run scheduled a daily task that launched a new
thread each day. Every run failed during workspace preparation, the task still showed `succeeded`,
and the agent that created it never heard about it, so it failed for a week.

Upstream now ships one-time tasks (`{type: "once", runAt}`, #28104), so the fork's own `once`
trigger is gone. This patch still counts preparation failures as failed runs, pauses a task after
repeated failures, and tells the agent thread that created a task when its runs fail.

## Requirements

- Fork builds stored one-time tasks as `{type: "once", at}`. Fork migration 109 rewrites them to
  upstream's `runAt`, so they still decode. A finished one-time task follows upstream: it stays
  enabled with no next run until its turn completes, and then upstream removes it.
- A run that launches a new thread is recorded as succeeded at launch, because due tasks run one
  at a time and preparation can take minutes. `ThreadLaunchInput.preparation` is a `Deferred` that
  `ThreadLaunchService` completes when the background preparation ends. The scheduler watches it in
  its own scope. A cancelled preparation fails it too, and so does a launch whose run was
  interrupted or cancelled before preparation was scheduled, which would otherwise count as set
  up. A replayed launch (its message was already accepted) still succeeds, since it finds the run
  stopped even when the user stopped it long after setup finished; only the call that created the
  run reports setup as cancelled. A preparation that ends after a later run
  started still updates the failure count, so the count follows the order preparations end in. It
  rewrites the run's record to failed only while that run is the latest. A task deleted and
  recreated under the same id ignores the old task's preparations. Preparation that resumes after
  a server restart has no `Deferred`, so its outcome is not recorded.
- Upstream prepares a used one-time task's workspace again when Git calls the failure temporary
  (#68037). The run's outcome watch and the fork's `recordPreparation` record the same failure in
  either order, so `preparation` carries whether it is `retryable`, and whichever writes first sets
  the retry through `preparationRetryAt`. The failure still counts once and still tells the creator,
  with the time of the next try. The retries themselves have no `Deferred`, so they are not counted.
- `scheduled_tasks.consecutive_failures` (fork migration 99) counts failed runs. A launch or send
  failure, or a failed preparation, adds one; a bound run's send or a launched run's finished
  preparation resets it. At `SCHEDULED_TASK_MAX_CONSECUTIVE_FAILURES` (3) the task pauses with its
  last error kept. Resuming it, from Settings or `schedule_task`, resets the count. Settings shows
  "Paused after 3 failed runs in a row", and MCP task summaries carry `lastRunError` and
  `consecutiveFailures`.
- `scheduled_tasks.creator_thread_id` (fork migration 99) records the thread whose agent created
  the task through `schedule_task`; edits keep it. Each failed run queues a `system` notification
  into that thread with the error, the failure count, whether the task is paused, and how to fix
  it with `schedule_task` or `delete_scheduled_task`; a one-time task with no run left gets a new
  `runAt` instead of a resume. The notice is skipped when the creator is the
  task's bound thread, when that thread is deleted or archived, and for tasks created in Settings.

## Upstream hooks

- `apps/server/src/persistence/Migrations.ts` registers migrations 99 and 109.
- `apps/server/src/orchestration-v2/ThreadLaunchService.ts` completes `preparation` in
  `schedulePreparation`, and at the end of `launch` when it schedules nothing.
- `ScheduledTaskService.ts` records a run in upstream's transaction and wakes the creator and the
  preparation watch only after it commits, so no dispatch waits on SQLite's writer lock.

Remove this when upstream reports workspace preparation failures back to the task and its
creator. Keep migrations 99 and 109 in the registry
when removing the code.

# Scheduled runs survive usage limits

## Why this patch exists

Upstream's `UsageLimitRecoveryWorker` resumes a thread whose latest run stopped on a usage limit, and
that covers most scheduled runs. Of the 36 scheduled runs that hit the shared Claude pool's limit
between 1 and 25 December 2026, two were lost for a reason this patch removes: a reminder whose thread
was settled seconds after the failure, and a one-time task in a thread with an open question. The task
list showed every limited run as failed, also those that went on later, and no agent was told that it
went on hours late.

## Requirements

- Settling a thread cancels its resume, but a schedule keeps firing into a settled thread. So a
  scheduled run's resume survives settling: `limitRecovery.scheduledAt` marks it. It has no snooze
  there, and web and phones offer to cancel it. Pausing or deleting the task doesn't touch a run that already started, as upstream.
- A pending request holds a recovery only when a turn waits on it (`responseCapability` is not
  `message`). A thread with an open question or ask is not snoozed, because the snooze would hide it.
  Both hold for every thread, scheduled or not.
- The resume continues the limited run's own session, which a fresh-session schedule may have started,
  and its text says when the scheduled run started. It names no current time, because a command that is
  sent again must stay the same.
- The task list promises a resume only while there is one. A limited run reads as failed, and as
  waiting only while `getLimitResumeAt` finds its thread armed for this very run, through the query the
  recovery itself acts on, and its provider switched on. `scheduled_tasks.last_run_limited_until` (fork migration 223) holds that
  time for the clients. The outcome watch derives everything else from the thread's runs, so it goes on
  after a restart and ends a one-time task with the run that resumed it.

## Known gaps

- The recovery resumes only a thread's latest run. Of several prompts that hit the limit in one
  thread, only the last one goes on; the others stay failed.
- When the server stops between a dispatch and the write of its outcome columns, nobody follows that
  run. It still resumes, but its task stays failed.

- Four rare cases end as upstream, with the task failed. Not resumed, once the thread is settled: a
  prompt that joined a running turn or whose run a restart continued, and a resume the user armed by
  hand. Resumed, but not followed: a restart after the reset while the user's own snooze holds the
  thread, and a restart while the resume starts.

A record per scheduled run would close them. It was designed and turned down on 26 December 2026,
because one lost run a month doesn't pay for a table in upstream's core.

## Removal

Drop this when upstream resumes scheduled runs in settled threads and threads with open questions,
and shows them as waiting.

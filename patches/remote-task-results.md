# A parent hears everything its child on another machine reports

## Requirement

A thread that hands work to a linked machine learns what the child there does, once each:

- The task stays open while the child works or waits, and ends with its last answer.
- A question or an approval the child is blocked on wakes the parent.
- A machine that keeps refusing the follower's requests fails the task instead of leaving it open.

A result never arrives twice: every wake makes the parent read its whole context again.

## Why upstream doesn't meet it

Upstream follows the child with `t3_thread_wait` until its delegated and background work settled.
Between 15 and 24 December 2026 that lost results in these ways:

- **Watches.** The wait read the background work of provider threads, where `t3_watch` and pull
  request watches never appear. A child that ended its turn to wait for CI was reported as done.
- **Answers a watch woke.** The wait took a run that a monitor woke for a mere acknowledgement, and
  returned the answer before it. On 19 December a child's closing report was lost that way.
- **Messages while the task was open.** The wait leaves out runs other messages start, and only a
  message to a finished child became a task, so 31 messages had an answer nobody reported.
- **A message steered into a wake** made the wait leave out that whole run.
- **Approvals** were not reported, only questions.
- **Refusals.** An `invalid_request` was retried for as long as the link existed. On 26 November an
  older build refused `afterPosition: -1`, and three followers were stuck for days.

## Implementation

- `ThreadManagementService.waitForThread` counts the watches `threadWatchTasks` calls awaited, by the
  rules the thread list uses: a `t3_watch` always, a pull request's while its checks run. A watch
  records no run, so it belongs to the last run that had started when it opened, or for a pull
  request when the agent last pushed, reran checks or watched again (`heldSince`), and so does its
  wake. A queued wake that upstream moves to a watch turned off and on again belongs to the run that
  turned it on. A follow-up is therefore neither held nor answered by another task's watch.
- `watchOwners.ts` holds that rule. `Orchestrator.withOpenWatches` applies it to a child on the same
  machine, so its task stays open for its watches too. A delegated child's `t3_watch` without a
  deadline gets one of 4 hours, or a forgotten one would hold the parent for good.
- `RemoteDelegation.followUp` records a task for each run a message starts on a thread of one of the
  parent's tasks, open or finished.
- `RemoteDelegation.follow` gives up after the same refusal `FOLLOW_MAX_REFUSALS` times in a row. Only
  an answer that rejects the request counts. A machine that is off, restarting or updating gives no
  answer or an internal error, and either starts the count again.
- `pendingApprovalRequestIds` names the approvals among `pendingQuestionRequestIds`. An older parent
  ignores it and reports an approval as a question, once.

Everything the child's side decides works with an older parent, and an older child behaves as before.

## Not covered

- A child that sends its report with `t3_thread_send` and then ends its turn with the same news wakes
  the parent twice. Of 72 such pairs on 23 and 24 December 2026, no final report was contained in the
  sent message and their shared words ranged from 7 to 86 percent, so no cheap check tells a repeat
  from a result that is new.
- A run that somebody other than the parent starts on a finished child, and what follows from it.
  Upstream reports those for a child on the same machine.

## Removal

Drop each part when upstream's wait counts watches, its follow-ups cover open tasks, and its follower
ends on a repeated refusal.

import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2LimitRecovery,
  type RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";

// Events that can make a thread a candidate or change its command; streaming items cannot.
export const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

type ProjectionLimitRecoveryCandidate = ProjectionStore.ProjectionLimitRecoveryCandidate;

export function limitRecoveryCommand(
  thread: ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    (thread.settledOverride === "settled" && thread.scheduledAt === undefined) ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <=
      DateTime.toEpochMillis(
        thread.latestRunCompletedAt ?? thread.latestRunRequestedAt ?? thread.updatedAt,
      )
  )
    return null;
  // The recovery's snooze hides the thread and silences its alerts.
  const snoozes =
    snooze &&
    resetMs > nowMs &&
    thread.settledOverride !== "settled" &&
    thread.openQuestion !== true;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    // A per-thread resume of the run a refused continuation retries still applies.
    const resumes =
      autoResume ||
      (recovery?.autoResume === true && recovery.runId === thread.refusedContinuationOfRunId);
    if (!resumes && !snoozes) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume: resumes,
        snooze: snoozes,
        ...(thread.scheduledAt === undefined ? {} : { scheduledAt: thread.scheduledAt }),
      },
    };
  }
  if (
    !recovery.autoResume ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  return continuation(thread, thread.latestRunId, recovery, "limit-resume", identity);
}

/**
 * The continuation for an armed thread still waiting for its reset, sent once its hub reads room.
 * Its own command id lets a declined early wake leave the resume at the reset to happen.
 * A refused continuation waits out its few spaced retries: the hub showed room for that one too.
 */
export function limitRecoveryEarlyResume(
  thread: ProjectionLimitRecoveryCandidate,
  nowMs: number,
): OrchestrationV2Command | null {
  const recovery = thread.limitRecovery;
  const resetMs = Date.parse(thread.usageLimitResetAt ?? "");
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    thread.archivedAt !== null ||
    (thread.settledOverride === "settled" && thread.scheduledAt === undefined) ||
    thread.pendingRuntimeRequest !== null ||
    thread.refusedContinuationOfRunId !== undefined ||
    !recovery?.autoResume ||
    recovery.runId !== thread.latestRunId ||
    recovery.resetAt !== thread.usageLimitResetAt ||
    !(resetMs > nowMs)
  )
    return null;
  const snoozedMs =
    thread.snoozedUntil == null ? null : DateTime.toEpochMillis(thread.snoozedUntil);
  if (
    snoozedMs !== null &&
    snoozedMs > nowMs &&
    !(recovery.snooze === true && snoozedMs === resetMs)
  )
    return null;
  return continuation(
    thread,
    thread.latestRunId,
    recovery,
    "limit-early",
    `${thread.id}:${thread.latestRunId}:${resetMs}`,
  );
}

/**
 * An agent that promised something for 20:00 must know that it goes on the next day. The text names
 * no current time: a command sent again under its id has to stay the same.
 */
function resumeText(scheduledAt: string | undefined): string {
  if (scheduledAt === undefined) return "Continue where you left off.";
  const startedAt = DateTime.formatIsoZoned(
    DateTime.setZone(DateTime.makeUnsafe(scheduledAt), DateTime.zoneMakeLocal()),
  );
  return [
    "Continue where you left off.",
    "",
    `This is a scheduled run. It started at ${startedAt}, the provider's usage limit stopped it, and it can go on only now. Don't repeat steps that are already done. Check the current time first. If this makes the work late, do what still makes sense, and say in your answer that it is late and since when.`,
  ].join("\n");
}

function continuation(
  thread: Pick<ProjectionLimitRecoveryCandidate, "id" | "scheduledAt">,
  runId: RunId,
  recovery: OrchestrationV2LimitRecovery,
  prefix: "limit-resume" | "limit-early",
  identity: string,
): OrchestrationV2Command {
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`${prefix}:${deliveryIdentity}`),
    messageId: MessageId.make(`${prefix}:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: runId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    ...(prefix === "limit-early" ? { usageLimitHubHasRoom: true } : {}),
    text: resumeText(thread.scheduledAt),
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

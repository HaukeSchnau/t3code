import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { type OrchestrationV2LimitRecovery } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";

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
    thread.settledOverride === "settled" ||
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
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    // A per-thread resume of the run a refused continuation retries still applies.
    const resumes =
      autoResume ||
      (recovery?.autoResume === true && recovery.runId === thread.refusedContinuationOfRunId);
    if (!resumes && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume: resumes,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (
    !recovery.autoResume ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  return continuation(thread.id, thread.latestRunId, recovery, "limit-resume", identity);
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
    thread.settledOverride === "settled" ||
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
    thread.id,
    thread.latestRunId,
    recovery,
    "limit-early",
    `${thread.id}:${thread.latestRunId}:${resetMs}`,
  );
}

function continuation(
  threadId: ThreadId,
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
    threadId,
    usageLimitContinuationOfRunId: runId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    ...(prefix === "limit-early" ? { usageLimitHubHasRoom: true } : {}),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

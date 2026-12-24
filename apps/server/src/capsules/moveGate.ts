import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";

export type GateRecords = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "runtimeRequests" | "providerThreads" | "subagents"
>;

const ACTIVE = new Set(["preparing", "starting", "running", "waiting"]);
const UNFINISHED_SUBAGENT = new Set(["pending", "running", "waiting"]);

// A run still waiting for room on this host never started.
const activeRun = (records: GateRecords) => {
  const waitingForRoom = records.thread.placement?.waitingSince != null;
  return records.runs.find(
    (run) => ACTIVE.has(run.status) && !(run.status === "preparing" && waitingForRoom),
  );
};
const waitsForLiveApproval = (records: GateRecords) =>
  records.runtimeRequests.some(
    (request) => request.status === "pending" && request.responseCapability.type === "live",
  );
const backgroundTasks = (records: GateRecords) =>
  records.providerThreads.flatMap((thread) => thread.pendingBackgroundTasks ?? []);
const unfinishedNative = (records: GateRecords) =>
  records.subagents.filter(
    (subagent) => subagent.origin === "provider_native" && UNFINISHED_SUBAGENT.has(subagent.status),
  );

/**
 * Whether the thread runs work in its world now: a move, a turn, an approval only its running
 * agent can take, background work or a subagent. Unlike `moveBlocker`, rules about where a thread
 * may go don't count, so a finished delegated task's world is as idle as any other.
 */
export function threadRunsWork(records: GateRecords): boolean {
  return (
    records.thread.move?.state === "moving" ||
    activeRun(records) !== undefined ||
    waitsForLiveApproval(records) ||
    backgroundTasks(records).length > 0 ||
    unfinishedNative(records).length > 0
  );
}

/** Native agy sessions live on this host, outside the files a world capsule carries. */
export function transferBlocker(records: GateRecords): string | undefined {
  return records.providerThreads.some(
    (thread) =>
      thread.nativeThreadRef != null &&
      (thread.nativeThreadRef.driver ?? thread.driver) === "antigravity",
  )
    ? "its Antigravity session is stored on this host"
    : undefined;
}

/**
 * Why the thread can't be packed on its own host, or undefined when it can: something runs or waits
 * in it that would end with its processes. The rules about leaving the host don't count. A delegated
 * task's thread still reports to its parent through this store, and an Antigravity session stays in
 * the profile outside the world.
 */
export function shelveBlocker(records: GateRecords, ownMoveId?: string): string | undefined {
  const move = records.thread.move;
  if (move?.state === "moving" && move.moveId !== ownMoveId) return "it is already moving";
  if (move?.state === "moved") return "it moved to another host";
  if (move?.state === "shelved") return "it is shelved until its next message";
  if (records.thread.deletedAt !== null) return "it is deleted";
  if (activeRun(records) !== undefined) return "a turn is running";
  if (waitsForLiveApproval(records)) {
    return "it waits for an approval only the running agent can take";
  }
  const background = backgroundTasks(records);
  if (background.length > 0) {
    return `background work is running (${background
      .slice(0, 3)
      .map((task) => task.description ?? task.kind)
      .join(", ")})`;
  }
  if (
    records.subagents.some(
      (subagent) => subagent.origin === "app_owned" && UNFINISHED_SUBAGENT.has(subagent.status),
    )
  ) {
    return "a task it delegated is still running";
  }
  const native = unfinishedNative(records);
  if (native.length > 0) {
    return native.some((subagent) => subagent.workflow !== undefined)
      ? "a workflow is running"
      : "a subagent is running";
  }
  return undefined;
}

/**
 * Why the thread can't stop for a move now, or undefined when it can: only between turns, with
 * nothing running inside its provider that would die with the process (patches/capsules.md). A run
 * still waiting for room on this host never started, so it moves.
 */
export function moveBlocker(
  records: GateRecords,
  /** The move asking, which its own `moving` state must not block. */
  ownMoveId?: string,
  /**
   * All threads moving atomically together with this Task World. A finished delegated or subagent
   * thread whose parent is in this set moves alongside its parent instead of blocking the group.
   */
  coMovingThreadIds?: ReadonlySet<string>,
): string | undefined {
  const blocked = shelveBlocker(records, ownMoveId);
  if (blocked !== undefined) return blocked;
  // Completions of delegated tasks are delivered within one host's store today, so neither side
  // of a delegation moves until following a moved thread exists (decision 6).
  const { delegatedFrom, lineage, workflowRun } = records.thread;
  const isSubagent = lineage.relationshipToParent === "subagent";
  const coMoves = (parentId: string | null) =>
    parentId !== null && coMovingThreadIds?.has(parentId) === true;
  if (
    workflowRun !== undefined ||
    (delegatedFrom !== undefined && !coMoves(delegatedFrom.threadId)) ||
    (isSubagent && !coMoves(lineage.parentThreadId))
  ) {
    return "it is a delegated task or workflow step, which stays with the thread that started it";
  }
  return undefined;
}

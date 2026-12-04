import type { OrchestrationV2ThreadProjection, ThreadMove } from "@t3tools/contracts";

const SETTLE_MS = 10 * 60_000;

/**
 * Whether a full host leaves the thread where it is at turn start: one that just arrived stays,
 * so two full hosts never pass it back and forth, and one whose move just failed stays, so a host
 * that can't move threads yet isn't tried again at every message.
 */
export function moveSettling(move: ThreadMove | undefined, nowMs: number): boolean {
  if (move?.state !== "arrived" && move?.state !== "failed") return false;
  return nowMs - Date.parse(move.at) < SETTLE_MS;
}

type GateRecords = Pick<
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

/**
 * Why the thread can't stop for a move or a shelve now, or undefined when it can: only between
 * turns, with nothing running inside its provider that would die with the process
 * (patches/capsules.md). A run still waiting for room on this host never started, so it moves.
 */
export function moveBlocker(
  records: GateRecords,
  /** The move asking, which its own `moving` state must not block. */
  ownMoveId?: string,
): string | undefined {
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
  // Completions of delegated tasks are delivered within one host's store today, so neither side
  // of an unfinished delegation moves until following a moved thread exists (decision 6).
  if (
    records.subagents.some(
      (subagent) => subagent.origin === "app_owned" && UNFINISHED_SUBAGENT.has(subagent.status),
    )
  ) {
    return "a task it delegated is still running";
  }
  if (
    records.thread.lineage.relationshipToParent === "subagent" ||
    records.thread.delegatedFrom !== undefined ||
    records.thread.workflowRun !== undefined
  ) {
    return "it is a delegated task or workflow step, which stays with the thread that started it";
  }
  const native = unfinishedNative(records);
  if (native.length > 0) {
    return native.some((subagent) => subagent.workflow !== undefined)
      ? "a workflow is running"
      : "a subagent is running";
  }
  return undefined;
}

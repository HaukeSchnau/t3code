import type { OrchestrationV2ThreadProjection, PlacementReport } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { WaitingTurnStart } from "../orchestration-v2/EffectOutbox.ts";
import { cancelledBeforeStart, neverStarted } from "../orchestration-v2/RestartBackgroundNote.ts";
import type { AgentWatchRecord } from "../orchestration-v2/watchOwners.ts";

export type GateRecords = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "runtimeRequests" | "providerThreads" | "subagents"
> & {
  /** Its `t3_watch` watches, which run on this host. */
  readonly agentWatches?: ReadonlyArray<AgentWatchRecord>;
};

type UnclaimedStarts = ReadonlyArray<Pick<WaitingTurnStart, "runId" | "holdsWake" | "reportsWait">>;

const ACTIVE = new Set(["preparing", "starting", "running", "waiting"]);
const UNFINISHED_SUBAGENT = new Set(["pending", "running", "waiting"]);

/**
 * Whether the run can go back to the queue and start on another host: no provider saw its prompt,
 * and it continues no turn cut off here.
 */
export const canStartElsewhere = (run: GateRecords["runs"][number]) =>
  run.status === "starting" && neverStarted(run) && run.usageLimitContinuationOfRunId === undefined;

// A run still waiting for room on this host never started.
const activeRun = (records: GateRecords, unclaimedRunIds?: ReadonlySet<string>) => {
  const waitingForRoom = records.thread.placement?.waitingSince != null;
  return records.runs.find(
    (run) =>
      ACTIVE.has(run.status) &&
      !(run.status === "preparing" && waitingForRoom) &&
      !(unclaimedRunIds?.has(run.id) === true && canStartElsewhere(run)),
  );
};
/**
 * Whether Stop holds a message in the queue. A moving thread holds new messages too, but those came
 * after its last turn ended, and Stop holds only what was queued before that.
 */
export const queueHeldByUser = (runs: GateRecords["runs"]): boolean => {
  const lastEnd = Math.max(
    ...runs.map((run) =>
      // A message the user took out of the queue ended no turn.
      run.completedAt === null || cancelledBeforeStart(run)
        ? -Infinity
        : DateTime.toEpochMillis(run.completedAt),
    ),
  );
  return runs.some(
    (run) =>
      run.status === "queued" &&
      run.queueHeld === true &&
      DateTime.toEpochMillis(run.requestedAt) <= lastEnd,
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
    unfinishedNative(records).length > 0 ||
    records.agentWatches?.some((watch) => watch.open && watch.command !== null) === true
  );
}

/** Why a host that reports this takes no thread of that world, or null when it does. */
export function moveTargetNote(
  report: Pick<PlacementReport, "platform" | "capsules" | "updating" | "keepsRoomForArrivals"> & {
    readonly worlds: ReadonlyArray<string>;
  },
  world: { readonly kind: "task" | "worldfs"; readonly id: string } | undefined,
  forWaitingTurn = false,
): string | null {
  if (report.capsules !== true) return "runs a T3 that can't take moved threads";
  // It would accept the turn, give the room away meanwhile, and leave the turn waiting there.
  if (forWaitingTurn && report.keepsRoomForArrivals !== true) {
    return "runs a T3 that keeps no room for a turn on its way";
  }
  if (world?.kind === "worldfs" && report.platform !== "linux") {
    return "can't run legacy worldfs threads";
  }
  if (world !== undefined && !report.worlds.includes(world.id)) {
    return `doesn't serve the ${world.id} world`;
  }
  return report.updating === true ? "is updating" : null;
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
export function shelveBlocker(
  records: GateRecords,
  ownMoveId?: string,
  /** What only a move passes: turns no worker started on, which it takes along. */
  unclaimedStarts?: UnclaimedStarts,
): string | undefined {
  const move = records.thread.move;
  if (move?.state === "moving" && move.moveId !== ownMoveId) return "it is already moving";
  if (move?.state === "moved") return "it moved to another host";
  if (move?.state === "shelved") return "it is shelved until its next message";
  if (records.thread.deletedAt !== null) return "it is deleted";
  // The move stops the process, and the wake's run would find nothing to take in on the new host.
  if (unclaimedStarts?.some((start) => start.holdsWake)) {
    return "its agent holds output that no turn has shown yet";
  }
  // A report that a task waits can outlast that task, and means nothing on another host.
  const unclaimedRunIds = new Set<string>(
    unclaimedStarts?.flatMap((start) => (start.reportsWait ? [] : [start.runId])),
  );
  if (activeRun(records, unclaimedRunIds) !== undefined) return "a turn is running";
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
  // Its command runs again and again in the world, with no process to see in between, and the new
  // host would run it from its start. A watched thread is one of this host.
  const watch = records.agentWatches?.find(({ open }) => open);
  if (watch !== undefined) {
    return `it waits on a watch (${watch.label ?? watch.command ?? "another thread"})`;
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
  /** Starts no worker claimed, whose runs a move takes along; a shelve can't. */
  unclaimedStarts?: UnclaimedStarts,
): string | undefined {
  const blocked = shelveBlocker(records, ownMoveId, unclaimedStarts);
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

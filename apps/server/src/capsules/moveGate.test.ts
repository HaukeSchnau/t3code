import { describe, expect, it } from "@effect/vitest";
import { RunId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  moveBlocker,
  moveTargetNote,
  queueHeldByUser,
  shelveBlocker,
  threadRunsWork,
  transferBlocker,
} from "./moveGate.ts";

type Records = Parameters<typeof moveBlocker>[0];

const thread = {
  deletedAt: null,
  lineage: { parentThreadId: null, relationshipToParent: null },
};

const records = (overrides: Record<string, unknown> = {}) =>
  ({
    thread,
    runs: [{ status: "completed" }],
    runtimeRequests: [],
    providerThreads: [{ pendingBackgroundTasks: [] }],
    subagents: [],
    ...overrides,
  }) as unknown as Records;

describe("moveBlocker", () => {
  it("keeps a native Antigravity session on its host without blocking a local shelf", () => {
    const current = records({
      providerThreads: [{ driver: "antigravity", nativeThreadRef: { nativeId: "s" } }],
    });
    expect(transferBlocker(current)).toMatch(/Antigravity/);
    expect(moveBlocker(current)).toBeUndefined();
    expect(
      transferBlocker(records({ providerThreads: [{ driver: "antigravity" }] })),
    ).toBeUndefined();
  });

  it("lets a thread between turns move", () => {
    expect(moveBlocker(records())).toBeUndefined();
  });

  it("lets a run that only waits for room move, since it never started", () => {
    expect(
      moveBlocker(
        records({
          thread: { ...thread, placement: { waitingSince: "2026-12-02T00:00:00.000Z" } },
          runs: [{ status: "preparing" }],
        }),
      ),
    ).toBeUndefined();
  });

  it("moves with a turn that waits for room, but not with one that runs or can't start over", () => {
    const waiting = (run: Record<string, unknown> = {}) =>
      records({
        thread: { ...thread, roomWait: { runId: "r2", reason: "has 0.2 GiB free for agents" } },
        runs: [
          { id: "r1", status: "completed" },
          { id: "r2", status: "starting", startedAt: null, ...run },
        ],
      });
    const start = { runId: RunId.make("r2"), holdsWake: false, reportsWait: false };
    const unclaimed = [start];
    expect(moveBlocker(waiting(), undefined, undefined, unclaimed)).toBeUndefined();
    // A worker claimed the start since the thread last showed its wait.
    expect(moveBlocker(waiting(), undefined, undefined, [])).toBe("a turn is running");
    // A shelve, which leaves the turn here, asks without the unclaimed starts.
    expect(shelveBlocker(waiting())).toBe("a turn is running");
    expect(moveBlocker(waiting())).toBe("a turn is running");
    // It carries on a turn that a restart cut off here.
    expect(
      moveBlocker(waiting({ restartContinuationOfRunId: "r1" }), undefined, undefined, unclaimed),
    ).toBe("a turn is running");
    // The process the move stops holds what this turn, or one behind it, takes in.
    expect(moveBlocker(waiting(), undefined, undefined, [{ ...start, holdsWake: true }])).toBe(
      "its agent holds output that no turn has shown yet",
    );
    // The turn reports that a delegated task waits for room, so the task is still open.
    const { subagents } = records({ subagents: [{ origin: "app_owned", status: "running" }] });
    expect(moveBlocker({ ...waiting(), subagents }, undefined, undefined, unclaimed)).toBe(
      "a task it delegated is still running",
    );
    // The task can end before its report starts.
    expect(moveBlocker(waiting(), undefined, undefined, [{ ...start, reportsWait: true }])).toBe(
      "a turn is running",
    );
  });

  it("holds a thread back while its turn runs or a live approval waits", () => {
    expect(moveBlocker(records({ runs: [{ status: "running" }] }))).toBe("a turn is running");
    expect(
      moveBlocker(
        records({
          runtimeRequests: [{ status: "pending", responseCapability: { type: "live" } }],
        }),
      ),
    ).toMatch(/approval/);
  });

  it("moves with a question that a message answers", () => {
    expect(
      moveBlocker(
        records({
          runtimeRequests: [{ status: "pending", responseCapability: { type: "message" } }],
        }),
      ),
    ).toBeUndefined();
  });

  it("holds a thread back while work runs inside its provider (fu-13ec0516)", () => {
    expect(
      moveBlocker(
        records({
          providerThreads: [
            { pendingBackgroundTasks: [{ kind: "command", description: "pnpm dev" }] },
          ],
        }),
      ),
    ).toBe("background work is running (pnpm dev)");
    const watch = { watchId: "w", label: "CI", command: null, createdAt: "", deadlineAt: null };
    // Its command would find no world once that is packed.
    for (const blocker of [moveBlocker, shelveBlocker]) {
      expect(blocker({ ...records({}), agentWatches: [{ ...watch, open: true }] })).toBe(
        "it waits on a watch (CI)",
      );
    }
    expect(
      moveBlocker({ ...records({}), agentWatches: [{ ...watch, open: false }] }),
    ).toBeUndefined();
    expect(
      moveBlocker(
        records({
          subagents: [{ origin: "provider_native", status: "running", workflow: { name: "x" } }],
        }),
      ),
    ).toBe("a workflow is running");
  });

  it("holds both sides of an unfinished delegation, but allows finished children co-moving with their parent", () => {
    expect(moveBlocker(records({ subagents: [{ origin: "app_owned", status: "running" }] }))).toBe(
      "a task it delegated is still running",
    );
    const finishedChild = records({
      thread: { ...thread, lineage: { parentThreadId: "p", relationshipToParent: "subagent" } },
    });
    expect(moveBlocker(finishedChild)).toMatch(/delegated task/);
    expect(moveBlocker(finishedChild, undefined, new Set(["p", "c"]))).toBeUndefined();
    expect(moveBlocker(finishedChild, undefined, new Set(["other", "c"]))).toMatch(
      /delegated task/,
    );
  });

  it("never moves a thread that is moving, moved or shelved", () => {
    const moving = records({ thread: { ...thread, move: { state: "moving", moveId: "m1" } } });
    expect(moveBlocker(moving)).toBe("it is already moving");
    // The move itself checks again once it marked the thread moving.
    expect(moveBlocker(moving, "m1")).toBeUndefined();
    expect(moveBlocker(moving, "m2")).toBe("it is already moving");
    expect(moveBlocker(records({ thread: { ...thread, move: { state: "moved" } } }))).toBe(
      "it moved to another host",
    );
    // Its world is packed away; the next message unpacks it, and then it can move.
    expect(moveBlocker(records({ thread: { ...thread, move: { state: "shelved" } } }))).toBe(
      "it is shelved until its next message",
    );
  });
});

describe("moveTargetNote", () => {
  it("sends a waiting turn only to a host that keeps room for it, and any other move to an older one", () => {
    const world = { kind: "task" as const, id: "schnau" };
    const older = { platform: "linux", worlds: ["schnau"], capsules: true };
    expect(moveTargetNote(older, world)).toBeNull();
    expect(moveTargetNote(older, world, true)).toMatch(/keeps no room/);
    expect(moveTargetNote({ ...older, keepsRoomForArrivals: true }, world, true)).toBeNull();
    expect(moveTargetNote({ ...older, worlds: [] }, world)).toBe("doesn't serve the schnau world");
  });
});

describe("queueHeldByUser", () => {
  it("tells what Stop held from what the move held", () => {
    const at = (minute: number) => DateTime.makeUnsafe(minute * 60_000);
    const stopped = { status: "interrupted", requestedAt: at(1), completedAt: at(5) };
    const held = (minute: number) => ({
      status: "queued",
      queueHeld: true,
      requestedAt: at(minute),
      completedAt: null,
    });
    const heldByUser = (...runs: ReadonlyArray<unknown>) => queueHeldByUser(records({ runs }).runs);
    expect(heldByUser(stopped, held(3))).toBe(true);
    expect(heldByUser(stopped, held(6))).toBe(false);
    expect(heldByUser(stopped, { ...held(3), queueHeld: false })).toBe(false);
    // The user deleted another held message meanwhile.
    const deleted = { ...held(5.5), status: "cancelled", startedAt: null, completedAt: at(7) };
    expect(heldByUser(stopped, deleted, held(6))).toBe(false);
  });
});

describe("threadRunsWork", () => {
  it("counts what runs in the world, not where the thread may go", () => {
    // A finished delegated task never moves, and still runs nothing that holds worldfs back.
    const finishedChild = records({
      thread: { ...thread, lineage: { parentThreadId: "p", relationshipToParent: "subagent" } },
    });
    expect(moveBlocker(finishedChild)).toMatch(/delegated task/);
    expect(threadRunsWork(finishedChild)).toBe(false);
    expect(threadRunsWork(records({ runs: [{ status: "running" }] }))).toBe(true);
    expect(
      threadRunsWork(records({ thread: { ...thread, move: { state: "moving", moveId: "m1" } } })),
    ).toBe(true);
  });
});

describe("shelveBlocker", () => {
  it("packs a finished delegated task's thread on its own host, which it can't leave", () => {
    for (const delegated of [
      { lineage: { parentThreadId: "parent", relationshipToParent: "subagent" } },
      { delegatedFrom: { environmentId: "other-host", threadId: "parent" } },
      { workflowRun: { runId: "run" } },
    ]) {
      const current = records({ thread: { ...thread, ...delegated } });
      expect(moveBlocker(current)).toMatch(/stays with the thread that started it/);
      expect(shelveBlocker(current)).toBeUndefined();
    }
  });
});

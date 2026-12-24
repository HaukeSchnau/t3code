import { describe, expect, it } from "@effect/vitest";

import { moveBlocker, shelveBlocker, threadRunsWork, transferBlocker } from "./moveGate.ts";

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

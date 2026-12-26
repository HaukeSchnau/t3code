import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import {
  type RebalanceShell,
  isTaskWorldGroupIdle,
  rebalanceCandidates,
  sharesWorld,
} from "./rebalance.ts";

const now = Date.parse("2026-12-07T12:00:00.000Z");
const ago = (minutes: number) => DateTime.makeUnsafe(now - minutes * 60_000);
const inWorlds = (path: string) => path.startsWith("/worlds/");

const shell = (id: string, overrides: Partial<RebalanceShell> = {}): RebalanceShell => ({
  id: ThreadId.make(id),
  worktreePath: `/worlds/schnau/${id}`,
  latestRunCompletedAt: ago(120),
  activeRunId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
  archivedAt: null,
  settledAt: null,
  ...overrides,
});

const ids = (shells: ReadonlyArray<RebalanceShell>) =>
  rebalanceCandidates(shells, now, inWorlds).map((candidate) => candidate.id);

describe("rebalanceCandidates", () => {
  it("picks idle world threads that were active today, most recent first", () => {
    expect(
      ids([
        shell("older", { latestRunCompletedAt: ago(5 * 60) }),
        shell("newer", { latestRunCompletedAt: ago(90) }),
        shell("outside", { worktreePath: "/home/project" }),
      ]),
    ).toEqual(["newer", "older"]);
  });

  it("leaves a thread whose user may still be there, or that went quiet days ago", () => {
    expect(
      ids([
        shell("just-answered", { latestRunCompletedAt: ago(30) }),
        shell("yesterday", { latestRunCompletedAt: ago(2 * 24 * 60) }),
      ]),
    ).toEqual([]);
  });

  it("leaves running, settled, archived and never-run threads", () => {
    expect(
      ids([
        shell("running", { activeRunId: "run-1" as RebalanceShell["activeRunId"] }),
        shell("settled", { settledAt: ago(30) }),
        shell("archived", { archivedAt: ago(30) }),
        // A move would hold a message only behind a run, and this thread has none.
        shell("never-ran", { latestRunCompletedAt: null }),
      ]),
    ).toEqual([]);
  });

  it("leaves delegated tasks with the thread that started them", () => {
    expect(
      ids([
        shell("child", {
          lineage: {
            parentThreadId: ThreadId.make("parent"),
            relationshipToParent: "subagent",
            rootThreadId: ThreadId.make("parent"),
          },
        }),
      ]),
    ).toEqual([]);
  });

  it("waits six hours after a thread arrived or failed to move, so nothing bounces", () => {
    const move = (state: "arrived" | "failed", minutes: number) => ({
      state,
      moveId: "m1",
      at: DateTime.formatIso(ago(minutes)),
    });
    expect(
      ids([
        shell("failed-recently", { move: move("failed", 60) }),
        shell("arrived-recently", { move: move("arrived", 5 * 60) }),
        shell("failed-long-ago", { move: move("failed", 7 * 60) }),
        shell("shelved", {
          move: { state: "shelved", moveId: "m2", at: DateTime.formatIso(ago(1)) },
        }),
      ]),
    ).toEqual(["failed-long-ago"]);
  });
});

describe("sharesWorld", () => {
  it("counts a side chat and its parent in one world, not a fork source elsewhere", () => {
    const parent = shell("parent");
    const sideChat = shell("side-chat", { worktreePath: parent.worktreePath });
    // The snapshot for a world's path adds the threads its threads were forked from.
    const source = shell("source");
    expect(sharesWorld(sideChat, [parent, sideChat])).toBe(true);
    expect(sharesWorld(parent, [parent, sideChat])).toBe(true);
    expect(sharesWorld(parent, [parent, source])).toBe(false);
    expect(sharesWorld(parent, [parent])).toBe(false);
  });
});

describe("isTaskWorldGroupIdle", () => {
  it("waits until every collaborating thread in a Task World is quiet and idle", () => {
    const lead = shell("lead", {
      worktreePath: "/home/u/worlds/billing-v2",
      latestRunCompletedAt: ago(120),
    });
    const worker = shell("worker", {
      worktreePath: "/home/u/worlds/billing-v2/.worktrees/w-1",
      latestRunCompletedAt: ago(90),
      lineage: {
        parentThreadId: ThreadId.make("lead"),
        relationshipToParent: "subagent",
        rootThreadId: ThreadId.make("lead"),
      },
    });
    expect(isTaskWorldGroupIdle([lead, worker], now)).toBe(true);

    // A worker that ran recently blocks the whole group until it has been quiet for an hour.
    expect(isTaskWorldGroupIdle([lead, { ...worker, latestRunCompletedAt: ago(15) }], now)).toBe(
      false,
    );

    // An active run on any collaborating thread blocks the whole group.
    expect(
      isTaskWorldGroupIdle(
        [lead, { ...worker, activeRunId: "run-2" as RebalanceShell["activeRunId"] }],
        now,
      ),
    ).toBe(false);

    // A delegated child whose parent is outside this Task World blocks the group.
    const orphanChild = shell("orphan", {
      worktreePath: "/home/u/worlds/billing-v2/.worktrees/w-2",
      lineage: {
        parentThreadId: ThreadId.make("outside-parent"),
        relationshipToParent: "subagent",
        rootThreadId: ThreadId.make("outside-parent"),
      },
    });
    expect(isTaskWorldGroupIdle([lead, orphanChild], now)).toBe(false);

    // A never-run collaborator blocks auto-rebalance because dispatch cannot hold its first message.
    const neverRan = shell("never-ran", {
      worktreePath: "/home/u/worlds/billing-v2/.worktrees/w-3",
      latestRunCompletedAt: null,
    });
    expect(isTaskWorldGroupIdle([lead, neverRan], now)).toBe(false);
  });
});

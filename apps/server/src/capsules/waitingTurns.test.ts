import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { RebalanceShell } from "./rebalance.ts";
import { type WaitingTurnsCheck, moveWaitingTurn } from "./waitingTurns.ts";

const now = Date.parse("2026-12-23T12:00:00.000Z");
const roomy = { environmentId: EnvironmentId.make("env-roomy"), label: "dev-hauke" };

const shell = (id: string, overrides: Partial<RebalanceShell> = {}): RebalanceShell => ({
  id: ThreadId.make(id),
  worktreePath: `/worlds/${id}/t3code`,
  latestRunCompletedAt: null,
  activeRunId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
  archivedAt: null,
  settledAt: null,
  ...overrides,
});

const waits = (id: string, minutes: number) => ({
  threadId: ThreadId.make(id),
  runId: RunId.make(`${id}-run`),
  typed: true,
  buffered: false,
  reportsWait: false,
  holdsWake: false,
  since: DateTime.makeUnsafe(now - minutes * 60_000),
  untried: true,
});

/** The threads one check moves, with turns "first" and "second" waiting 10 and 5 minutes. */
const moved = (overrides: Partial<WaitingTurnsCheck<RebalanceShell>> = {}) =>
  Effect.gen(function* () {
    const ids: Array<string> = [];
    yield* moveWaitingTurn<RebalanceShell>({
      nowMs: now,
      afterMinutes: 3,
      starts: [waits("first", 10), waits("second", 5)],
      automaticMoveRuns: Effect.succeed(false),
      taskWorldOf: (id) => Effect.succeed([shell(id)]),
      movedRecently: () => Effect.succeed(false),
      inUse: () => Effect.succeed(false),
      targetFor: () => Effect.succeed(roomy),
      move: ({ id }) => Effect.sync(() => ids.push(id) > 0),
      ...overrides,
    });
    return ids;
  });

const only = (id: string) => (threadId: ThreadId) => Effect.succeed(threadId === id);

describe("moveWaitingTurn", () => {
  it.effect.each<{
    readonly name: string;
    readonly check: Partial<WaitingTurnsCheck<RebalanceShell>>;
    readonly moves: ReadonlyArray<string>;
  }>([
    { name: "moves one turn per check, the next in line", check: {}, moves: ["first"] },
    { name: "leaves a turn under the limit", check: { afterMinutes: 11 }, moves: [] },
    { name: "moves a turn at the limit", check: { afterMinutes: 10 }, moves: ["first"] },
    { name: "leaves every turn when turned off", check: { afterMinutes: null }, moves: [] },
    {
      name: "leaves a turn no host has room for",
      check: { targetFor: ({ id }) => Effect.succeed(id === "second" ? roomy : undefined) },
      moves: ["second"],
    },
    {
      name: "leaves a thread that moved or failed to within six hours",
      check: { movedRecently: only("first") },
      moves: ["second"],
    },
    {
      name: "leaves a thread whose terminal or held queue a move would disturb",
      check: { inUse: only("first") },
      moves: ["second"],
    },
    {
      name: "waits for the automatic move already on its way",
      check: { automaticMoveRuns: Effect.succeed(true) },
      moves: [],
    },
    {
      name: "leaves delegated tasks, workflow steps and threads outside a Task World",
      check: {
        starts: ["child", "remote", "step", "legacy"].map((id) => waits(id, 10)),
        taskWorldOf: (id) =>
          Effect.succeed(
            {
              child: [
                shell(id, {
                  lineage: {
                    parentThreadId: ThreadId.make("p"),
                    relationshipToParent: "subagent",
                    rootThreadId: ThreadId.make("p"),
                  },
                }),
              ],
              remote: [shell(id, { delegatedFrom: {} as RebalanceShell["delegatedFrom"] })],
              step: [shell(id, { workflowRun: {} as RebalanceShell["workflowRun"] })],
            }[id as string],
          ),
      },
      moves: [],
    },
  ])("$name", ({ check, moves }) =>
    Effect.gen(function* () {
      expect(yield* moved(check)).toEqual(moves);
    }),
  );
});

import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { shelvableWork } from "./taskWorldShelf.ts";

type Input = Parameters<typeof shelvableWork<{ readonly message: string }, never>>[0];

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const daysAgo = (days: number) => DateTime.makeUnsafe(NOW - days * 24 * 60 * 60_000);

const shell = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "child",
    updatedAt: daysAgo(4),
    settledAt: daysAgo(4),
    archivedAt: null,
    latestRunCompletedAt: daysAgo(4),
    ...overrides,
  }) as unknown as Input["shells"][number];

const records = (thread: Record<string, unknown> = {}, rest: Record<string, unknown> = {}) =>
  ({
    thread: {
      deletedAt: null,
      lineage: { parentThreadId: "parent", relationshipToParent: "subagent" },
      ...thread,
    },
    runs: [{ status: "completed" }],
    runtimeRequests: [],
    providerThreads: [],
    subagents: [],
    ...rest,
  }) as unknown as Effect.Success<ReturnType<Input["records"]>>;

const decide = (overrides: Partial<Input> = {}) =>
  shelvableWork<{ readonly message: string }, never>({
    shells: [shell()],
    nowMs: NOW,
    pack: Effect.succeed("saved" as const),
    records: () => Effect.succeed(records()),
    terminalBusy: () => Effect.succeed(false),
    processes: Effect.succeed([]),
    projects: [],
    work: Effect.succeed({ kind: "clean", detail: "nothing unpushed", asOf: 1 }),
    ...overrides,
  });

const why = (overrides: Partial<Input>) =>
  decide(overrides).pipe(
    Effect.flip,
    Effect.map((error) => error.message),
  );

const work = (kind: "clean" | "empty" | "unpushed", detail: string = kind) =>
  Effect.succeed({ kind, detail, asOf: 1 });

describe("shelvableWork", () => {
  it.effect("packs the settled world of a delegated thread, started here or on another host", () =>
    Effect.gen(function* () {
      const fromAnotherHost = records({
        lineage: { parentThreadId: null, relationshipToParent: null },
        delegatedFrom: { environmentId: "other-host", threadId: "parent" },
      });
      for (const child of [records(), fromAnotherHost]) {
        expect(yield* decide({ records: () => Effect.succeed(child) })).toMatchObject({
          kind: "clean",
        });
      }
      // It stayed here when its move failed.
      const stayed = shell({ move: { state: "failed" } });
      expect(yield* decide({ shells: [stayed] })).toMatchObject({ kind: "clean" });
      expect(yield* decide({ work: work("empty") })).toMatchObject({ kind: "empty" });
    }),
  );

  it.effect("keeps a world a thread still needs", () =>
    Effect.gen(function* () {
      for (const [other, reason] of [
        [shell({ id: "open", settledAt: null }), /open is not settled/],
        [shell({ id: "recent", updatedAt: daysAgo(2) }), /recent was touched/],
        [shell({ id: "shelved", move: { state: "shelved" } }), /shelved is shelved/],
        [shell({ id: "leaving", move: { state: "moving" } }), /leaving is moving/],
      ] as const) {
        expect(yield* why({ shells: [shell(), other] })).toMatch(reason);
      }
      expect(yield* why({ shells: [] })).toMatch(/no thread uses it/);
      const never = Effect.succeed("never" as const);
      expect(yield* why({ pack: never })).toMatch(/packs no Task Worlds/);
      // The switch is thrown while a process that hides is waited for.
      let read = 0;
      const thrown = Effect.sync(() => (++read === 1 ? "all" : "never"));
      expect(yield* why({ pack: thrown })).toMatch(/packs no Task Worlds/);
    }),
  );

  it.effect("keeps a world that still runs something, or that it can't read", () =>
    Effect.gen(function* () {
      const unreadable = Effect.fail({ message: "unreadable" });
      const cases: ReadonlyArray<readonly [Partial<Input>, RegExp]> = [
        [
          { records: () => Effect.succeed(records({}, { runs: [{ status: "running" }] })) },
          /a turn is running/,
        ],
        [{ terminalBusy: () => Effect.succeed(true) }, /terminal runs a program/],
        [{ projects: ["Findings"] }, /project Findings has its folder in it/],
        [{ processes: Effect.succeed(["vite --port 5173"]) }, /a process runs in it: vite/],
        [{ records: () => unreadable }, /unreadable/],
        [{ processes: unreadable }, /unreadable/],
        [{ work: unreadable }, /unreadable/],
      ];
      for (const [overrides, reason] of cases) {
        expect(yield* why({ pack: Effect.succeed("all" as const), ...overrides })).toMatch(reason);
      }
    }),
  );

  it.effect("keeps unpushed work unless the host packs it too", () =>
    Effect.gen(function* () {
      const unpushed = work("unpushed", "t3code: 2 commits");
      expect(yield* why({ work: unpushed })).toBe("it holds unpushed work (t3code: 2 commits)");
      expect(yield* decide({ work: unpushed, pack: Effect.succeed("all" as const) })).toMatchObject(
        {
          kind: "unpushed",
        },
      );
    }),
  );
});

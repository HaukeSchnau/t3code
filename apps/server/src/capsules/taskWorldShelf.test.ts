import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { decideTaskWorldShelf } from "./taskWorldShelf.ts";

type Input = Parameters<typeof decideTaskWorldShelf<never>>[0];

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
  decideTaskWorldShelf({
    shells: [shell()],
    nowMs: NOW,
    packUnpushedWork: false,
    records: () => Effect.succeed(records()),
    terminalBusy: () => Effect.succeed(false),
    processes: Effect.succeed([]),
    work: Effect.succeed({ kind: "clean", detail: "nothing unpushed" }),
    ...overrides,
  });

const work = (kind: "clean" | "empty" | "unpushed", detail: string = kind) =>
  Effect.succeed({ kind, detail });

describe("decideTaskWorldShelf", () => {
  it.effect("packs the settled world of a delegated thread, started here or on another host", () =>
    Effect.gen(function* () {
      const fromAnotherHost = records({
        lineage: { parentThreadId: null, relationshipToParent: null },
        delegatedFrom: { environmentId: "other-host", threadId: "parent" },
      });
      for (const child of [records(), fromAnotherHost]) {
        const decision = yield* decide({ records: () => Effect.succeed(child) });
        expect(decision).toMatchObject({ verdict: "pack" });
      }
      expect(yield* decide({ work: work("empty") })).toMatchObject({ verdict: "pack" });
    }),
  );

  it.effect("says nothing about a world still in use", () =>
    Effect.gen(function* () {
      for (const other of [
        shell({ id: "open", settledAt: null }),
        shell({ id: "recent", updatedAt: daysAgo(2) }),
        shell({ id: "shelved", move: { state: "shelved" } }),
      ]) {
        expect(yield* decide({ shells: [shell(), other] })).toMatchObject({ verdict: "not-due" });
      }
      expect(yield* decide({ shells: [] })).toMatchObject({ verdict: "not-due" });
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
        [{ processes: Effect.succeed(["vite --port 5173"]) }, /a process runs in it: vite/],
        [{ records: () => unreadable }, /unreadable/],
        [{ processes: unreadable }, /unreadable/],
        [{ work: unreadable }, /unreadable/],
      ];
      for (const [overrides, reason] of cases) {
        const decision = yield* decide({ packUnpushedWork: true, ...overrides });
        expect(decision).toMatchObject({
          verdict: "keep",
          reason: expect.stringMatching(reason),
        });
      }
    }),
  );

  it.effect("keeps unpushed work unless the host packs it too", () =>
    Effect.gen(function* () {
      const unpushed = work("unpushed", "t3code: 2 commits");
      expect(yield* decide({ work: unpushed })).toEqual({
        verdict: "keep",
        reason: "it holds unpushed work (t3code: 2 commits)",
      });
      expect(yield* decide({ work: unpushed, packUnpushedWork: true })).toMatchObject({
        verdict: "pack",
      });
    }),
  );
});

import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "@effect/vitest";

import { moveNoteText, pendingMoveNote } from "./moveNote.ts";

type Projection = Parameters<typeof pendingMoveNote>[0];

const arrivedAt = "2026-12-02T10:00:00.000Z";
const projection = (runs: ReadonlyArray<{ id: string; startedAt: string | null }>) =>
  ({
    thread: { move: { state: "arrived", moveId: "m", at: arrivedAt, note: "Note: moved." } },
    runs: runs.map((run) => ({
      id: run.id,
      startedAt: run.startedAt === null ? null : DateTime.makeUnsafe(run.startedAt),
    })),
  }) as unknown as Projection;

describe("pendingMoveNote", () => {
  it("goes to the first run that starts after the thread arrived, and only to it", () => {
    const before = { id: "before", startedAt: "2026-12-02T09:00:00.000Z" };
    expect(pendingMoveNote(projection([before]), { id: "first" } as never)).toBe("Note: moved.");
    const told = projection([before, { id: "first", startedAt: "2026-12-02T10:05:00.000Z" }]);
    expect(pendingMoveNote(told, { id: "first" } as never)).toBe("Note: moved.");
    expect(pendingMoveNote(told, { id: "second" } as never)).toBe("");
  });
});

describe("moveNoteText", () => {
  it("names where the thread runs and what stayed behind", () => {
    const text = moveNoteText({
      from: "srv-2",
      to: "dev-hauke",
      at: DateTime.makeUnsafe("2026-12-02T14:02:00.000Z"),
      reason: "srv-2 at 84% memory pressure",
      residue: [
        { kind: "process", unit: "u", command: "pnpm dev", cwd: "Code/t3code", ports: [5173] },
        { kind: "service", name: "m2-dash", url: "https://m2-dash.srv-2.schnau.dev" },
      ],
      closedTerminals: 0,
      kept: [
        {
          repo: "git.schnau.dev/schnau/t3code",
          name: "backport/placement-rework-main",
          commit: "4fb4083dc5990000000000000000000000000000",
          here: "cee1123a62ce0000000000000000000000000000",
          ref: "refs/worldfs-capsule/t3-a/heads/backport/placement-rework-main",
        },
      ],
    });
    expect(text).toContain(
      "moved from srv-2 to dev-hauke at 14:02 UTC (srv-2 at 84% memory pressure)",
    );
    expect(text).toContain("- `pnpm dev` in Code/t3code (port 5173)");
    expect(text).toContain("- service `m2-dash` (was https://m2-dash.srv-2.schnau.dev)");
    expect(text).toContain("install again before you build");
    expect(text).toContain(
      "Don't `jj op restore` an operation from before it: jj would set the branches dev-hauke's threads share to how they were on srv-2.",
    );
    expect(text).toContain(
      "- `backport/placement-rework-main` in git.schnau.dev/schnau/t3code: yours is 4fb4083dc599 at refs/worldfs-capsule/t3-a/heads/backport/placement-rework-main, dev-hauke's is cee1123a62ce",
    );
  });

  it("names every kept branch, however many there are", () => {
    const names = Array.from({ length: 12 }, (_, i) => `stale/${String(i).padStart(2, "0")}`);
    names.push("zz/the-threads-own");
    const text = moveNoteText({
      from: "a",
      to: "b",
      at: DateTime.makeUnsafe(0),
      reason: undefined,
      residue: [],
      closedTerminals: 0,
      kept: names.map((name) => ({
        repo: "example.com/x/a",
        name,
        commit: "1".repeat(40),
        here: "2".repeat(40),
        ref: `refs/worldfs-capsule/t/heads/${name}`,
      })),
    });
    for (const name of names) expect(text).toContain(`- \`${name}\``);
  });

  it("leaves the stopped and kept lists out when there are none", () => {
    const text = moveNoteText({
      from: "a",
      to: "b",
      at: DateTime.makeUnsafe(0),
      reason: undefined,
      residue: [],
      closedTerminals: 0,
      kept: [],
    });
    expect(text).not.toContain("These were stopped");
    expect(text).not.toContain("jj log");
  });
});

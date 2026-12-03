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
    });
    expect(text).toContain(
      "moved from srv-2 to dev-hauke at 14:02 UTC (srv-2 at 84% memory pressure)",
    );
    expect(text).toContain("- `pnpm dev` in Code/t3code (port 5173)");
    expect(text).toContain("- service `m2-dash` (was https://m2-dash.srv-2.schnau.dev)");
    expect(text).toContain("install again before you build");
  });

  it("leaves the stopped list out when nothing ran", () => {
    const text = moveNoteText({
      from: "a",
      to: "b",
      at: DateTime.makeUnsafe(0),
      reason: undefined,
      residue: [],
      closedTerminals: 0,
    });
    expect(text).not.toContain("These were stopped");
  });
});

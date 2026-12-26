import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ThreadMove } from "@t3tools/contracts/capsules";
import { describe, expect, it } from "vite-plus/test";
import { movedThreadFollow, threadMoveLine } from "./threadMoves.ts";

const source = EnvironmentId.make("srv-2");
const target = EnvironmentId.make("dev-hauke");
const threadId = ThreadId.make("thread-1");
const at = "2026-12-02T14:02:00.000Z";
const bytes = (value: number) => `${value} B`;

const move = (patch: Partial<ThreadMove> & Pick<ThreadMove, "state">): ThreadMove => ({
  moveId: "move-1",
  environmentId: target,
  label: "dev-hauke",
  at,
  ...patch,
});

describe("threadMoveLine", () => {
  it("says nothing for a thread that never moved", () => {
    expect(threadMoveLine(null, bytes)).toBeNull();
    expect(threadMoveLine(undefined, bytes)).toBeNull();
  });

  it("names the target and the step while moving", () => {
    expect(threadMoveLine(move({ state: "moving", step: "pack" }), bytes)).toEqual({
      state: "moving",
      text: "Moving to dev-hauke…",
      detail: "Packing",
    });
    expect(threadMoveLine(move({ state: "moving", step: "copy", bytes: 160 }), bytes)?.detail).toBe(
      "Copying 160 B",
    );
    expect(threadMoveLine(move({ state: "moving" }), bytes)?.detail).toBeNull();
  });

  it("carries the server's error after a failed move", () => {
    expect(
      threadMoveLine(move({ state: "failed", error: "dev-hauke has no room" }), bytes)?.text,
    ).toBe("Move to dev-hauke failed: dev-hauke has no room");
    expect(threadMoveLine(move({ state: "failed" }), bytes)?.text).toBe("Move to dev-hauke failed");
  });

  it("names the source and why on arrival", () => {
    expect(
      threadMoveLine(
        move({ state: "arrived", environmentId: source, label: "srv-2", reason: "moved by you" }),
        bytes,
      ),
    ).toEqual({ state: "arrived", text: "Moved here from srv-2", detail: "moved by you" });
  });

  it("says a moved thread lives elsewhere and a shelved one wakes on a message", () => {
    expect(threadMoveLine(move({ state: "moved" }), bytes)?.text).toBe("Moved to dev-hauke");
    expect(threadMoveLine({ state: "shelved", moveId: "shelve-1", bytes: 200, at }, bytes)).toEqual(
      {
        state: "shelved",
        text: "Shelved. It unpacks when you send a message.",
        detail: null,
      },
    );
  });
});

describe("movedThreadFollow", () => {
  const follow = (patch: Partial<Parameters<typeof movedThreadFollow>[0]>) =>
    movedThreadFollow({
      environmentId: source,
      threadId,
      move: move({ state: "moved" }),
      own: undefined,
      linked: false,
      listedThere: false,
      ...patch,
    });

  it("stays until the flip", () => {
    for (const state of ["moving", "failed", "arrived", "shelved"] as const) {
      expect(follow({ move: move({ state }), own: { connected: true }, listedThere: true })).toBe(
        null,
      );
    }
  });

  it("opens the thread on its new host once that host lists it", () => {
    expect(follow({ own: { connected: true }, listedThere: false })).toBeNull();
    expect(follow({ own: { connected: true }, listedThere: true, linked: true })).toEqual({
      kind: "direct",
      environmentId: target,
      threadId,
    });
  });

  it("reads it over the link without a connection of its own", () => {
    const linked = {
      kind: "linked",
      viaEnvironmentId: source,
      environmentId: target,
      threadId,
      label: "dev-hauke",
    };
    expect(follow({ linked: true })).toEqual(linked);
    expect(follow({ linked: true, own: { connected: false } })).toEqual(linked);
  });

  it("stays where an offline or unknown host would open nothing", () => {
    expect(follow({ own: { connected: false }, listedThere: true })).toBeNull();
    expect(follow({})).toBeNull();
  });
});

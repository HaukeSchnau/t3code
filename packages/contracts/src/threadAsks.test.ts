import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ThreadAsk, ThreadAskOptions, ThreadAskWhy, threadOpenAsks } from "./threadAsks.ts";

const decodeAsk = Schema.decodeUnknownSync(ThreadAsk);
const isOptions = Schema.is(ThreadAskOptions);
const isWhy = Schema.is(ThreadAskWhy);

const stored = {
  id: "turn_end:run-1",
  source: { type: "turn_end", runId: "run-1" },
  text: "Decide what to do about the build Mac's disk",
  raisedAt: "2026-11-27T04:57:00.000Z",
  status: "open",
};

describe("ThreadAsk", () => {
  it("reads asks stored before asks carried options, and lists them without", () => {
    const ask = decodeAsk(stored);
    expect(threadOpenAsks([ask])).toEqual([
      {
        id: stored.id,
        source: stored.source,
        text: stored.text,
        raisedAt: stored.raisedAt,
      },
    ]);
  });

  it("lists an open ask's options and why", () => {
    const ask = decodeAsk({
      ...stored,
      options: ["Delete the simulator runtimes", "Move iOS builds"],
      why: "Builds stop below 10 GB free.",
    });
    expect(threadOpenAsks([{ ...ask, status: "replaced" }, ask])).toEqual([
      {
        id: stored.id,
        source: stored.source,
        text: stored.text,
        options: ["Delete the simulator runtimes", "Move iOS builds"],
        why: "Builds stop below 10 GB free.",
        raisedAt: stored.raisedAt,
      },
    ]);
  });

  it("bounds what a raise may carry", () => {
    expect(isOptions(["a", "b", "c", "d", "e"])).toBe(true);
    expect(isOptions(["a", "b", "c", "d", "e", "f"])).toBe(false);
    expect(isOptions(["x".repeat(61), "b"])).toBe(false);
    expect(isWhy("x".repeat(201))).toBe(false);
  });
});

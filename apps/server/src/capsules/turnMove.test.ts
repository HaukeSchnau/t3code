import { describe, expect, it } from "@effect/vitest";

import { turnMoveReason } from "./turnMove.ts";

const GiB = 1024 ** 3;
const now = Date.parse("2026-12-04T12:00:00.000Z");
const minutes = (count: number) => count * 60_000;

// dev-hauke when "Check Projector MCP works" moved: room for no new agent, calm otherwise.
const full = {
  resources: {
    sampledAt: now,
    cpuUtilization: 0.3,
    cpuCount: 24,
    availableMemoryBytes: 2.5 * GiB,
    totalMemoryBytes: 32 * GiB,
    loadAverage: 6,
    memoryPressure: { someAvg10: 2, someAvg60: 3 },
    // Its threads peaked at 3 GiB each, so 2.5 GiB is no room for another.
    agents: { running: 6, memoryCurrentBytes: 9 * GiB, threadPeakBytes: 3 * GiB },
  },
  runningAgents: 6,
  launchesInFlight: 0,
  agentLimit: null,
  updating: false,
};
const roomy = { ...full, resources: { ...full.resources, availableMemoryBytes: 20 * GiB } };

const reason = (input: Partial<Parameters<typeof turnMoveReason>[0]>) =>
  turnMoveReason({
    now,
    label: "dev-hauke",
    createdAt: now - minutes(60),
    sessionLive: false,
    load: full,
    ...input,
  });

describe("turnMoveReason", () => {
  it("keeps a turn whose provider session still runs, since it costs the host nothing more", () => {
    expect(reason({ sessionLive: true })).toBeUndefined();
  });

  it("moves a turn whose session is gone when the host has no room for it", () => {
    expect(reason({})).toBe("dev-hauke has 2.5 GiB free");
    expect(reason({ load: roomy })).toBeUndefined();
  });

  it("moves even a live session off a host past its memory-pressure limit or draining for a release", () => {
    const pressured = {
      ...roomy,
      resources: { ...roomy.resources, memoryPressure: { someAvg10: 31, someAvg60: 12 } },
    };
    expect(reason({ sessionLive: true, load: pressured })).toBe("dev-hauke at 31% memory pressure");
    expect(reason({ sessionLive: true, load: { ...roomy, updating: true } })).toBe(
      "dev-hauke is updating",
    );
  });

  it("never moves a thread in its first 10 minutes", () => {
    const draining = { ...full, updating: true };
    expect(reason({ createdAt: now - minutes(2), load: draining })).toBeUndefined();
    expect(reason({ createdAt: now - minutes(11), load: draining })).toBe("dev-hauke is updating");
  });
});

import {
  EnvironmentId,
  type HostResourcesSnapshot,
  type PlacementReport,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  agentMemoryNote,
  decidePlacement,
  type PlacementOption,
  referencedContextEnvironments,
  refersToThisMachine,
} from "./placement.ts";

const GiB = 1024 ** 3;
const now = 1_000_000;
const idle: HostResourcesSnapshot = {
  sampledAt: now,
  cpuUtilization: 0.1,
  cpuCount: 16,
  availableMemoryBytes: 10 * GiB,
  totalMemoryBytes: 32 * GiB,
  memoryPressure: { someAvg10: 0, someAvg60: 0 },
};

function option(
  label: string,
  overrides: Partial<PlacementReport> = {},
  extra: Partial<PlacementOption> = {},
): PlacementOption {
  const environmentId = EnvironmentId.make(label);
  return {
    environmentId,
    label,
    report: {
      environmentId,
      label,
      platform: "linux",
      weight: 100,
      agentLimit: null,
      resources: idle,
      runningAgents: 0,
      launchesInFlight: 0,
      waiting: 0,
      worlds: [],
      providers: [ProviderInstanceId.make("claude")],
      ...overrides,
    },
    receivedAt: now,
    sentLaunches: 0,
    warmth: 1,
    ...extra,
  };
}

describe("decidePlacement", () => {
  it("spreads a burst: launches sent to a machine count against it", () => {
    const roomy = option("srv-2", { resources: { ...idle, availableMemoryBytes: 6 * GiB } });
    const smaller = option("dev-hauke", {
      resources: { ...idle, availableMemoryBytes: 4.5 * GiB },
    });
    expect(decidePlacement([roomy, smaller], now)?.chosen.label).toBe("srv-2");
    const afterTwo = { ...roomy, sentLaunches: 2 };
    expect(decidePlacement([afterTwo, smaller], now)?.chosen.label).toBe("dev-hauke");
    // The machine's own report of launches in flight counts the same way.
    const reported = option("srv-2", {
      resources: { ...idle, availableMemoryBytes: 6 * GiB },
      launchesInFlight: 2,
    });
    expect(decidePlacement([reported, smaller], now)?.chosen.label).toBe("dev-hauke");
  });

  it("says which machine it passed over and why", () => {
    const pressured = option("srv-2", {
      resources: { ...idle, memoryPressure: { someAvg10: 84, someAvg60: 60 } },
    });
    const light = option("srv-1", { weight: 25 });
    const decision = decidePlacement([pressured, light], now);
    expect(decision?.chosen.label).toBe("srv-1");
    expect(decision?.wait).toBe(false);
    expect(decision?.reason).toBe("srv-2 at 84% memory pressure");
    expect(decision?.candidates.find((candidate) => candidate.label === "srv-2")).toMatchObject({
      admissible: false,
      score: 0,
    });
  });

  it("waits on the preferred machine when none has room, behind the fewest others", () => {
    const full = { agentLimit: 2, runningAgents: 2 };
    const busy = option("srv-2", { ...full, waiting: 3 });
    const quieter = option("dev-hauke", { ...full, waiting: 0 });
    const light = option("srv-1", { ...full, weight: 25 });
    const decision = decidePlacement([busy, quieter, light], now);
    expect(decision).toMatchObject({ wait: true, chosen: { label: "dev-hauke" } });
    expect(decision?.reason).toBe("no machine has room; dev-hauke at its limit of 2 agents");
    // Light pressure only lowers a machine's preference; its last free slot still takes work.
    const lastSlot = option("dev-hauke", {
      agentLimit: 2,
      runningAgents: 1,
      resources: { ...idle, memoryPressure: { someAvg10: 1, someAvg60: 0.3 } },
    });
    expect(decidePlacement([busy, lastSlot], now)).toMatchObject({
      wait: false,
      chosen: { label: "dev-hauke", slots: 1 },
    });
  });

  it("never picks a machine that cannot take the thread, even an idle one", () => {
    const mac = option("m1", {}, { warmth: { unavailable: "does not serve the schnau world" } });
    const stale = option("tower", {}, { receivedAt: now - 60_000 });
    const manual = option("srv-1", { weight: 0 });
    expect(decidePlacement([mac, stale, manual], now)).toBeNull();
    const busyWorldHost = option("srv-2", { agentLimit: 1, runningAgents: 1 });
    expect(decidePlacement([mac, busyWorldHost], now)).toMatchObject({
      wait: true,
      chosen: { label: "srv-2" },
    });
  });

  it("has no room on a machine a release waits on, so a thread waits there only as a last resort", () => {
    const updating = option("dev-hauke", { updating: true });
    const roomy = option("srv-2", { weight: 25 });
    const decision = decidePlacement([updating, roomy], now);
    expect(decision).toMatchObject({ wait: false, chosen: { label: "srv-2" } });
    expect(decision?.reason).toBe("dev-hauke is updating");
    expect(decision?.candidates.find((candidate) => candidate.label === "dev-hauke")).toMatchObject(
      { admissible: false, note: "is updating" },
    );
    // A thread waiting for room survives the restart and starts once the release has landed.
    expect(decidePlacement([updating], now)).toMatchObject({
      wait: true,
      chosen: { label: "dev-hauke" },
      reason: "no machine has room; dev-hauke is updating",
    });
    // A clone would start before the wait, so a cold machine that updates is no place to wait.
    const coldUpdating = option("srv-1", { updating: true }, { warmth: 0.5 });
    expect(decidePlacement([coldUpdating], now)).toBeNull();
  });

  it("counts room left in the agents slice, sized by the agents already running", () => {
    // Ten agents at 2.6 GiB each leave room for no more in 2 GiB, despite 14 GiB available.
    const sliceNearlyFull = option("srv-2", {
      runningAgents: 10,
      resources: {
        ...idle,
        availableMemoryBytes: 14 * GiB,
        agents: { running: 10, memoryCurrentBytes: 26 * GiB, memoryMaxBytes: 28 * GiB },
      },
    });
    expect(decidePlacement([sliceNearlyFull], now)?.wait).toBe(true);
    const roomySlice = option("srv-2", {
      runningAgents: 10,
      resources: {
        ...idle,
        availableMemoryBytes: 14 * GiB,
        agents: { running: 10, memoryCurrentBytes: 6 * GiB, memoryMaxBytes: 28 * GiB },
      },
    });
    expect(decidePlacement([option("dev-hauke"), roomySlice], now)?.chosen.label).toBe("srv-2");
  });

  it("sizes an agent by its thread's peak, not by what agents hold while they read", () => {
    // tower on 26 November: seven agents at 1 GiB each while reading, with 4 GiB left.
    const reading = (threadPeakBytes?: number) =>
      option("tower", {
        runningAgents: 7,
        resources: {
          ...idle,
          availableMemoryBytes: 4 * GiB,
          agents: {
            running: 7,
            memoryCurrentBytes: 7 * GiB,
            memoryMaxBytes: 15 * GiB,
            ...(threadPeakBytes === undefined ? {} : { threadPeakBytes }),
          },
        },
      });
    expect(decidePlacement([reading()], now)?.wait).toBe(false);
    expect(decidePlacement([reading(3 * GiB)], now)?.wait).toBe(false);
    expect(decidePlacement([reading(5 * GiB)], now)?.wait).toBe(true);
  });

  it("sends a heavy project's thread where its memory fits, a light one where cores are free", () => {
    // Many cores but little memory, against few cores and plenty of memory.
    const cores = option("cores", { resources: { ...idle, availableMemoryBytes: 6 * GiB } });
    const memory = option("memory", {
      resources: { ...idle, cpuCount: 4, availableMemoryBytes: 20 * GiB },
    });
    expect(decidePlacement([cores, memory], now)?.chosen.label).toBe("cores");
    expect(decidePlacement([cores, memory], now, 5 * GiB)?.chosen.label).toBe("memory");
  });

  it("admits a light project's thread where the host's heaviest threads leave no slot", () => {
    // tower on 6 Dec: 3.9 GiB left for agents, whose heaviest threads peaked at 4.5.
    const tower = option("tower", {
      runningAgents: 2,
      resources: {
        ...idle,
        agents: {
          running: 2,
          memoryCurrentBytes: 1.1 * GiB,
          memoryMaxBytes: 5 * GiB,
          threadPeakBytes: 4.5 * GiB,
        },
      },
    });
    expect(decidePlacement([tower], now)?.wait).toBe(true);
    expect(decidePlacement([tower], now, 1.5 * GiB)?.wait).toBe(false);
  });

  it("counts launches on their way at the host's own size, not the new thread's", () => {
    // 5.8 GiB left and one launch on its way, on a host whose threads peak at 4.5 GiB.
    const busy = option("busy", {
      launchesInFlight: 1,
      resources: {
        ...idle,
        agents: {
          running: 1,
          memoryCurrentBytes: 1 * GiB,
          memoryMaxBytes: 6.8 * GiB,
          threadPeakBytes: 4.5 * GiB,
        },
      },
    });
    expect(decidePlacement([busy], now, 1.5 * GiB)?.wait).toBe(true);
  });

  it("never makes a thread wait for what its project needed before", () => {
    const small = option("small", { resources: { ...idle, availableMemoryBytes: 2 * GiB } });
    const decision = decidePlacement([small], now, 8 * GiB);
    expect(decision?.wait).toBe(false);
    expect(decision?.chosen.label).toBe("small");
  });

  it("counts room left in the budget a host sets above the agents slice", () => {
    // srv-2 on 1 Dec: an unlimited T3 slice inside a full 5 GiB user.slice, with 14 GiB available.
    const budgetFull = option("srv-2", {
      resources: {
        ...idle,
        availableMemoryBytes: 14 * GiB,
        agents: {
          running: 3,
          memoryCurrentBytes: 3 * GiB,
          budget: { usedBytes: 4.8 * GiB, limitBytes: 5 * GiB },
        },
      },
    });
    const decision = decidePlacement([budgetFull, option("dev-hauke")], now);
    expect(decision?.chosen.label).toBe("dev-hauke");
    expect(decision?.candidates.find((candidate) => candidate.label === "srv-2")).toMatchObject({
      note: "has 0.2 GiB free for agents, 1.4 per thread",
      agentMemory: { usedBytes: 4.8 * GiB, limitBytes: 5 * GiB },
    });
  });

  it("shows the memory of whichever limit leaves agents less room", () => {
    const tightSlice = option("srv-2", {
      resources: {
        ...idle,
        agents: {
          running: 1,
          memoryCurrentBytes: 3.9 * GiB,
          memoryMaxBytes: 4 * GiB,
          budget: { usedBytes: 4 * GiB, limitBytes: 10 * GiB },
        },
      },
    });
    expect(decidePlacement([tightSlice], now)?.candidates[0]?.agentMemory).toEqual({
      usedBytes: 3.9 * GiB,
      limitBytes: 4 * GiB,
    });
  });

  it("shows the memory of a machine Auto passes over", () => {
    const optedOut = option("m1", {
      weight: 0,
      resources: {
        ...idle,
        agents: { running: 0, memoryCurrentBytes: GiB, memoryMaxBytes: 8 * GiB },
      },
    });
    expect(decidePlacement([option("dev-hauke"), optedOut], now)?.candidates[1]).toMatchObject({
      note: "takes no placed work",
      agentMemory: { usedBytes: GiB, limitBytes: 8 * GiB },
    });
  });

  it("passes over a machine that refused the launch on arrival, and waits there only when none has room", () => {
    // srv-2 picked srv-1, which had two slots in srv-2's view, and srv-1 was full on arrival.
    const refusedSrv1 = option("srv-1", {}, { refused: "has 0.8 GiB free" });
    const smaller = option("tower", { weight: 25 });
    const decision = decidePlacement([refusedSrv1, smaller], now);
    expect(decision).toMatchObject({ wait: false, chosen: { label: "tower" } });
    expect(decision?.reason).toBe("srv-1 has 0.8 GiB free");
    const full = option("tower", { weight: 25, agentLimit: 1, runningAgents: 1 });
    expect(decidePlacement([refusedSrv1, full], now)).toMatchObject({
      wait: true,
      chosen: { label: "srv-1" },
      reason: "no machine has room; srv-1 has 0.8 GiB free",
    });
  });

  it("measures CPU by how long agents wait for it, not by the load CI adds", () => {
    // srv-2 on 4 Dec: Calder CI put the load at 28.7 on 12 CPUs; its agents waited 2.5% of the time.
    const ciBusy = (someAvg10: number) =>
      option("srv-2", {
        resources: {
          ...idle,
          cpuCount: 12,
          loadAverage: 28.7,
          agents: {
            running: 1,
            memoryCurrentBytes: GiB,
            cpuPressure: { someAvg10, someAvg60: someAvg10 },
          },
        },
      });
    expect(decidePlacement([ciBusy(2.5)], now)).toMatchObject({
      wait: false,
      chosen: { label: "srv-2" },
    });
    // Agents that do wait for CPU fill the host however the load reads.
    const decision = decidePlacement([ciBusy(31)], now);
    expect(decision?.wait).toBe(true);
    expect(decision?.candidates[0]?.note).toBe("at 31% CPU pressure");
    // A host that reports no agent CPU pressure is measured by its load, as before.
    const loadOnly = option("srv-1", { resources: { ...idle, cpuCount: 6, loadAverage: 8 } });
    expect(decidePlacement([loadOnly], now)?.candidates[0]?.note).toBe("at 100% CPU");
  });

  it("prefers a warm machine over a cold one with the same room", () => {
    const warm = option("dev-hauke");
    const cold = option("srv-2", {}, { warmth: 0.5 });
    expect(decidePlacement([cold, warm], now)?.chosen.label).toBe("dev-hauke");
  });
});

describe("agentMemoryNote", () => {
  it("starts a turn on an idle host whose heaviest idle world outgrew the agents' budget", () => {
    const budgetOutgrownByIdleWorld = (running: number): HostResourcesSnapshot => ({
      ...idle,
      availableMemoryBytes: 6.2 * GiB,
      agents: {
        running,
        memoryCurrentBytes: 192_237_568,
        budget: { limitBytes: 8_053_063_680, usedBytes: 95_576_064 },
        threadPeakBytes: 7_980_040_192,
      },
    });
    expect(
      agentMemoryNote({ resources: budgetOutgrownByIdleWorld(0), runningAgents: 0 }),
    ).toBeNull();
    const tower = option("tower", { resources: budgetOutgrownByIdleWorld(0) });
    expect(decidePlacement([tower], now)).toMatchObject({ wait: false, chosen: { slots: 1 } });
    const asksUser = option("tower", {
      resources: budgetOutgrownByIdleWorld(1),
      runningAgents: 1,
      agentsAwaitingUser: 1,
    });
    expect(decidePlacement([asksUser], now)?.wait).toBe(false);
    const roomyBusy = option("roomy", {
      resources: {
        ...idle,
        availableMemoryBytes: 20 * GiB,
        agents: { running: 1, memoryCurrentBytes: 1 * GiB, threadPeakBytes: 6 * GiB },
      },
      runningAgents: 1,
    });
    expect(decidePlacement([tower, roomyBusy], now)?.chosen.label).toBe("roomy");
    expect(agentMemoryNote({ resources: budgetOutgrownByIdleWorld(0), launchesInFlight: 1 })).toBe(
      "has 6.2 GiB free for agents, 7.4 per thread",
    );
    expect(
      agentMemoryNote({
        resources: { ...budgetOutgrownByIdleWorld(0), availableMemoryBytes: 1 * GiB },
      }),
    ).toBe("has 1.0 GiB free for agents, 1.4 per thread");
  });

  it("starts a turn beside one at work where half the budget is free, however high a thread peaked", () => {
    // tower on 24 Dec: two threads had peaked at 7.4 GiB of a 7.5 GiB budget, for minutes in a week.
    const tower = (usedGiB: number): HostResourcesSnapshot => ({
      ...idle,
      agents: {
        running: 1,
        memoryCurrentBytes: usedGiB * GiB,
        budget: { limitBytes: 7.5 * GiB, usedBytes: usedGiB * GiB },
        threadPeakBytes: 7.43 * GiB,
      },
    });
    const note = (usedGiB: number, runningAgents: number, launchesInFlight = 0) =>
      agentMemoryNote({
        resources: tower(usedGiB),
        runningAgents,
        launchesInFlight,
        threadMemoryBytes: 7.48 * GiB,
      });
    expect(note(1, 1)).toBeNull();
    expect(note(4.5, 1)).toBe("has 3.0 GiB free for agents, 3.8 per thread");
    // Seven of them at once would outgrow the budget together, so a burst stops at two.
    expect(note(1, 2)).toBe("has 6.5 GiB free for agents, 7.4 per thread");
    expect(note(1, 1, 1)).toBe("has 6.5 GiB free for agents, 7.4 per thread");
  });

  it("starts a turn where only idle agents hold the memory, as far as it can move to swap", () => {
    const heldByIdleAgents: HostResourcesSnapshot = {
      ...idle,
      swapFreeBytes: 8 * GiB,
      agents: {
        running: 2,
        memoryCurrentBytes: 7 * GiB,
        swappableBytes: 6 * GiB,
        budget: { limitBytes: 7.5 * GiB, usedBytes: 7 * GiB },
        threadPeakBytes: 7 * GiB,
      },
    };
    const note = "has 0.5 GiB free for agents, 1.4 per thread";
    expect(agentMemoryNote({ resources: heldByIdleAgents, runningAgents: 0 })).toBeNull();
    expect(
      agentMemoryNote({ resources: { ...heldByIdleAgents, swapFreeBytes: 0 }, runningAgents: 0 }),
    ).toBe(note);
    const full = option("full", {
      resources: {
        ...heldByIdleAgents,
        agents: {
          ...heldByIdleAgents.agents!,
          budget: { limitBytes: 7 * GiB, usedBytes: 7 * GiB },
        },
      },
    });
    expect(decidePlacement([full], now, 2 * GiB)?.wait).toBe(false);
    // What CI holds comes back when it ends, so it still holds a start back.
    expect(
      agentMemoryNote({
        resources: {
          ...heldByIdleAgents,
          availableMemoryBytes: 0.5 * GiB,
          agents: { running: 1, memoryCurrentBytes: 2 * GiB, swappableBytes: 0.2 * GiB },
        },
        runningAgents: 0,
      }),
    ).toBe(note);
    expect(
      agentMemoryNote({
        resources: { ...heldByIdleAgents, memoryPressure: { someAvg10: 30, someAvg60: 10 } },
        runningAgents: 0,
      }),
    ).toBe("at 30% memory pressure, 0.5 GiB free for agents");
  });
});

describe("refersToThisMachine", () => {
  it("keeps a launch here for host-local context, not for attachments or linked-machine references", () => {
    // Composers add image/file records beside attachments, and thread/environment records name an
    // environment by id; all of them travel with a placed launch.
    expect(
      refersToThisMachine([
        { kind: "image" },
        { kind: "file" },
        { kind: "thread" },
        { kind: "environment" },
      ]),
    ).toBe(false);
    expect(refersToThisMachine([{ kind: "thread" }, { kind: "terminal" }])).toBe(true);
  });
});

describe("referencedContextEnvironments", () => {
  it("returns distinct environment ids from thread and environment records only", () => {
    const a = EnvironmentId.make("env-a");
    const b = EnvironmentId.make("env-b");
    expect(
      referencedContextEnvironments([
        { kind: "image" },
        { kind: "thread", environmentId: a },
        { kind: "thread", environmentId: a },
        { kind: "environment", environmentId: b },
        { kind: "terminal", environmentId: EnvironmentId.make("env-ignored") },
      ]),
    ).toEqual([a, b]);
  });
});

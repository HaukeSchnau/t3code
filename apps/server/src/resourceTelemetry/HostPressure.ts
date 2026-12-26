import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** A PSI file's `some` line, as /proc/pressure/memory or a cgroup's cpu.pressure has it. */
export function parseMemoryPressure(text: string): HostResourcesSnapshot["memoryPressure"] {
  const match = /^some avg10=(\d+(?:\.\d+)?) avg60=(\d+(?:\.\d+)?) /m.exec(text);
  if (!match) return undefined;
  const someAvg10 = Number(match[1]);
  const someAvg60 = Number(match[2]);
  return someAvg10 <= 100 && someAvg60 <= 100 ? { someAvg10, someAvg60 } : undefined;
}

export function parseSwap(
  meminfo: string,
): Pick<HostResourcesSnapshot, "swapFreeBytes" | "swapTotalBytes"> {
  const total = /^SwapTotal:\s+(\d+) kB$/m.exec(meminfo)?.[1];
  const free = /^SwapFree:\s+(\d+) kB$/m.exec(meminfo)?.[1];
  if (total === undefined || free === undefined) return {};
  const swapTotalBytes = Number(total) * 1024;
  return { swapTotalBytes, swapFreeBytes: Math.min(Number(free) * 1024, swapTotalBytes) };
}

export function parseDarwinMemoryPressureLevel(
  output: string,
): HostResourcesSnapshot["memoryPressureLevel"] {
  switch (output.trim()) {
    case "1":
      return "normal";
    case "2":
      return "warning";
    case "4":
      return "critical";
    default:
      return undefined;
  }
}

// AgentScope names units `t3code-<name>-<8 hex>.scope`; these names are not agent sessions.
const SCOPE_UNIT = /^t3code-(.+)-[0-9a-f]{8}\.scope$/;
const NON_AGENT_SCOPES = new Set(["terminal", "watch", "preview-browser"]);

// A thread's own slice (agent-exec's `thread_slice`), which holds its agent, commands and dev servers.
const THREAD_SLICE = /^app-t3code-agents-t[0-9a-f]{20}\.slice$/;

function isAgentScope(entry: string): boolean {
  const name = SCOPE_UNIT.exec(entry)?.[1];
  return name !== undefined && !NON_AGENT_SCOPES.has(name);
}

/** Reads the agents slice's cgroup directory, whose per-server child slices hold the scopes. */
export const readAgentSlice = Effect.fn("HostPressure.readAgentSlice")(function* (
  directory: string,
  cgroupRoot = "/sys/fs/cgroup",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = (file: string) =>
    fs.readFileString(path.join(directory, file)).pipe(
      Effect.map((text) => text.trim()),
      Effect.orElseSucceed(() => ""),
    );
  const list = (dir: string) => fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
  const current = yield* read("memory.current");
  if (!/^\d+$/.test(current)) return undefined;
  const max = yield* read("memory.max");
  let running = 0;
  let swappableBytes = 0;
  /** How much more a cgroup may swap by its own limit; none when the limit can't be read. */
  const swapRoom = Effect.fnUntraced(function* (dir: string) {
    const [max, used] = yield* Effect.forEach(["memory.swap.max", "memory.swap.current"], (file) =>
      fs.readFileString(path.join(dir, file)).pipe(
        Effect.map((text) => text.trim()),
        Effect.orElseSucceed(() => ""),
      ),
    );
    if (max === "max") return Infinity;
    const room = Number.parseInt(max ?? "", 10) - Number.parseInt(used ?? "", 10);
    return Number.isNaN(room) ? 0 : Math.max(0, room);
  });
  // A capped session's scopes set `memory.swap.max` to 0 (AgentScope), so nothing in them can move.
  const addSwappable = Effect.fnUntraced(function* (scope: string) {
    const swapMax = yield* read(path.join(scope, "memory.swap.max"));
    if (swapMax === "" || swapMax === "0") return;
    const anonymous = /^anon (\d+)$/m.exec(yield* read(path.join(scope, "memory.stat")))?.[1];
    swappableBytes += Math.min(
      Number(anonymous ?? 0),
      yield* swapRoom(path.join(directory, scope)),
    );
  });
  const threadPeaks: Array<number> = [];
  for (const entry of yield* list(directory)) {
    if (entry.endsWith(".scope")) yield* addSwappable(entry);
    if (isAgentScope(entry)) running++;
    else if (entry.endsWith(".slice")) {
      const children = yield* list(path.join(directory, entry));
      running += children.filter(isAgentScope).length;
      for (const child of children) {
        if (child.endsWith(".scope")) yield* addSwappable(path.join(entry, child));
      }
      if (THREAD_SLICE.test(entry)) {
        const peak = yield* read(path.join(entry, "memory.peak"));
        if (/^\d+$/.test(peak)) threadPeaks.push(Number(peak));
      }
    }
  }
  // A host may budget agents above T3's slice, as fleet hosts do on user.slice.
  let budget: { usedBytes: number; limitBytes: number } | undefined;
  // Fleet hosts let T3's slice swap far less than the host has free.
  swappableBytes = Math.min(swappableBytes, yield* swapRoom(directory));
  for (
    let dir = path.dirname(directory);
    dir.startsWith(`${cgroupRoot}/`);
    dir = path.dirname(dir)
  ) {
    swappableBytes = Math.min(swappableBytes, yield* swapRoom(dir));
    const read = (file: string) =>
      fs.readFileString(path.join(dir, file)).pipe(Effect.orElseSucceed(() => ""));
    const limit = (yield* read("memory.max")).trim();
    const used = (yield* read("memory.current")).trim();
    if (!/^\d+$/.test(limit) || !/^\d+$/.test(used)) continue;
    const cache = /^inactive_file (\d+)$/m.exec(yield* read("memory.stat"))?.[1] ?? "0";
    const usedBytes = Math.max(0, Number(used) - Number(cache));
    const limitBytes = Number(limit);
    if (budget === undefined || limitBytes - usedBytes < budget.limitBytes - budget.usedBytes) {
      budget = { usedBytes, limitBytes };
    }
  }
  // A typical thread's worst moment: an agent is cheap while it reads and expensive while it
  // builds or runs browser tests, which its slice's peak remembers along with its dev servers.
  const sortedPeaks = threadPeaks.toSorted((left, right) => left - right);
  const threadPeak = sortedPeaks[Math.ceil(sortedPeaks.length * 0.75) - 1];
  const cpuPressure = parseMemoryPressure(yield* read("cpu.pressure"));
  return {
    running,
    memoryCurrentBytes: Number(current),
    ...(swappableBytes === 0 ? {} : { swappableBytes }),
    ...(/^\d+$/.test(max) ? { memoryMaxBytes: Number(max) } : {}),
    ...(budget === undefined ? {} : { budget }),
    ...(threadPeak === undefined ? {} : { threadPeakBytes: threadPeak }),
    ...(cpuPressure === undefined ? {} : { cpuPressure }),
  } satisfies HostResourcesSnapshot["agents"];
});

const THREAD_SLICE_KEY = /^app-t3code-agents-t([0-9a-f]{20})\.slice$/;

/** One thread's own slice: what it holds now and the most it ever held. */
export interface ThreadSliceMemory {
  /** The 20 hex digits of the thread's world key (`worldThreadKey`). */
  readonly key: string;
  readonly currentBytes: number;
  readonly peakBytes: number;
}

/** The memory of each thread's own slice in the agents slice's cgroup directory. */
export const readThreadSlices = Effect.fn("HostPressure.readThreadSlices")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = (file: string) =>
    fs.readFileString(path.join(directory, file)).pipe(
      Effect.map((text) => text.trim()),
      Effect.orElseSucceed(() => ""),
    );
  const slices: Array<ThreadSliceMemory> = [];
  for (const entry of yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))) {
    const key = THREAD_SLICE_KEY.exec(entry)?.[1];
    if (key === undefined) continue;
    const current = yield* read(path.join(entry, "memory.current"));
    const peak = yield* read(path.join(entry, "memory.peak"));
    if (!/^\d+$/.test(current) || !/^\d+$/.test(peak)) continue;
    slices.push({ key, currentBytes: Number(current), peakBytes: Number(peak) });
  }
  return slices;
});

// Fork (patches/fleet-placement.md): how placement scores machines for a new thread.
import type { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import type {
  PlacementCandidate,
  PlacementReport,
  ThreadPlacement,
  ThreadRoomWait,
} from "@t3tools/contracts/placement";

const GiB = 1024 ** 3;
// srv-2 held 15 agents in about 21 GB of RAM and swap when systemd-oomd started killing them.
const AGENT_MEMORY_BYTES = 1.4 * GiB;
// What a starting agent may use before its memory shows. On dev-hauke, 99% of 1,994 turns grew by
// less than 2.41 GiB in their first minute (17 to 24 Dec).
const STARTING_AGENT_BYTES = 2.5 * GiB;
// PSI memory `some` read 65 to 92 on srv-2 while agents were killed, under 2 on idle machines.
// systemd-oomd kills at 60 by default, so stop placing work well before that.
const MEMORY_PRESSURE_LIMIT = 20;
// How often agents may wait for a CPU before a host takes no more: on 4 Dec agents on dev-hauke
// waited 15 to 20% of the time at a load of 114 on 24 CPUs, and srv-2's 2.5% under CI's 28.7 on 12.
const CPU_PRESSURE_LIMIT = 20;
/** A report older than this, by the reader's clock, no longer describes the machine. */
const PLACEMENT_REPORT_FRESH_MS = 15_000;

export interface AgentLoad {
  readonly resources: HostResourcesSnapshot;
  /** Agents the host runs now, when it counts them itself. */
  readonly runningAgents?: number;
  /** Of those, the ones whose turn waits for the user, who may be away for hours. */
  readonly agentsAwaitingUser?: number | undefined;
  /** Launches that will start an agent there soon. */
  readonly launchesInFlight?: number;
  /** Of those, the turns whose agent just started or is about to. */
  readonly startingAgents?: number | undefined;
  readonly agentLimit?: number | null;
  /** A T3 release waits for the host to go idle; it has no room until the release lands. */
  readonly updating?: boolean | undefined;
  /**
   * What the thread needs at its worst with its delegated tasks. A host admits it by this when it
   * is less than the host's own measure, never by more, and ranks hosts by how many such threads
   * fit.
   */
  readonly threadMemoryBytes?: number | undefined;
}

/**
 * What a thread's active run waits for on its machine, or null: a placed thread whose first run has
 * not prepared yet, or a run whose agent waits for memory before it starts.
 */
export function roomWaitOf(
  thread: {
    readonly placement?: ThreadPlacement | null | undefined;
    readonly roomWait?: ThreadRoomWait | null | undefined;
  },
  run: { readonly id: RunId | null; readonly status: string | null | undefined } | undefined,
): ThreadRoomWait | null {
  if (run === undefined || run.id === null) return null;
  const { placement, roomWait } = thread;
  if (placement?.waitingSince != null && run.status === "preparing") {
    const { waitingSince: since, label, reason } = placement;
    return { runId: run.id, since, label, reason };
  }
  return roomWait?.runId === run.id && run.status === "starting" ? roomWait : null;
}

const PORTABLE_CONTEXT_KINDS = new Set(["image", "file", "thread", "environment"]);

/**
 * Whether a message's context refers to this machine, such as its terminal or its preview. Image
 * and file records name attachments that travel with a placed launch; thread and environment
 * records name an environment by id and work from any linked machine.
 */
export const refersToThisMachine = (records: ReadonlyArray<{ readonly kind: string }>) =>
  records.some((record) => !PORTABLE_CONTEXT_KINDS.has(record.kind));

/** Distinct environment ids named by thread or environment context records. */
export function referencedContextEnvironments(
  records: ReadonlyArray<{
    readonly kind: string;
    readonly environmentId?: EnvironmentId | undefined;
  }>,
): ReadonlyArray<EnvironmentId> {
  const ids = new Set<EnvironmentId>();
  for (const record of records) {
    if (
      (record.kind === "thread" || record.kind === "environment") &&
      record.environmentId !== undefined
    ) {
      ids.add(record.environmentId);
    }
  }
  return [...ids].sort();
}

/** Why the host is past its memory-pressure limit, where its running agents risk being killed. */
export function memoryPressureNote(resources: HostResourcesSnapshot): string | null {
  const { memoryPressure, memoryPressureLevel } = resources;
  const pressure = memoryPressure
    ? Math.max(memoryPressure.someAvg10, memoryPressure.someAvg60)
    : 0;
  if (pressure >= MEMORY_PRESSURE_LIMIT) return `at ${Math.round(pressure)}% memory pressure`;
  if (memoryPressureLevel !== undefined && memoryPressureLevel !== "normal") {
    return `at ${memoryPressureLevel} memory pressure`;
  }
  return null;
}

/**
 * What agents have left (the least of `MemAvailable`, the agents slice's headroom and the budget
 * above it), what one thread is admitted by, and how many fit after launches in flight.
 */
function agentMemoryRoom(load: AgentLoad) {
  const { agents } = load.resources;
  let memoryRoom = load.resources.availableMemoryBytes;
  let agentMemory = AGENT_MEMORY_BYTES;
  if (agents) {
    if (agents.memoryMaxBytes !== undefined) {
      memoryRoom = Math.min(memoryRoom, agents.memoryMaxBytes - agents.memoryCurrentBytes);
    }
    if (agents.budget !== undefined) {
      memoryRoom = Math.min(memoryRoom, agents.budget.limitBytes - agents.budget.usedBytes);
    }
    if (agents.running > 0) {
      agentMemory = Math.max(agentMemory, agents.memoryCurrentBytes / agents.running);
    }
    // An agent's average now hides its peaks; a thread's slice remembers them.
    agentMemory = Math.max(agentMemory, agents.threadPeakBytes ?? 0);
  }
  // A project whose threads need less than the host's heaviest is sized by its own: on 6 Dec tower
  // showed 3.9 GiB free and no slot. One that needs more still gets in where the host's own
  // measure admits it, and ranks by its own size below.
  const threadMemory =
    load.threadMemoryBytes === undefined
      ? agentMemory
      : Math.max(AGENT_MEMORY_BYTES, load.threadMemoryBytes);
  const admitMemory = Math.min(agentMemory, threadMemory);
  // Launches on their way are sized by the host's own measure; their projects aren't known here.
  const starting = load.startingAgents ?? 0;
  const held =
    Math.max(0, (load.launchesInFlight ?? 0) - starting) * agentMemory +
    starting * Math.min(agentMemory, STARTING_AGENT_BYTES);
  const roomLeft = memoryRoom - held;
  const memorySlots = Math.floor(roomLeft / admitMemory);
  // Runs decide this where the host counts them, not live agent processes: an idle session's
  // process can stay for hours, and no turn that ends would free the memory a start waits for.
  const agentsAtWork =
    (load.runningAgents ?? agents?.running ?? 0) - (load.agentsAwaitingUser ?? 0);
  if (memorySlots < 1 && agentsAtWork <= 0 && (load.launchesInFlight ?? 0) === 0) {
    // What idle agents hold moves to swap as the new one grows.
    const slotRoom =
      roomLeft + Math.min(load.resources.swapFreeBytes ?? 0, agents?.swappableBytes ?? 0);
    return {
      memoryRoom,
      held,
      threadMemory,
      admitMemory: AGENT_MEMORY_BYTES,
      roomLeft: slotRoom,
      memorySlots: slotRoom >= AGENT_MEMORY_BYTES ? 1 : 0,
    };
  }
  return { memoryRoom, held, threadMemory, admitMemory, roomLeft, memorySlots };
}

const gibibytes = (bytes: number) => (Math.max(0, bytes) / GiB).toFixed(1);

function memoryFullNote(memory: ReturnType<typeof agentMemoryRoom>): string {
  const held = memory.held > 0 ? `, ${gibibytes(memory.held)} needed by other starts` : "";
  return `has ${gibibytes(memory.memoryRoom)} GiB free for agents${held}, ${gibibytes(memory.admitMemory)} per thread`;
}

/**
 * Why one more agent does not fit in this host's memory, or null when it does: `freeAgentSlots`'s
 * memory bounds, without its CPU, agent-limit and release bounds. Every agent start waits for it
 * (patches/fleet-placement.md); a start that waits for a CPU or a release would protect nothing,
 * since neither kills work.
 */
export function agentMemoryNote(load: AgentLoad): string | null {
  const memory = agentMemoryRoom(load);
  const pressured = memoryPressureNote(load.resources);
  if (pressured !== null)
    return `${pressured}, ${gibibytes(memory.memoryRoom)} GiB free for agents`;
  return memory.memorySlots < 1 ? memoryFullNote(memory) : null;
}

/**
 * How many more agents fit, by memory, idle cores and the host's own limit, with why none does.
 * Launches in flight have not used memory or CPU yet, so they count against every bound. A host
 * with a free slot is admissible; `preference` also scales its slots down as memory pressure rises,
 * so a calmer host wins a tie.
 */
export function freeAgentSlots(load: AgentLoad): {
  slots: number;
  preference: number;
  note: string | null;
} {
  const { resources } = load;
  const { memoryPressure, agents } = resources;
  const inFlight = load.launchesInFlight ?? 0;
  const none = (note: string) => ({ slots: 0, preference: 0, note });
  if (load.updating === true) return none("is updating");
  const pressured = memoryPressureNote(resources);
  if (pressured !== null) return none(pressured);
  const memoryPressurePercent = memoryPressure
    ? Math.max(memoryPressure.someAvg10, memoryPressure.someAvg60)
    : 0;
  // How often agents wait for a CPU, where the host reports it. CI in a batch slice raises the
  // load average for as long as it runs, while agents beside it still get their CPU.
  const agentCpuPressure = agents?.cpuPressure
    ? Math.max(agents.cpuPressure.someAvg10, agents.cpuPressure.someAvg60)
    : undefined;
  if (agentCpuPressure !== undefined && agentCpuPressure >= CPU_PRESSURE_LIMIT) {
    return none(`at ${Math.round(agentCpuPressure)}% CPU pressure`);
  }
  // Elsewhere the load average: it follows sustained work such as a nightly backup; one sample
  // only a moment.
  const cpuBusy =
    agentCpuPressure !== undefined
      ? 0
      : resources.loadAverage !== undefined && resources.cpuCount > 0
        ? Math.min(1, resources.loadAverage / resources.cpuCount)
        : resources.cpuUtilization;
  if (cpuBusy === null || resources.cpuCount <= 0) return none("reports no CPU load");
  if (cpuBusy >= 0.95) return none(`at ${Math.round(cpuBusy * 100)}% CPU`);
  const running = load.runningAgents ?? agents?.running ?? 0;
  if (load.agentLimit != null && running + inFlight >= load.agentLimit) {
    return none(`at its limit of ${load.agentLimit} agents`);
  }
  const memory = agentMemoryRoom(load);
  const { threadMemory, roomLeft, memorySlots } = memory;
  if (memorySlots < 1) return none(memoryFullNote(memory));
  const cpuSlots = resources.cpuCount * (1 - cpuBusy) - inFlight;
  if (cpuSlots < 1) return none("has no idle cores");
  const limitSlots =
    load.agentLimit == null ? Number.POSITIVE_INFINITY : load.agentLimit - running - inFlight;
  const slots = Math.min(memorySlots, cpuSlots, limitSlots);
  const strain = Math.max(
    memoryPressurePercent / MEMORY_PRESSURE_LIMIT,
    (agentCpuPressure ?? 0) / CPU_PRESSURE_LIMIT,
  );
  // How many threads like this one fit. Above zero wherever one more fits, so it ranks admissible
  // hosts without ruling one out.
  const fits =
    load.threadMemoryBytes === undefined
      ? slots
      : Math.min(roomLeft / threadMemory, cpuSlots, limitSlots);
  return { slots, preference: fits * (1 - strain), note: null };
}

export interface PlacementOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** The machine's last report, with when this reader received it. */
  readonly report: PlacementReport | null;
  readonly receivedAt: number;
  /** Launches the reader sent there that the report may not show yet. */
  readonly sentLaunches: number;
  /** 1 warm, below 1 cold, or why the machine cannot take this thread at all. */
  readonly warmth: number | { readonly unavailable: string };
  /**
   * Why the machine refused this launch when it arrived: it has no room for it, though the thread
   * may still wait there when no machine has room.
   */
  readonly refused?: string | undefined;
}

/** What agents hold against whichever limit leaves them less room, as the slots count it. */
function agentMemoryOf(
  agents: AgentLoad["resources"]["agents"],
): { readonly usedBytes: number; readonly limitBytes: number } | undefined {
  if (agents === undefined) return undefined;
  const slice =
    agents.memoryMaxBytes === undefined
      ? undefined
      : { usedBytes: agents.memoryCurrentBytes, limitBytes: agents.memoryMaxBytes };
  const room = (memory: { usedBytes: number; limitBytes: number }) =>
    memory.limitBytes - memory.usedBytes;
  return slice === undefined || (agents.budget !== undefined && room(agents.budget) <= room(slice))
    ? agents.budget
    : slice;
}

export interface PlacementDecision {
  readonly chosen: PlacementCandidate;
  /** No machine has room; the thread waits on `chosen`. */
  readonly wait: boolean;
  readonly reason: string;
  readonly candidates: ReadonlyArray<PlacementCandidate>;
}

/**
 * Picks the machine with the highest weight × free agent slots × warmth. A machine past its
 * pressure limit has no slots. When none has room, the thread waits on the machine it would
 * prefer by weight and warmth, behind the fewest others.
 */
export function decidePlacement(
  options: ReadonlyArray<PlacementOption>,
  now: number,
  /** What the thread needs with its delegated tasks, when its project's history says. */
  threadMemoryBytes?: number,
): PlacementDecision | null {
  const scored = options.map((option) => {
    const { report } = option;
    const fresh =
      report !== null &&
      now - option.receivedAt <= PLACEMENT_REPORT_FRESH_MS &&
      option.receivedAt <= now + 5_000;
    // Shown for every machine with a fresh report, also one Auto passes over.
    const agentMemory = fresh ? agentMemoryOf(report.resources.agents) : undefined;
    const base = {
      environmentId: option.environmentId,
      label: option.label,
      ...(agentMemory === undefined ? {} : { agentMemory }),
    };
    if (typeof option.warmth !== "number") {
      return {
        ...base,
        score: 0,
        slots: 0,
        warmth: 0,
        admissible: false,
        note: option.warmth.unavailable,
        preference: 0,
        queue: 0,
      };
    }
    if (!fresh) {
      return {
        ...base,
        score: 0,
        slots: 0,
        warmth: option.warmth,
        admissible: false,
        note: "sent no recent load report",
        preference: 0,
        queue: 0,
      };
    }
    const weight = report.weight ?? 0;
    if (weight <= 0) {
      return {
        ...base,
        score: 0,
        slots: 0,
        warmth: option.warmth,
        admissible: false,
        note: "takes no placed work",
        preference: 0,
        queue: 0,
      };
    }
    const { slots, preference, note } =
      option.refused === undefined
        ? freeAgentSlots({
            resources: report.resources,
            runningAgents: report.runningAgents,
            agentsAwaitingUser: report.agentsAwaitingUser,
            launchesInFlight: report.launchesInFlight + report.waiting + option.sentLaunches,
            startingAgents: report.startingAgents,
            agentLimit: report.agentLimit,
            updating: report.updating,
            threadMemoryBytes,
          })
        : { slots: 0, preference: 0, note: option.refused };
    const score = weight * preference * option.warmth;
    return {
      ...base,
      score,
      slots,
      warmth: option.warmth,
      admissible: slots >= 1,
      note: note ?? (option.warmth < 1 ? "has no copy of the repository yet" : null),
      // A thread waits for room there only where it can start right after the release lands; a
      // clone would begin before the wait, and the restart could cut it off.
      preference: report.updating === true && option.warmth < 1 ? 0 : weight * option.warmth,
      queue: report.waiting + option.sentLaunches,
    };
  });
  const candidates = scored.map(
    ({ preference: _preference, queue: _queue, ...candidate }) => candidate,
  );
  const best = scored.reduce<(typeof scored)[number] | null>(
    (top, candidate) =>
      candidate.admissible && candidate.score > (top?.score ?? 0) ? candidate : top,
    null,
  );
  // The machine the thread would go to if every machine were idle.
  const preferred = scored.reduce<(typeof scored)[number] | null>(
    (top, candidate) =>
      candidate.preference > 0 &&
      (top === null ||
        candidate.preference / (1 + candidate.queue) > top.preference / (1 + top.queue))
        ? candidate
        : top,
    null,
  );
  if (best !== null) {
    const chosen = candidates[scored.indexOf(best)]!;
    const passedOver =
      preferred !== null && preferred !== best && preferred.note !== null ? preferred : null;
    return {
      chosen,
      wait: false,
      reason:
        passedOver === null
          ? `${Math.floor(best.slots)} free agent ${Math.floor(best.slots) === 1 ? "slot" : "slots"}`
          : `${passedOver.label} ${passedOver.note}`,
      candidates,
    };
  }
  if (preferred === null) return null;
  return {
    chosen: candidates[scored.indexOf(preferred)]!,
    wait: true,
    reason:
      preferred.note === null
        ? "no machine has room"
        : `no machine has room; ${preferred.label} ${preferred.note}`,
    candidates,
  };
}

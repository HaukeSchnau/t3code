// oxlint-disable effecttsgo/node-builtin-import -- unit names and RAM size come from the host.
import * as NodeCrypto from "node:crypto";
import {
  type AgentControlGroups,
  type AgentProcess,
  AgentScope,
  type AgentScopeCommand,
  agentScopeCommand,
  type AgentScopeShape,
  type AgentSystemdScope,
  agentToolScopes,
  agentToolScopeScript,
} from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as MacProcessEnvironment from "./macProcessEnvironment.ts";
import * as ProviderProcesses from "./providerProcesses.ts";
import { type WindowsKillJob, windowsKillJob } from "./windowsJob.ts";

export const AGENT_SLICE = "app-t3code-agents.slice";
// Owns every agent slice and competes with the server's unit or scope under app.slice.
const AGENTS_PARENT_SLICE = "app-t3code.slice";
// Low weights yield CPU and disk to the server under contention, where the user manager
// has those controllers: current systemd delegates cpu, rarely io. TasksMax keeps agents
// below logind's 33% per-user task limit, leaving forks for the server.
const AGENTS_PARENT_PROPERTIES = ["CPUWeight=10", "IOWeight=10", "TasksMax=25%"];

const ownerKey = (stateDir: string) =>
  NodeCrypto.createHash("sha256").update(stateDir).digest("hex").slice(0, 12);

export function ownedAgentSlice(stateDir: string): string {
  return `app-t3code-agents-${ownerKey(stateDir)}.slice`;
}

const GiB = 1024 ** 3;

/**
 * Agents leave about 6 GB free before throttling and 4 GB before an OOM kill (at
 * least half and three quarters of RAM go to agents) so the server and sshd keep
 * working. Without swap, MemoryHigh stalls every agent and never reaches the kill.
 */
function agentSliceMemoryLimits(totalBytes: number, hasSwap: boolean) {
  return {
    high: hasSwap ? Math.max(totalBytes - 6 * GiB, Math.floor(totalBytes / 2)) : "infinity",
    max: Math.max(totalBytes - 4 * GiB, Math.floor(totalBytes * 0.75)),
  };
}

/**
 * Each session may use a quarter of RAM, at least 4 GiB, so a runaway tool is
 * killed inside its own session instead of taking the slice or the host with
 * it. A host that budgets memory for other work sets the limits in systemd
 * sizes such as `10G`.
 */
export function agentMemoryLimits(totalBytes: number, hasSwap: boolean, env: NodeJS.ProcessEnv) {
  const slice = agentSliceMemoryLimits(totalBytes, hasSwap);
  return {
    high: env.T3CODE_AGENT_MEMORY_HIGH || slice.high,
    max: env.T3CODE_AGENT_MEMORY_MAX || slice.max,
    session:
      env.T3CODE_AGENT_SESSION_MEMORY_MAX ||
      Math.min(Math.max(Math.floor(totalBytes / 4), 4 * GiB), slice.max),
  };
}

/**
 * A session's cap as systemd-run properties. The cap counts RAM only, so without a swap limit a
 * scope grows past it into the slice's swap: on 4 Dec a Claude session's scope on dev-hauke held
 * 7.7 GB of swap beside 7.1 GB under its 8 GiB cap, and the slice ran out before the scope did. A
 * host that leaves sessions uncapped (`infinity`) gets neither limit, so a session may swap too.
 */
function sessionCap(max: number | string): ReadonlyArray<string> {
  return max === "infinity" ? [] : [`--property=MemoryMax=${max}`, "--property=MemorySwapMax=0"];
}

/**
 * A session whose process holds more than this starts its next turn in a fresh process, even
 * below half its cap. On 2 Dec dev-hauke's agents ran out of memory with Claude sessions of 1 to
 * 2.4 GB, while its 8 GiB cap put half at 4 GiB.
 */
const DEFAULT_SESSION_RECYCLE_AT = 1.5 * GiB;

const SIZE_UNITS: Record<string, number> = { "": 1, K: 1024, M: 1024 ** 2, G: GiB, T: 1024 ** 4 };

/**
 * The host's `T3CODE_AGENT_SESSION_RECYCLE_AT`: one size, in bytes or with a K, M, G or T suffix
 * (`1536M`, `1.5G`), or `infinity` to recycle at half the cap only. Undefined when it is not one.
 */
export function sessionRecycleAt(env: NodeJS.ProcessEnv): number | undefined {
  const setting = env.T3CODE_AGENT_SESSION_RECYCLE_AT?.trim();
  if (!setting) return DEFAULT_SESSION_RECYCLE_AT;
  if (setting === "infinity") return Number.POSITIVE_INFINITY;
  const match = /^(\d+(?:\.\d+)?)([KMGT]?)$/.exec(setting);
  const bytes = match === null ? Number.NaN : Number(match[1]) * SIZE_UNITS[match[2]!]!;
  return Number.isFinite(bytes) && bytes >= 1 ? Math.floor(bytes) : undefined;
}

/** An OOM score adjustment as `systemctl show` prints it; undefined unless one. */
export function parseOomScoreAdjust(text: string): number | undefined {
  const value = text.trim();
  if (!/^-?\d+$/.test(value)) return undefined;
  const score = Number(value);
  return score >= -1000 && score <= 1000 ? score : undefined;
}

export interface ScopeState {
  readonly loadState: string;
  readonly activeState: string;
  readonly result: string;
  readonly oomPolicy: string;
  readonly oomKills: number | undefined;
  readonly populated: boolean | undefined;
  readonly controlGroup: string;
  /** Kills by systemd-oomd, which takes the whole scope; read only where a kill matters. */
  readonly oomdKills?: number;
}

/** Pipes can close before systemd records oom-kill; stopping, empty or OOM-counted scopes remain pending. */
function classifyScope(state: ScopeState): "oom-killed" | "gone" | "running" | "stopping" {
  if (state.result === "oom-kill" || (state.oomdKills ?? 0) > 0) return "oom-killed";
  if (
    state.loadState !== "loaded" ||
    state.activeState === "inactive" ||
    state.activeState === "failed"
  ) {
    return "gone";
  }
  // A continuing scope records no OOM result, so there is none to wait for.
  if (state.oomPolicy === "continue") {
    return state.activeState === "deactivating" || state.populated === false ? "gone" : "running";
  }
  if (
    state.activeState === "deactivating" ||
    (state.oomKills ?? 0) > 0 ||
    state.populated === false
  ) {
    return "stopping";
  }
  return "running";
}

function parseKeyValues(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const index = line.indexOf("=");
    if (index > 0) values.set(line.slice(0, index), line.slice(index + 1).trim());
  }
  return values;
}

function parseCgroupCounter(text: string, key: string): number | undefined {
  const match = new RegExp(`^${key} (\\d+)$`, "m").exec(text);
  return match === null ? undefined : Number(match[1]);
}

// systemd's default 90 s stop timeout would outlast our leftover-agent wait.
// Delegation lets rootless containers (Podman, kind) manage their own cgroups.
const SCOPE_OPTIONS = ["--property=TimeoutStopSec=10s", "--property=Delegate=yes"];
// An emptied OOMPolicy=continue scope unloads as a success and takes memory.events with it.
// This sleeper keeps it loaded until stop() has read the count. System directories come
// first so a hung mount in the inherited PATH cannot stall the launch.
const HOLD_SCRIPT = [
  "PATH=/usr/bin:/bin${PATH:+:$PATH} setsid sleep 2147483647 </dev/null >/dev/null 2>&1 &",
  'exec "$@"',
].join("\n");
// SD_MESSAGE_UNIT_OOMD_KILL, which the user manager logs for a unit systemd-oomd killed.
const OOMD_KILL_MESSAGE_ID = "d989611b15e44c9dbf31e3c81256e4ed";
// The desktop app and the service launcher SIGKILL the server 5 s after asking it to quit.
const SHUTDOWN_STOP_GRACE = "2 seconds";
// Past TimeoutStopSec, when systemd has killed whatever ignored the stop.
const STOPPED_UNIT_RETENTION = "15 seconds";
const STOP_RETRY_INTERVAL = "5 seconds";
const STOP_RETRY_ATTEMPTS = 5;
const STOPPING_POLL_INTERVAL = "100 millis";
const STOPPING_POLL_ATTEMPTS = 20;
const CLEAR_FAILED_INTERVAL = "1 second";
const CLEAR_FAILED_ATTEMPTS = 120;
const MAX_TRACKED_THREADS = 500;

const unitName = (name: string, suffix: string) =>
  `t3code-${name}-${NodeCrypto.randomUUID().slice(0, 8)}.${suffix}`;

// A job is created only once the agent runs, so a unit that is never held costs nothing.
function makeWindows(): AgentScopeShape {
  const jobs = new Map<string, WindowsKillJob>();
  return {
    ...AgentScope.defaultValue(),
    wrap: ({ command, args, name }) =>
      Effect.sync(() => ({ command, args, unit: unitName(name, "job") })),
    hold: (unit, pid) =>
      Effect.sync(() => {
        const existing = jobs.get(unit);
        if (existing) {
          existing.add(pid);
          return;
        }
        const job = windowsKillJob(pid);
        if (job !== undefined) jobs.set(unit, job);
      }),
    windowsJobPids: (unit) => jobs.get(unit)?.pids() ?? [],
    stop: (unit, options) => {
      const stopJob = Effect.sync(() => {
        const job = jobs.get(unit);
        jobs.delete(unit);
        job?.stop();
      });
      return options?.stopDelay === undefined ? stopJob : Effect.delay(stopJob, options.stopDelay);
    },
  };
}

// macOS has no scope or job to hold a process tree. A launch is marked with this variable
// instead: its descendants inherit it, and keep it once launchd adopts them.
const MAC_UNIT_VARIABLE = "T3CODE_AGENT_SCOPE_UNIT";
// One pass serves every agent that ended meanwhile, after their jobs had time to end themselves.
const MAC_REAP_DELAY = "2 seconds";
const MAC_TERMINATE_GRACE = "2 seconds";
const MAC_READ_CHUNK = 64;

/**
 * Whether an executable is an app the user sees, as opposed to a job. A runtime in a framework's
 * helper bundle is a job: `Python3.framework/…/Python.app/Contents/MacOS/Python`, also under
 * `Xcode.app`.
 */
export function isMacApp(executable: string): boolean {
  return /\.app\/Contents\/MacOS\/[^/]+$/i.test(executable) && !/\.framework\//i.test(executable);
}

type MacProcessTable = ReadonlyMap<number, { readonly ppid: number; readonly startedAt: number }>;

/** Parses the C-locale, UTC output of `ps -o pid=,ppid=,lstart=`. */
function parseMacProcessTable(table: string): MacProcessTable {
  const rows = new Map<number, { readonly ppid: number; readonly startedAt: number }>();
  for (const line of table.split("\n")) {
    const [pid, ppid, ...started] = line.trim().split(/\s+/);
    const startedAt = Date.parse(`${started.join(" ")} GMT`);
    if (!Number.isNaN(startedAt)) rows.set(Number(pid), { ppid: Number(ppid), startedAt });
  }
  return rows;
}

/** A process and its ancestors, up to the one launchd runs. */
function macLineage(table: MacProcessTable, pid: number): ReadonlyArray<number> {
  const lineage = [pid];
  for (;;) {
    const parent = table.get(lineage.at(-1)!)?.ppid;
    if (parent === undefined || parent === 1 || !table.has(parent) || lineage.includes(parent))
      return lineage;
    lineage.push(parent);
  }
}

/**
 * The processes of every tree whose root launchd runs and that started since `since`. What an
 * ended agent left is among them: launchd adopts it, and it is younger than the agent.
 */
export function macTreesStartedSince(table: MacProcessTable, since: number): ReadonlyArray<number> {
  return [...table.keys()].filter((pid) => {
    const root = table.get(macLineage(table, pid).at(-1)!)!;
    return root.ppid === 1 && root.startedAt >= since;
  });
}

/**
 * The marked processes to stop, with the children they started. An app the agent opened stays,
 * with everything under it, even when a job launched it and still waits for it. So does a process
 * whose executable, or an ancestor's, cannot be read.
 */
export function selectMacJobs(
  table: MacProcessTable,
  marked: ReadonlyArray<number>,
  executables: ReadonlyMap<number, string>,
): ReadonlyArray<number> {
  const isJob = (pid: number) => {
    const executable = executables.get(pid);
    return executable !== undefined && !isMacApp(executable);
  };
  const jobs = new Set(marked.filter((pid) => macLineage(table, pid).every(isJob)));
  // SIP hides the environment of Apple's own tools, such as a `/bin/sleep` a job waits on.
  const children = Map.groupBy(table, ([, row]) => row.ppid);
  for (const parent of jobs) {
    for (const [pid] of children.get(parent) ?? []) if (isJob(pid)) jobs.add(pid);
  }
  return [...jobs];
}

const makeMac = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const runner = yield* ProcessRunner.ProcessRunner;
  const layerScope = yield* Effect.scope;
  const roots = new Map<number, AgentProcess>();
  /** When each running unit was launched, then when each ended unit was, until the next pass. */
  const launched = new Map<string, number>();
  const ended = new Map<string, number>();
  let passScheduled = false;

  // Each read is a synchronous sysctl, so a long list is read in parts between other work.
  const readLaunches = (pids: ReadonlyArray<number>) =>
    Effect.forEach(Arr.chunksOf(pids, MAC_READ_CHUNK), (chunk) =>
      MacProcessEnvironment.readMacProcessLaunches(chunk, MAC_UNIT_VARIABLE).pipe(
        Effect.tap(() => Effect.yieldNow),
      ),
    ).pipe(Effect.map((parts) => new Map(parts.flatMap((part) => [...part]))));

  const signal = (pids: ReadonlyArray<number>, name: NodeJS.Signals) => {
    for (const pid of pids) {
      try {
        process.kill(pid, name);
      } catch {}
    }
  };

  const listProcesses = runner
    .run({
      command: "/bin/ps",
      args: ["-x", "-o", "pid=,ppid=,lstart="],
      env: { LC_ALL: "C", TZ: "UTC0" },
      timeout: "5 seconds",
    })
    .pipe(
      Effect.map((listed) => (listed.code === 0 ? parseMacProcessTable(listed.stdout) : undefined)),
      Effect.orElseSucceed(() => undefined),
    );

  const reap = Effect.fn("agentScope.reapMacJobs")(function* (
    units: ReadonlyMap<string, number>,
    grace = true,
  ) {
    if (units.size === 0) return;
    const table = yield* listProcesses;
    if (table === undefined) return;
    // `lstart` has whole seconds.
    const since = Math.min(...units.values()) - 1000;
    const candidates = macTreesStartedSince(table, since).filter((pid) => pid !== process.pid);
    const launches = yield* readLaunches(candidates);
    const marked = candidates.filter((pid) => units.has(launches.get(pid)?.value ?? ""));
    if (marked.length === 0) return;
    const jobs = selectMacJobs(
      table,
      marked,
      new Map([...launches].map(([pid, launch]) => [pid, launch.executable])),
    );
    if (jobs.length === 0) return;

    yield* Effect.logInfo("Stopping processes an agent left running", {
      units: [...units.keys()],
      pids: jobs,
    });
    signal(jobs, "SIGTERM");
    if (!grace) return;
    yield* Effect.sleep(MAC_TERMINATE_GRACE);
    // A pid may be another process by now: only one that started before the pass is the same.
    const remaining = yield* listProcesses;
    signal(
      jobs.filter((pid) => remaining?.get(pid)?.startedAt === table.get(pid)?.startedAt),
      "SIGKILL",
    );
  });

  const takeEnded = () => {
    passScheduled = false;
    const units = new Map(ended);
    ended.clear();
    return units;
  };
  // Agents the server closes while it shuts down have no later pass. Shutdown does not wait
  // for their jobs to end.
  yield* Effect.addFinalizer(() => reap(takeEnded(), false));

  return {
    ...AgentScope.defaultValue(),
    processes: {
      roots,
      register(pid, agent, threadId) {
        const entry = { agent, threadId, registeredAt: clock.currentTimeMillisUnsafe() };
        roots.set(pid, entry);
        return () => {
          if (roots.get(pid) === entry) roots.delete(pid);
        };
      },
    },
    wrap: ({ command, args, name }) =>
      Effect.sync((): AgentScopeCommand => {
        // Only the ACP runtime launches with `env`; nothing else would carry the marker.
        if (name !== "acp") return { command, args };
        const unit = `t3code-${name}-${NodeCrypto.randomUUID()}.launch`;
        launched.set(unit, clock.currentTimeMillisUnsafe());
        return { command, args, unit, env: { [MAC_UNIT_VARIABLE]: unit } };
      }),
    // Returns at once: closing a session never waits for the process table.
    stop: Effect.fn("AgentScope.stop")(function* (unit) {
      const launchedAt = launched.get(unit);
      if (launchedAt === undefined) return;
      launched.delete(unit);
      ended.set(unit, launchedAt);
      if (passScheduled) return;
      passScheduled = true;
      yield* Effect.sleep(MAC_REAP_DELAY).pipe(
        Effect.andThen(Effect.uninterruptible(Effect.suspend(() => reap(takeEnded())))),
        Effect.forkIn(layerScope),
      );
    }),
  } satisfies AgentScopeShape;
});

export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") return makeWindows();
  if (platform === "darwin") return yield* makeMac;
  if (platform !== "linux") return AgentScope.defaultValue();

  const runner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostEnvironment = yield* HostProcess.Environment;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const { hasOtherLiveOwner } = yield* ProviderProcesses.ProviderProcesses;
  const totalMemoryBytes = yield* HostProcess.TotalMemoryBytes;
  const ownedSlice = ownedAgentSlice(stateDir);
  const layerScope = yield* Effect.scope;

  const resolve = (command: string, env: NodeJS.ProcessEnv) =>
    resolveCommandPath(command, { env }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
    );

  // systemd-run does not search the caller's cwd, so anchor a relative path to it. Keep ".."
  // as spelled: collapsing it would skip a symlinked parent directory.
  const anchor = (resolved: string) =>
    path.isAbsolute(resolved) ? resolved : `${process.cwd()}${path.sep}${resolved}`;

  // Termux and similar hosts have no /bin/sh, only an `sh` on PATH. Launcher
  // scripts put it in a shebang, which needs an absolute path.
  const shell = (yield* fileSystem.exists("/bin/sh").pipe(Effect.orElseSucceed(() => false)))
    ? "/bin/sh"
    : anchor((yield* resolve("sh", hostEnvironment)) ?? "/bin/sh");

  const ownProcesses = hostEnvironment.T3CODE_OWN_PROCESSES;
  /**
   * Lets an agent signal only what its session started, through the launcher the host names in
   * T3CODE_OWN_PROCESSES (patches/own-processes.md). A project environment hides that launcher,
   * so agent-exec confines the command itself.
   */
  const confine = Effect.fn("agentScope.confine")(function* (
    command: string,
    args: ReadonlyArray<string>,
  ) {
    if (!ownProcesses) return { command, args };
    if (command === hostEnvironment.T3CODE_EXECUTION_LAUNCHER) {
      return { command, args: ["--own-processes", ...args] };
    }
    // A host that goes back to an older system loses the launcher while this server still runs.
    if ((yield* resolve(ownProcesses, hostEnvironment)) === null) {
      yield* Effect.logWarning("An agent can signal other sessions' processes: no launcher", {
        launcher: ownProcesses,
      });
      return { command, args };
    }
    return { command: ownProcesses, args: [command, ...args] };
  });

  const run = (command: string, args: ReadonlyArray<string>) =>
    runner.run({ command, args, timeout: "5 seconds" }).pipe(Effect.option);

  const readCgroupFile = (controlGroup: string, file: string) =>
    fileSystem
      .readFileString(path.join("/sys/fs/cgroup", controlGroup, file))
      .pipe(Effect.orElseSucceed(() => ""));

  // Agents in their threads' own slices are outside the server's slice, so their scopes carry the
  // server's key, and a restarted server stops those a killed one left.
  const owner = ownerKey(stateDir);
  const stopLeftoverThreadAgents = Effect.fn("agentScope.stopLeftoverThreadAgents")(function* (
    systemctl: string,
  ) {
    const stopped = yield* runner
      .run({
        command: systemctl,
        args: ["--user", "stop", `t3code-${owner}-*.scope`],
        timeout: "30 seconds",
      })
      .pipe(Effect.option);
    if (stopped._tag === "None" || stopped.value.code !== 0) {
      yield* Effect.logWarning("Could not stop agents left in their threads' slices", {
        stderr: stopped._tag === "Some" ? stopped.value.stderr.trim() : undefined,
      });
    }
  });

  // Old agents keep their scopes when the server is killed, and the restarted
  // server resumes their sessions. Stop them first, so two copies of one
  // session never work in the same worktree.
  const stopLeftoverAgents = Effect.fn("agentScope.stopLeftoverAgents")(function* (
    systemctl: string,
  ) {
    if (hasOtherLiveOwner) return;
    yield* stopLeftoverThreadAgents(systemctl);
    const shown = yield* run(systemctl, [
      "--user",
      "show",
      ownedSlice,
      "--property=ActiveState,ControlGroup",
    ]);
    if (shown._tag === "None") return;
    const values = parseKeyValues(shown.value.stdout);
    if (values.get("ActiveState") !== "active") return;
    const controlGroup = values.get("ControlGroup") ?? "";
    const events = controlGroup ? yield* readCgroupFile(controlGroup, "cgroup.events") : "";
    if (parseCgroupCounter(events, "populated") === 0) return;
    yield* Effect.logWarning("Stopping agents left by a previous server", { slice: ownedSlice });
    const stopped = yield* runner
      .run({ command: systemctl, args: ["--user", "stop", ownedSlice], timeout: "30 seconds" })
      .pipe(Effect.option);
    if (stopped._tag === "None" || stopped.value.code !== 0) {
      yield* Effect.logWarning("Could not stop agents left by a previous server", {
        slice: ownedSlice,
        stderr: stopped._tag === "Some" ? stopped.value.stderr.trim() : undefined,
      });
    }
  });

  const findSystemd = Effect.fn("agentScope.findSystemd")(function* () {
    const runtimeDir = hostEnvironment.XDG_RUNTIME_DIR;
    if (runtimeDir === undefined || runtimeDir.length === 0) {
      yield* Effect.logInfo("Agent scopes are off: XDG_RUNTIME_DIR is not set");
      return undefined;
    }
    const systemdRun = yield* resolve("systemd-run", hostEnvironment);
    const systemctl = yield* resolve("systemctl", hostEnvironment);
    if (systemdRun === null || systemctl === null) {
      yield* Effect.logInfo("Agent scopes are off: systemd-run or systemctl not found");
      return undefined;
    }
    const getfattr = yield* resolve("getfattr", hostEnvironment);
    return { systemdRun, systemctl, getfattr, runtimeDir };
  });

  const setUpScopes = Effect.fn("agentScope.setUpScopes")(function* ({
    systemdRun,
    systemctl,
    getfattr,
    runtimeDir,
  }: {
    readonly systemdRun: string;
    readonly systemctl: string;
    readonly getfattr: string | null;
    readonly runtimeDir: string;
  }) {
    const probe = (options: ReadonlyArray<string>) =>
      run(systemdRun, [
        "--user",
        "--scope",
        "--quiet",
        "--collect",
        `--slice=${AGENT_SLICE}`,
        ...options,
        "--",
        "true",
      ]).pipe(Effect.map((result) => result._tag === "Some" && result.value.code === 0));
    // Scopes take OOMPolicy from systemd 253; older managers still get scopes.
    const supportsOomPolicy = yield* probe([...SCOPE_OPTIONS, "--property=OOMPolicy=stop"]);
    if (!supportsOomPolicy && !(yield* probe(SCOPE_OPTIONS))) {
      yield* Effect.logInfo("Agent scopes are off: no systemd user manager");
      return undefined;
    }
    // systemd 262 expands ${VAR} in a scope's command line by default, which blanks shell
    // variables in watch and tool commands. systemd-run before 254 rejects the option.
    const expansionProbe = yield* run(systemdRun, ["--expand-environment=no", "--version"]);
    const noExpansion =
      expansionProbe._tag === "Some" && expansionProbe.value.code === 0
        ? ["--expand-environment=no"]
        : [];
    // Agents take the OOM score the user manager gives its units (detached jobs, dev servers,
    // world helpers), so a full agents slice loses its largest process. On 4 Dec agents at 300
    // beside units at 800 let a 6 GB tool grow while the kernel killed fifty small helpers.
    const managerScore = yield* run(systemctl, [
      "--user",
      "show",
      "--property=DefaultOOMScoreAdjust",
      "--value",
    ]);
    const oomScoreAdjust =
      managerScore._tag === "Some" && managerScore.value.code === 0
        ? parseOomScoreAdjust(managerScore.value.stdout)
        : undefined;
    const setProperties = Effect.fn("agentScope.setProperties")(function* (
      slice: string,
      properties: ReadonlyArray<string>,
    ) {
      const result = yield* run(systemctl, [
        "--user",
        "set-property",
        "--runtime",
        slice,
        ...properties,
      ]);
      if (result._tag === "Some" && result.value.code === 0) return true;
      yield* Effect.logWarning("Could not set resource limits on an agents slice", {
        slice,
        properties,
        stderr: result._tag === "Some" ? result.value.stderr.trim() : undefined,
      });
      return false;
    });
    // VMs and containers can resize RAM live, so each launch re-checks the total
    // the limits came from. A failed update is retried by the next launch.
    // An unreadable meminfo keeps the throttle, as before swap was checked.
    const readHasSwap = fileSystem.readFileString("/proc/meminfo").pipe(
      Effect.map((text) => /^SwapTotal:\s*0 kB$/m.exec(text) === null),
      Effect.orElseSucceed(() => true),
    );
    let appliedTotal: number | undefined;
    let appliedHasSwap: boolean | undefined;
    let sessionMemoryMax = agentMemoryLimits(totalMemoryBytes(), true, hostEnvironment).session;
    const memoryLimitsLock = yield* Semaphore.make(1);
    const applyMemoryLimits = memoryLimitsLock.withPermits(1)(
      Effect.gen(function* () {
        const total = totalMemoryBytes();
        const hasSwap = yield* readHasSwap;
        if (total === appliedTotal && hasSwap === appliedHasSwap) return;
        const limits = agentMemoryLimits(total, hasSwap, hostEnvironment);
        sessionMemoryMax = limits.session;
        const applied = yield* setProperties(AGENT_SLICE, [
          `MemoryHigh=${limits.high}`,
          `MemoryMax=${limits.max}`,
        ]);
        if (!applied) return;
        if (appliedTotal !== undefined) {
          yield* Effect.logInfo("Agent memory limits follow a memory change", {
            slice: AGENT_SLICE,
            previousTotal: appliedTotal,
            total,
            ...limits,
          });
        }
        appliedTotal = total;
        appliedHasSwap = hasSwap;
      }),
    );
    yield* Effect.all(
      [applyMemoryLimits, setProperties(AGENTS_PARENT_SLICE, AGENTS_PARENT_PROPERTIES)],
      { concurrency: 2, discard: true },
    );
    const toolLauncher = path.join(stateDir, "agent-tool-scope");
    const wroteToolLauncher = yield* fileSystem
      .writeFileString(
        `${toolLauncher}.tmp`,
        agentToolScopeScript({
          systemdRun,
          // Delegate=yes alone lets the tool's shell report success after a child's OOM kill.
          options: [
            ...SCOPE_OPTIONS,
            ...noExpansion,
            ...(supportsOomPolicy ? ["--property=OOMPolicy=kill"] : []),
          ],
        }),
      )
      .pipe(
        Effect.andThen(fileSystem.chmod(`${toolLauncher}.tmp`, 0o755)),
        Effect.andThen(fileSystem.rename(`${toolLauncher}.tmp`, toolLauncher)),
        Effect.as(true),
        Effect.catch((cause) =>
          Effect.logWarning("Agents' tools run in their sessions' scopes: no launcher", {
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
    const configuredRecycleAt = sessionRecycleAt(hostEnvironment);
    if (configuredRecycleAt === undefined) {
      yield* Effect.logWarning("T3CODE_AGENT_SESSION_RECYCLE_AT is not a size; using 1.5G", {
        value: hostEnvironment.T3CODE_AGENT_SESSION_RECYCLE_AT,
      });
    }
    const recycleAt = configuredRecycleAt ?? DEFAULT_SESSION_RECYCLE_AT;
    yield* Effect.logInfo("Agent scopes are on", {
      slice: AGENT_SLICE,
      ...agentMemoryLimits(totalMemoryBytes(), yield* readHasSwap, hostEnvironment),
      recycleAt,
      oomPolicy: supportsOomPolicy,
      oomScoreAdjust,
    });
    return {
      systemdRun,
      systemctl,
      getfattr,
      runtimeDir,
      supportsOomPolicy,
      noExpansion,
      oomScoreAdjust,
      applyMemoryLimits,
      sessionMemoryMax: () => sessionMemoryMax,
      recycleAt,
      toolLauncher: wroteToolLauncher ? toolLauncher : undefined,
    };
  });

  const found = yield* findSystemd();
  // Layer acquisition is the startup barrier: recovery must not terminalize or
  // continue old runs while a previous server's providers can still execute.
  if (found !== undefined) yield* stopLeftoverAgents(found.systemctl);
  // Only launches and readings need the rest, so they wait for it instead of startup.
  // The layer owns the fiber: an interrupted waiter leaves it running for the others.
  const systemd =
    found === undefined
      ? Effect.undefined
      : Fiber.join(yield* setUpScopes(found).pipe(Effect.forkIn(layerScope)));

  // By unit, not by slice: another server sharing this home has its agents in the slice too.
  const launchedUnits = new Set<string>();
  const stopLaunchedAgents = Effect.fn("agentScope.stopLaunchedAgents")(function* (
    systemctl: string,
  ) {
    if (launchedUnits.size === 0) return;
    const units = [...launchedUnits];
    const stopped = yield* runner
      .run({
        command: systemctl,
        args: ["--user", "stop", ...units],
        timeout: SHUTDOWN_STOP_GRACE,
      })
      .pipe(Effect.option);
    if (stopped._tag === "Some") return;
    yield* run(systemctl, ["--user", "kill", "--signal=SIGKILL", ...units]);
  });
  if (found !== undefined) {
    // Its own fiber: a finalizer is uninterruptible, so timeouts could not end a wait in it, and
    // making it interruptible would cancel it at once when a signal interrupted the server.
    yield* Effect.addFinalizer(() =>
      stopLaunchedAgents(found.systemctl).pipe(Effect.forkDetach, Effect.flatMap(Fiber.await)),
    );
  }

  // `shared` scopes serve other threads too: tracked only for OOM diagnosis on old systemd.
  interface TrackedScope {
    readonly unit: string;
    readonly shared: boolean;
    oomKilled: boolean;
    /** The agent itself, as opposed to its tools and the holder. */
    pid?: number;
    /** Kills counted while the agent was still alive, so a tool's. */
    toolOomKills: number;
    forceKilled: boolean;
    /** stop() has decided whether the agent's exit was an OOM kill. */
    diagnosed: boolean;
  }
  const scopeByThread = new Map<string, TrackedScope>();
  const findByUnit = (unit: string) =>
    [...scopeByThread].find(([, tracked]) => tracked.unit === unit);

  // systemd-oomd marks a cgroup with this xattr before it kills it. systemd reflects the kill
  // in the unit only once the cgroup empties, often after the agent's exit was reported.
  const readOomdKills = Effect.fn("agentScope.readOomdKills")(function* (
    getfattr: string,
    controlGroup: string,
  ) {
    const read = yield* run(getfattr, [
      "--only-values",
      "--absolute-names",
      "-n",
      "user.oomd_ooms",
      path.join("/sys/fs/cgroup", controlGroup),
    ]);
    if (read._tag === "None" || read.value.code !== 0) return 0;
    const kills = Number(read.value.stdout.trim());
    return Number.isSafeInteger(kills) ? kills : 0;
  });

  const readScope = Effect.fn("agentScope.readScope")(function* (
    systemctl: string,
    unit: string,
    getfattr: string | null = null,
  ) {
    const shown = yield* run(systemctl, [
      "--user",
      "show",
      unit,
      "--property=LoadState,ActiveState,Result,OOMPolicy,ControlGroup",
    ]);
    if (shown._tag === "None" || shown.value.code !== 0) return undefined;
    const values = parseKeyValues(shown.value.stdout);
    const controlGroup = values.get("ControlGroup") ?? "";
    const memoryEvents = controlGroup ? yield* readCgroupFile(controlGroup, "memory.events") : "";
    const cgroupEvents = controlGroup ? yield* readCgroupFile(controlGroup, "cgroup.events") : "";
    const populated = parseCgroupCounter(cgroupEvents, "populated");
    return {
      loadState: values.get("LoadState") ?? "",
      activeState: values.get("ActiveState") ?? "",
      result: values.get("Result") ?? "",
      oomPolicy: values.get("OOMPolicy") ?? "",
      oomKills: parseCgroupCounter(memoryEvents, "oom_kill"),
      populated: populated === undefined ? undefined : populated === 1,
      controlGroup,
      ...(getfattr !== null && controlGroup
        ? { oomdKills: yield* readOomdKills(getfattr, controlGroup) }
        : {}),
    } satisfies ScopeState;
  });

  const clearFailed = Effect.fn("agentScope.clearFailed")(function* (
    systemctl: string,
    unit: string,
  ) {
    for (let attempt = 0; attempt < CLEAR_FAILED_ATTEMPTS; attempt++) {
      const state = yield* readScope(systemctl, unit);
      if (state === undefined) return;
      if (state.activeState === "failed") {
        yield* run(systemctl, ["--user", "reset-failed", unit]);
        return;
      }
      if (state.activeState !== "deactivating") return;
      yield* Effect.sleep(CLEAR_FAILED_INTERVAL);
    }
  });

  const forget = (systemctl: string, unit: string) =>
    clearFailed(systemctl, unit).pipe(Effect.forkIn(layerScope), Effect.asVoid);

  const evictOldest = Effect.fn("agentScope.evictOldest")(function* (systemctl: string) {
    const oldest = scopeByThread.entries().next();
    if (oldest.done === true) return;
    const [threadId, tracked] = oldest.value;
    const state = yield* readScope(systemctl, tracked.unit);
    if (scopeByThread.get(threadId) !== tracked) return;
    scopeByThread.delete(threadId);
    const status = state === undefined ? "running" : classifyScope(state);
    if (status === "running" || status === "stopping") {
      scopeByThread.set(threadId, tracked);
      return;
    }
    yield* forget(systemctl, tracked.unit);
  });

  const track = Effect.fn("agentScope.track")(function* (
    systemctl: string,
    threadId: string,
    unit: string | undefined,
    shared = false,
  ) {
    const previous = scopeByThread.get(threadId);
    scopeByThread.delete(threadId);
    if (unit !== undefined) {
      scopeByThread.set(threadId, {
        unit,
        shared,
        oomKilled: false,
        toolOomKills: 0,
        forceKilled: false,
        diagnosed: false,
      });
    }
    if (previous !== undefined) yield* forget(systemctl, previous.unit);
    if (scopeByThread.size > MAX_TRACKED_THREADS) yield* evictOldest(systemctl);
  });

  /**
   * systemd-oomd kills a whole scope, and a continuing one then unloads as after anyone's
   * SIGKILL. Only the journal tells them apart, once the last process has exited.
   */
  const oomdKilled = Effect.fn("agentScope.oomdKilled")(function* (unit: string) {
    for (let attempt = 0; attempt < STOPPING_POLL_ATTEMPTS; attempt++) {
      const logged = yield* run("journalctl", [
        "--user",
        `--user-unit=${unit}`,
        "--quiet",
        "--output=cat",
        "--lines=1",
        `MESSAGE_ID=${OOMD_KILL_MESSAGE_ID}`,
      ]);
      if (logged._tag === "None" || logged.value.code !== 0) return false;
      if (logged.value.stdout.trim().length > 0) return true;
      yield* Effect.sleep(STOPPING_POLL_INTERVAL);
    }
    return false;
  });

  /** Whether a continuing scope's agent still runs; undefined when that cannot be told. */
  const agentAlive = Effect.fn("agentScope.agentAlive")(function* (
    tracked: TrackedScope,
    state: ScopeState,
  ) {
    if (state.oomPolicy !== "continue" || tracked.pid === undefined) return undefined;
    const procs = yield* readCgroupFile(state.controlGroup, "cgroup.procs");
    const alive = procs.split("\n").includes(String(tracked.pid));
    if (alive) tracked.toolOomKills = state.oomKills ?? tracked.toolOomKills;
    return alive;
  });

  const markOomKilled = (threadId: string, tracked: TrackedScope) => {
    tracked.oomKilled = true;
    return Effect.logWarning("Agent scope was killed: out of memory", {
      threadId,
      unit: tracked.unit,
    });
  };

  const oomKilled: AgentScopeShape["oomKilled"] = Effect.fn("agentScope.oomKilled")(
    function* (threadId) {
      const tracked = scopeByThread.get(threadId);
      if (tracked === undefined) return false;
      if (tracked.oomKilled) return true;
      const scope = yield* systemd;
      if (scope === undefined) return false;
      for (let attempt = 0; attempt < STOPPING_POLL_ATTEMPTS; attempt++) {
        const state = yield* readScope(scope.systemctl, tracked.unit, scope.getfattr);
        const status = state === undefined ? undefined : classifyScope(state);
        const alive =
          state !== undefined && status === "running"
            ? yield* agentAlive(tracked, state)
            : undefined;
        // stop() may have diagnosed the exit during the reads above.
        if (tracked.oomKilled) return true;
        if (status === undefined) return false;
        // The agent is gone but stop() has yet to see its exit.
        const undiagnosed =
          scope.supportsOomPolicy && !tracked.diagnosed && (alive === false || status === "gone");
        if (status === "running" && !undiagnosed) return false;
        if (undiagnosed || status === "stopping") {
          yield* Effect.sleep(STOPPING_POLL_INTERVAL);
          continue;
        }
        yield* forget(scope.systemctl, tracked.unit);
        if (status === "gone") return false;
        yield* markOomKilled(threadId, tracked);
        return true;
      }
      return false;
    },
  );

  /** Succeeds with false when systemctl failed, so the scope may still be loaded. */
  const stopExited = Effect.fn("agentScope.stopExited")(function* (
    scope: {
      readonly systemctl: string;
      readonly getfattr: string | null;
      readonly supportsOomPolicy: boolean;
    },
    unit: string,
    options: Parameters<AgentScopeShape["stop"]>[1],
  ) {
    const state = yield* readScope(scope.systemctl, unit, scope.getfattr);
    if (state === undefined) return false;
    const owner = findByUnit(unit);
    if ((state.oomdKills ?? 0) > 0) {
      // oomd already killed every process. Stopping would replace systemd's oom-kill result.
      if (owner !== undefined) {
        const [threadId, tracked] = owner;
        if (!tracked.oomKilled) yield* markOomKilled(threadId, tracked);
        tracked.diagnosed = true;
      }
      yield* Effect.logWarning("systemd-oomd killed an agent scope", { unit });
      return true;
    }
    if (owner !== undefined && scope.supportsOomPolicy && !owner[1].diagnosed) {
      const [threadId, tracked] = owner;
      if (options?.sigkill === true && !tracked.forceKilled) {
        // memory.events names no victim: a kill counted since the agent was last seen
        // alive is taken for the agent's own.
        const kernelKilled =
          (yield* agentAlive(tracked, state)) === false &&
          (state.oomKills ?? 0) > tracked.toolOomKills;
        if (kernelKilled || (yield* oomdKilled(unit))) yield* markOomKilled(threadId, tracked);
      }
      tracked.diagnosed = true;
    }
    if (
      state.loadState !== "loaded" ||
      state.activeState !== "active" ||
      state.result === "oom-kill" ||
      state.populated === false
    )
      return true;
    // The kernel counts OOM kills before signaling the victim. Let OOMPolicy
    // record the result before a manual stop can overwrite it; an unreadable
    // counter cannot rule out that race. Older managers need us to stop it, and
    // a continuing scope records no OOM result: a tool's past kill stays counted.
    if (
      scope.supportsOomPolicy &&
      state.oomPolicy !== "continue" &&
      (state.oomKills === undefined || state.oomKills > 0)
    )
      return true;
    if (options?.stopDelay !== undefined) yield* Effect.sleep(options.stopDelay);
    const stopped = yield* run(scope.systemctl, ["--user", "stop", "--no-block", unit]);
    // systemctl exits 5 for a unit that has unloaded since the read above.
    return stopped._tag === "Some" && (stopped.value.code === 0 || stopped.value.code === 5);
  });

  const stop: AgentScopeShape["stop"] = Effect.fn("AgentScope.stop")(function* (unit, options) {
    if (!unit.startsWith("t3code-") || !unit.endsWith(".scope")) return;
    const scope = yield* systemd;
    if (scope === undefined) return;
    const forgetLaunched = Effect.sync(() => launchedUnits.delete(unit)).pipe(
      Effect.delay(STOPPED_UNIT_RETENTION),
      Effect.forkIn(layerScope),
    );
    if (yield* stopExited(scope, unit, options)) {
      yield* forgetLaunched;
      return;
    }
    yield* Effect.logWarning("Could not stop an exited agent's scope; retrying", { unit });
    // Nothing else ends the holder before the next server start.
    yield* Effect.gen(function* () {
      for (let attempt = 0; attempt < STOP_RETRY_ATTEMPTS; attempt++) {
        yield* Effect.sleep(STOP_RETRY_INTERVAL);
        if (yield* stopExited(scope, unit, options)) {
          yield* forgetLaunched;
          return;
        }
      }
      yield* Effect.logWarning("Gave up stopping an exited agent's scope", { unit });
    }).pipe(Effect.forkIn(layerScope));
  });

  const kill: AgentScopeShape["kill"] = Effect.fn("AgentScope.kill")(function* (threadId) {
    const tracked = scopeByThread.get(threadId);
    if (tracked === undefined || tracked.shared) return false;
    const scope = yield* systemd;
    if (scope === undefined) return false;
    const shown = yield* run(scope.systemctl, [
      "--user",
      "show",
      tracked.unit,
      "--property=ActiveState,ControlGroup",
    ]);
    if (shown._tag === "None" || shown.value.code !== 0) return false;
    const values = parseKeyValues(shown.value.stdout);
    if (values.get("ActiveState") !== "active") return false;
    tracked.forceKilled = true;
    const controlGroup = values.get("ControlGroup") ?? "";
    // cgroup.kill (Linux 5.14+) kills the whole tree at once; systemd's kill is the fallback.
    const killedByCgroup =
      controlGroup.length > 0 &&
      (yield* fileSystem
        .writeFileString(path.join("/sys/fs/cgroup", controlGroup, "cgroup.kill"), "1")
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ));
    yield* run(scope.systemctl, [
      "--user",
      "kill",
      "--signal=SIGKILL",
      agentToolScopes(tracked.unit),
    ]);
    if (killedByCgroup) return true;
    const killed = yield* run(scope.systemctl, [
      "--user",
      "kill",
      "--signal=SIGKILL",
      tracked.unit,
    ]);
    return killed._tag === "Some" && killed.value.code === 0;
  });

  let sliceControlGroup: string | undefined;
  const controlGroups: AgentScopeShape["controlGroups"] = Effect.gen(function* () {
    const scope = yield* systemd;
    if (scope === undefined) return undefined;
    if (sliceControlGroup === undefined) {
      const shown = yield* run(scope.systemctl, [
        "--user",
        "show",
        AGENT_SLICE,
        "--property=ControlGroup",
      ]);
      const controlGroup =
        shown._tag === "Some" ? parseKeyValues(shown.value.stdout).get("ControlGroup") : undefined;
      // Empty until the first agent starts the slice.
      if (controlGroup === undefined || controlGroup.length === 0) return undefined;
      sliceControlGroup = controlGroup;
    }
    const ownedControlGroup = path.join(sliceControlGroup, ownedSlice);
    const entries = yield* fileSystem
      .readDirectory(path.join("/sys/fs/cgroup", ownedControlGroup))
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const threadByUnit = new Map(
      [...scopeByThread].flatMap(([threadId, tracked]) =>
        tracked.shared ? [] : [[tracked.unit, threadId] as const],
      ),
    );
    return {
      slice: sliceControlGroup,
      scopes: entries.flatMap((unit) => {
        const agent = /^t3code-(.+)-[0-9a-f]{8}\.scope$/.exec(unit)?.[1];
        return agent === undefined
          ? []
          : [{ path: path.join(ownedControlGroup, unit), threadId: threadByUnit.get(unit), agent }];
      }),
    } satisfies AgentControlGroups;
  });

  const clear: AgentScopeShape["clear"] = Effect.fn("agentScope.clear")(function* (threadId) {
    if (!scopeByThread.has(threadId)) return;
    const scope = yield* systemd;
    if (scope !== undefined) yield* track(scope.systemctl, threadId, undefined);
  });

  const memory: AgentScopeShape["memory"] = Effect.fn("AgentScope.memory")(function* (threadId) {
    const tracked = scopeByThread.get(threadId);
    if (tracked === undefined || tracked.shared) return undefined;
    const scope = yield* systemd;
    if (scope === undefined) return undefined;
    const shown = yield* run(scope.systemctl, [
      "--user",
      "show",
      tracked.unit,
      "--property=ControlGroup",
    ]);
    if (shown._tag === "None" || shown.value.code !== 0) return undefined;
    const controlGroup = parseKeyValues(shown.value.stdout).get("ControlGroup") ?? "";
    if (controlGroup.length === 0) return undefined;
    // The cap the scope started with; `max` when the session has none.
    const budget = Number((yield* readCgroupFile(controlGroup, "memory.max")).trim());
    const halfBudget =
      Number.isSafeInteger(budget) && budget > 0
        ? Math.floor(budget / 2)
        : Number.POSITIVE_INFINITY;
    const recycleAt = Math.min(halfBudget, scope.recycleAt);
    const anon = parseCgroupCounter(yield* readCgroupFile(controlGroup, "memory.stat"), "anon");
    if (recycleAt === Number.POSITIVE_INFINITY || anon === undefined) return undefined;
    // Absent without swap accounting.
    const swap = Number((yield* readCgroupFile(controlGroup, "memory.swap.current")).trim());
    return { held: anon + (Number.isSafeInteger(swap) ? swap : 0), recycleAt };
  });

  return {
    wrap: Effect.fn("AgentScope.wrap")(function* ({
      command,
      args,
      name,
      threadId,
      env,
      survivesRestart,
      shared,
      slice,
    }) {
      const resolved = yield* resolve(command, env ?? hostEnvironment);
      if (resolved === null) return { command, args };
      // A shared process that survives restarts is a provider's service, not a terminal.
      const launched =
        survivesRestart === true && shared !== true
          ? { command: anchor(resolved), args }
          : yield* confine(anchor(resolved), args);
      const scope = yield* systemd;
      if (scope === undefined) return agentScopeCommand({ ...launched, shell });
      yield* scope.applyMemoryLimits;
      const unit = unitName(slice === undefined ? name : `${owner}-${name}`, "scope");
      if (survivesRestart !== true) launchedUnits.add(unit);
      // A shared scope cannot attribute a tool's OOM to one thread. Clear the
      // launch thread's previous scope instead. Shared scopes serve several
      // sessions, so only the slice limits them.
      const sharedScope = shared === true && scope.supportsOomPolicy;
      const owned = threadId !== undefined && !sharedScope;
      if (threadId !== undefined)
        yield* track(scope.systemctl, threadId, owned ? unit : undefined, shared === true);
      const systemdScope: AgentSystemdScope = {
        systemdRun: scope.systemdRun,
        runtimeDir: scope.runtimeDir,
        slice: slice ?? (survivesRestart === true ? AGENT_SLICE : ownedSlice),
        unit,
        oomScoreAdjust: scope.oomScoreAdjust,
        // Without an owning thread nothing reads the result, so let systemd
        // unload the unit even when it fails. A session outlives its tools'
        // OOM kills, so the agent sees the killed tool and carries on.
        options: [
          ...SCOPE_OPTIONS,
          ...scope.noExpansion,
          ...(scope.supportsOomPolicy ? ["--property=OOMPolicy=continue"] : []),
          ...(sharedScope ? [] : sessionCap(scope.sessionMemoryMax())),
          ...(owned ? [] : ["--collect"]),
        ],
      };
      return {
        ...agentScopeCommand({
          ...(owned && scope.supportsOomPolicy
            ? {
                command: shell,
                args: ["-c", HOLD_SCRIPT, "t3-agent", launched.command, ...launched.args],
              }
            : launched),
          scope: systemdScope,
          shell,
        }),
        unit,
        ...(owned && scope.toolLauncher !== undefined
          ? {
              tools: {
                launcher: scope.toolLauncher,
                env: {
                  T3CODE_AGENT_SCOPE: unit,
                  T3CODE_AGENT_SLICE: systemdScope.slice,
                  T3CODE_AGENT_TOOL_MEMORY_MAX: String(scope.sessionMemoryMax()),
                },
              },
            }
          : {}),
      };
    }),
    oomKilled,
    stop,
    hold: (unit, pid) =>
      Effect.sync(() => {
        const owner = findByUnit(unit);
        if (owner !== undefined) owner[1].pid = pid;
      }),
    kill,
    controlGroups,
    clear,
    memory,
  } satisfies AgentScopeShape;
});

export const layer = Layer.effect(AgentScope, make).pipe(
  Layer.provide(ProcessRunner.layer),
  Layer.provideMerge(ProviderProcesses.layer),
);

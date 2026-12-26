// oxlint-disable effecttsgo/node-builtin-import -- fake systemd binaries live in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import { makeCodexAppServerSpawnCommand } from "../orchestration-v2/Adapters/CodexAdapter.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";
import {
  agentMemoryLimits,
  isMacApp,
  macTreesStartedSince,
  make,
  ownedAgentSlice,
  parseOomScoreAdjust,
  selectMacJobs,
  sessionRecycleAt,
} from "./agentScope.ts";
import { parseMacProcessLaunch } from "./macProcessEnvironment.ts";
import * as NodeChildProcess from "node:child_process";

const GiB = 1024 ** 3;

describe("agentMemoryLimits", () => {
  it("gives each session a quarter of RAM, at least 4 GiB and at most the slice", () => {
    expect(agentMemoryLimits(64 * GiB, true, {}).session).toBe(16 * GiB);
    expect(agentMemoryLimits(8 * GiB, true, {}).session).toBe(4 * GiB);
    expect(agentMemoryLimits(4 * GiB, true, {}).session).toBe(3 * GiB);
  });

  it("takes a host's budget from the environment", () => {
    expect(
      agentMemoryLimits(24 * GiB, true, {
        T3CODE_AGENT_MEMORY_HIGH: "9G",
        T3CODE_AGENT_MEMORY_MAX: "10G",
        T3CODE_AGENT_SESSION_MEMORY_MAX: "6G",
      }),
    ).toEqual({ high: "9G", max: "10G", session: "6G" });
  });
});

describe("sessionRecycleAt", () => {
  it("reads a size in systemd's notation, and defaults to 1.5 GiB", () => {
    const at = (value: string | undefined) =>
      sessionRecycleAt({ T3CODE_AGENT_SESSION_RECYCLE_AT: value });
    expect([at(undefined), at(""), at("1.5G"), at("1536M"), at("1073741824"), at(" 2G ")]).toEqual([
      1.5 * GiB,
      1.5 * GiB,
      1.5 * GiB,
      1.5 * GiB,
      GiB,
      2 * GiB,
    ]);
    expect(at("infinity")).toBe(Number.POSITIVE_INFINITY);
    // Not sizes: the server warns and keeps the default.
    expect([at("1.5GB"), at("-1G"), at("0"), at("half")]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe("parseOomScoreAdjust", () => {
  it("reads a score from -1000 to 1000 and nothing else", () => {
    expect(["800\n", "0", "-1000", "1000"].map(parseOomScoreAdjust)).toEqual([800, 0, -1000, 1000]);
    expect(["", "\n", "1001", "-1001", "2.5", "high"].map(parseOomScoreAdjust)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });
});

interface FakeUnit {
  activeState: string;
  result: string;
  oomPolicy?: string;
  controlGroup?: string;
}

const withFakeSystemd = <A, E>(
  body: (input: {
    readonly scope: Effect.Success<typeof make>;
    readonly units: Map<string, FakeUnit>;
    readonly calls: ReadonlyArray<ReadonlyArray<string>>;
    /** The calls that have exited. */
    readonly completed: ReadonlyArray<ReadonlyArray<string>>;
    readonly failingVerbs: Set<string>;
    /** Verbs systemctl is still waiting on when its timeout ends. */
    readonly timingOutVerbs: Set<string>;
    /** Units the journal records as killed by systemd-oomd. */
    readonly oomdKills: Set<string>;
    readonly stateDir: string;
    readonly cgroupRoot: string;
    readonly memory: { total: number; swapKb: number };
  }) => Effect.Effect<A, E>,
  // A user manager older than systemd 253 rejects OOMPolicy on scopes, and
  // systemd-run older than 254 rejects --expand-environment. One older than 250 has no
  // DefaultOOMScoreAdjust and prints nothing for it.
  {
    oomPolicy = true,
    managerOomScore = "",
    expandEnvironment = true,
    leftovers = false,
    liveOwner = false,
    env = {},
    slow = false,
    runtimeDir = "/run/user/1",
  }: {
    readonly oomPolicy?: boolean;
    readonly managerOomScore?: string;
    readonly expandEnvironment?: boolean;
    readonly leftovers?: boolean;
    readonly liveOwner?: boolean;
    readonly env?: NodeJS.ProcessEnv;
    /** Every systemd call takes a second on the test clock, which runs alongside `body`. */
    readonly slow?: boolean;
    readonly runtimeDir?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-scope-"));
    for (const name of ["systemd-run", "systemctl", "getfattr", "agent"]) {
      NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
    }
    const cgroupRoot = NodePath.join(bin, "cgroup");
    const units = new Map<string, FakeUnit>();
    const calls: Array<ReadonlyArray<string>> = [];
    const completed: Array<ReadonlyArray<string>> = [];
    const firstCall = yield* Deferred.make<void>();
    const failingVerbs = new Set<string>();
    const timingOutVerbs = new Set<string>();
    let bodyDone = false;
    const oomdKills = new Set<string>();
    const memory = { total: 16 * GiB, swapKb: 2 * 1024 ** 2 };
    const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
      stdout,
      stderr: "",
      code: ChildProcessSpawner.ExitCode(code),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    });
    const runner = ProcessRunner.ProcessRunner.of({
      run: ({ command, args }) =>
        Effect.gen(function* () {
          calls.push(args);
          if (command.endsWith("/getfattr")) {
            const xattr = NodePath.join(
              String(args.at(-1)).replace("/sys/fs/cgroup", cgroupRoot),
              String(args.at(-2)),
            );
            return NodeFS.existsSync(xattr)
              ? output(NodeFS.readFileSync(xattr, "utf8"))
              : output("", 1);
          }
          if (timingOutVerbs.has(args[1]!)) {
            return yield* new ProcessRunner.ProcessTimeoutError({
              command,
              argumentCount: args.length,
              timeoutMs: 0,
            });
          }
          if (!oomPolicy && args.some((arg) => arg.startsWith("--property=OOMPolicy="))) {
            return output("", 1);
          }
          if (!expandEnvironment && args.some((arg) => arg.startsWith("--expand-environment"))) {
            return output("", 1);
          }
          const [, verb, unit = ""] = args;
          if (failingVerbs.has(verb!)) return output("", 1);
          if (verb?.startsWith("--user-unit=")) {
            return output(oomdKills.has(verb.slice("--user-unit=".length)) ? "killed\n" : "");
          }
          if (verb === "reset-failed") units.delete(unit);
          if (verb !== "show") return output("");
          if (unit === "--property=DefaultOOMScoreAdjust") return output(`${managerOomScore}\n`);
          const state = units.get(unit);
          return output(
            state === undefined
              ? "LoadState=not-found\nActiveState=inactive\nResult=success\n"
              : `LoadState=loaded\nActiveState=${state.activeState}\nResult=${state.result}\n` +
                  `OOMPolicy=${state.oomPolicy ?? ""}\nControlGroup=${state.controlGroup ?? ""}\n`,
          );
        }).pipe(
          Effect.tap(() => Deferred.succeed(firstCall, undefined)),
          Effect.tap(() => (slow && !bodyDone ? Effect.sleep("1 second") : Effect.void)),
          Effect.tap(() => Effect.sync(() => completed.push(args))),
        ),
    });
    const fileSystem = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    if (leftovers) {
      units.set(ownedAgentSlice(stateDir), { activeState: "active", result: "success" });
    }
    const acquire = make.pipe(
      Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: liveOwner }),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.TotalMemoryBytes, () => memory.total),
      Effect.provideService(HostProcess.Environment, {
        ...env,
        PATH: bin,
        XDG_RUNTIME_DIR: runtimeDir,
      }),
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        // Synchronous, so TestClock.adjust runs a stop from its sleep to its next one.
        readFileString: (path) =>
          Effect.sync(() => {
            if (path === "/proc/meminfo") {
              return `MemTotal:       16384 kB\nSwapTotal:      ${memory.swapKb} kB\n`;
            }
            const target = path.replace("/sys/fs/cgroup", cgroupRoot);
            return NodeFS.existsSync(target) ? NodeFS.readFileSync(target, "utf8") : "";
          }),
        readDirectory: (path, options) =>
          fileSystem.readDirectory(path.replace("/sys/fs/cgroup", cgroupRoot), options),
        writeFileString: (path, data, options) =>
          fileSystem.writeFileString(path.replace("/sys/fs/cgroup", cgroupRoot), data, options),
      }),
    );
    const running = acquire.pipe(
      Effect.flatMap((scope) =>
        body({
          scope,
          units,
          calls,
          completed,
          failingVerbs,
          timingOutVerbs,
          oomdKills,
          stateDir,
          cgroupRoot,
          memory,
        }),
      ),
      // The layer closes after the test clock has stopped advancing.
      Effect.ensuring(Effect.sync(() => (bodyDone = true))),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(bin, { recursive: true, force: true }))),
    );
    if (!slow) return yield* running;
    const fiber = yield* Effect.forkChild(running);
    yield* Deferred.await(firstCall);
    // The fork's setup also writes a launcher to the real disk, which one adjustment can outrun.
    while (fiber.pollUnsafe() === undefined) yield* TestClock.adjust("1 second");
    return yield* Fiber.join(fiber);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

/** Reports an exit no journal record explains, so stop() looks for one until it gives up. */
const stopUnexplained = Effect.fnUntraced(function* (
  scope: Effect.Success<typeof make>,
  unit: string,
) {
  const stopping = yield* Effect.forkChild(scope.stop(unit, { sigkill: true }));
  yield* TestClock.adjust("2 seconds");
  yield* Fiber.join(stopping);
});

const unitOf = (launch: Pick<ChildProcess.StandardCommand, "args">) =>
  launch.args
    .map(String)
    .find((arg) => arg.startsWith("--unit="))
    ?.slice("--unit=".length) ?? "";

const sliceOf = (launch: { readonly args: ReadonlyArray<string> }) =>
  launch.args.find((arg) => arg.startsWith("--slice="))?.slice("--slice=".length) ?? "";

/** An active scope as systemd and the kernel report it, with the agent itself gone. */
const exitedAgent = (
  units: Map<string, FakeUnit>,
  cgroupRoot: string,
  unit: string,
  {
    populated,
    oomKills,
    oomdKills,
    oomPolicy = "stop",
    procs = [],
  }: {
    readonly populated: boolean;
    readonly oomKills: number | undefined;
    readonly oomdKills?: number;
    readonly oomPolicy?: string;
    readonly procs?: ReadonlyArray<number>;
  },
) => {
  const controlGroup = `/${unit}`;
  NodeFS.mkdirSync(NodePath.join(cgroupRoot, controlGroup), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(cgroupRoot, controlGroup, "cgroup.events"),
    `populated ${populated ? 1 : 0}\nfrozen 0\n`,
  );
  NodeFS.writeFileSync(
    NodePath.join(cgroupRoot, controlGroup, "cgroup.procs"),
    procs.map((pid) => `${pid}\n`).join(""),
  );
  // An undefined count leaves memory.events unreadable.
  if (oomKills !== undefined) {
    NodeFS.writeFileSync(
      NodePath.join(cgroupRoot, controlGroup, "memory.events"),
      `low 0\nhigh 0\nmax 0\noom ${oomKills}\noom_kill ${oomKills}\noom_group_kill 0\n`,
    );
  }
  // The fake getfattr reads an xattr from a file of the same name.
  if (oomdKills !== undefined) {
    NodeFS.writeFileSync(NodePath.join(cgroupRoot, controlGroup, "user.oomd_ooms"), `${oomdKills}`);
  }
  units.set(unit, { activeState: "active", result: "success", oomPolicy, controlGroup });
};

/** A running scope's memory as its cgroup reports it; page cache (file) is left out of `held`. */
const scopeHolds = (
  units: Map<string, FakeUnit>,
  cgroupRoot: string,
  unit: string,
  { cap, anon, swap }: { readonly cap: number; readonly anon: number; readonly swap: number },
) => {
  const controlGroup = `/${unit}`;
  NodeFS.mkdirSync(NodePath.join(cgroupRoot, controlGroup), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(cgroupRoot, controlGroup, "memory.max"), `${cap}\n`);
  NodeFS.writeFileSync(
    NodePath.join(cgroupRoot, controlGroup, "memory.stat"),
    `anon ${anon}\nfile ${8 * GiB}\nkernel 0\n`,
  );
  NodeFS.writeFileSync(NodePath.join(cgroupRoot, controlGroup, "memory.swap.current"), `${swap}\n`);
  units.set(unit, { activeState: "active", result: "success", controlGroup });
};

const isToolScopes = (args: ReadonlyArray<string>) => args.at(-1)?.endsWith("-tool-*.scope");
// Every startup also stops the server's leftover agents in threads' slices, by pattern.
const isThreadLeftovers = (args: ReadonlyArray<string>) =>
  args[1] === "stop" && /^t3code-[0-9a-f]{12}-\*\.scope$/.test(args.at(-1) ?? "");
const stopsOf = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter((args) => args[1] === "stop" && !isToolScopes(args) && !isThreadLeftovers(args));
const launchCodex = (
  scope: Effect.Success<typeof make>,
  threadId: string,
  env?: NodeJS.ProcessEnv,
) =>
  makeCodexAppServerSpawnCommand({ command: "agent", args: ["app-server"], threadId, env }).pipe(
    Effect.provideService(AgentScope, scope),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.map(({ command }) => {
      assert(ChildProcess.isStandardCommand(command));
      return command;
    }),
  );

describe("AgentScope service", () => {
  it.effect("runs agents at the score the user manager gives its own units", () =>
    Effect.gen(function* () {
      const raises = (launch: { readonly args: ReadonlyArray<string> }) =>
        /echo (-?\d+) >\/proc\/self\/oom_score_adj/.exec(String(launch.args[1]))?.[1];
      const launch = (managerOomScore: string) =>
        withFakeSystemd(({ scope }) => scope.wrap({ command: "agent", args: [], name: "t" }), {
          managerOomScore,
        });
      expect(raises(yield* launch("800"))).toBe("800");
      // A manager too old to say keeps upstream's score.
      expect(raises(yield* launch(""))).toBe("300");
    }),
  );

  it.effect("labels a thread from its newest scope until its next session clears it", () =>
    withFakeSystemd(({ scope, units }) =>
      Effect.gen(function* () {
        const first = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(first), { activeState: "failed", result: "oom-kill" });
        const second = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(second), { activeState: "active", result: "success" });
        expect(yield* scope.oomKilled("a")).toBe(false);

        units.set(unitOf(second), { activeState: "failed", result: "oom-kill" });
        expect(yield* scope.oomKilled("a")).toBe(true);
        units.delete(unitOf(second));
        expect(yield* scope.oomKilled("a")).toBe(true);

        yield* scope.clear("a");
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );

  it.effect(
    "keeps shared Codex scopes running without attributing their OOM to the launch thread",
    () =>
      withFakeSystemd(({ scope, units, calls }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(agent.args).toContain("--property=OOMPolicy=continue");
          units.set(unitOf(agent), { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.oomKilled("a")).toBe(true);

          const executable = String(agent.args.at(-1));
          const codex = yield* launchCodex(scope, "a", {
            PATH: NodePath.relative(process.cwd(), NodePath.dirname(executable)),
          });
          // Anchored to the cwd for systemd-run, with its ".." kept; it names the same file.
          const anchored = String(codex.args.at(-2));
          expect(NodePath.isAbsolute(anchored)).toBe(true);
          expect(NodePath.resolve(anchored)).toBe(executable);
          expect(codex.args).toContain("--property=OOMPolicy=continue");
          expect(codex.args).toContain("--property=TimeoutStopSec=10s");
          expect(codex.args).toContain("--collect");
          units.set(unitOf(codex), { activeState: "active", result: "success" });
          expect(yield* scope.oomKilled("a")).toBe(false);
          units.set(unitOf(codex), { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.oomKilled("a")).toBe(false);
          expect(
            calls.filter(([, verb, unit]) => verb === "show" && unit === unitOf(codex)),
          ).toEqual([]);
        }),
      ),
  );

  it.effect("labels a continuing scope only for the agent's own OOM kill", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const agentPid = 100;
        const launch = Effect.fnUntraced(function* (threadId: string) {
          const unit = unitOf(
            yield* scope.wrap({ command: "agent", args: [], name: "t", threadId }),
          );
          yield* scope.hold(unit, agentPid);
          const observe = (oomKills: number, procs: ReadonlyArray<number>) =>
            exitedAgent(units, cgroupRoot, unit, {
              populated: true,
              oomPolicy: "continue",
              oomKills,
              procs,
            });
          return { unit, observe };
        });

        // A tool's kill was counted while the agent lived; only the next one is the agent's.
        const own = yield* launch("own");
        own.observe(1, [agentPid, 200]);
        expect(yield* scope.oomKilled("own")).toBe(false);
        own.observe(2, [200]);
        yield* scope.stop(own.unit, { sigkill: true });
        expect(yield* scope.oomKilled("own")).toBe(true);

        const tool = yield* launch("tool");
        tool.observe(1, [agentPid, 200]);
        expect(yield* scope.oomKilled("tool")).toBe(false);
        tool.observe(1, [200]);
        yield* stopUnexplained(scope, tool.unit);
        expect(yield* scope.oomKilled("tool")).toBe(false);

        // The same count after an exit that no unexpected SIGKILL caused.
        const exited = yield* launch("exited");
        exited.observe(1, [200]);
        yield* scope.stop(exited.unit, { sigkill: false });
        expect(yield* scope.oomKilled("exited")).toBe(false);

        const forced = yield* launch("forced");
        forced.observe(1, [agentPid, 200]);
        expect(yield* scope.kill("forced")).toBe(true);
        forced.observe(1, [200]);
        yield* scope.stop(forced.unit, { sigkill: true });
        expect(yield* scope.oomKilled("forced")).toBe(false);

        // Someone's kill -9 of the agent, with nothing OOM-killed.
        const single = yield* launch("single");
        single.observe(0, [200]);
        yield* stopUnexplained(scope, single.unit);
        expect(yield* scope.oomKilled("single")).toBe(false);
      }),
    ),
  );

  it.effect("labels a whole-scope kill only when the journal blames systemd-oomd", () =>
    withFakeSystemd(({ scope, oomdKills }) =>
      Effect.gen(function* () {
        // Both units have unloaded as a success by the time the turn fails.
        const killScope = Effect.fnUntraced(function* (threadId: string, byOomd: boolean) {
          const unit = unitOf(
            yield* scope.wrap({ command: "agent", args: [], name: "t", threadId }),
          );
          yield* scope.hold(unit, 100);
          const labeled = yield* Effect.forkChild(scope.oomKilled(threadId));
          const stopping = yield* Effect.forkChild(scope.stop(unit, { sigkill: true }));
          yield* TestClock.adjust("100 millis");
          // The record follows the exit of the scope's last process.
          if (byOomd) oomdKills.add(unit);
          yield* TestClock.adjust("2 seconds");
          yield* Fiber.join(stopping);
          return yield* Fiber.join(labeled);
        });
        expect(yield* killScope("oomd", true)).toBe(true);
        expect(yield* killScope("manual", false)).toBe(false);
      }),
    ),
  );

  it.effect("labels an OOM kill whose exit arrives late, before the delayed stop", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const unit = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" }),
        );
        yield* scope.hold(unit, 100);
        exitedAgent(units, cgroupRoot, unit, {
          populated: true,
          oomPolicy: "continue",
          oomKills: 1,
          procs: [200],
        });
        // The turn fails on the closed pipe before the exit reaches stop().
        const labeled = yield* Effect.forkChild(scope.oomKilled("a"));
        yield* TestClock.adjust("100 millis");
        yield* Effect.forkChild(scope.stop(unit, { sigkill: true, stopDelay: "2 seconds" }));
        yield* TestClock.adjust("100 millis");
        expect(yield* Fiber.join(labeled)).toBe(true);
        expect(stopsOf(calls)).toEqual([]);
        yield* TestClock.adjust("2 seconds");
        expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);
      }),
    ),
  );

  it.effect("retries a stop systemctl failed, which would leave the holder running", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot, failingVerbs }) =>
      Effect.gen(function* () {
        const unit = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" }),
        );
        exitedAgent(units, cgroupRoot, unit, {
          populated: true,
          oomPolicy: "continue",
          oomKills: 0,
          procs: [200],
        });
        failingVerbs.add("show");
        yield* scope.stop(unit);
        // The thread's next session does not end the retries.
        yield* scope.clear("a");
        failingVerbs.delete("show");
        failingVerbs.add("stop");
        yield* TestClock.adjust("5 seconds");
        expect(stopsOf(calls)).toHaveLength(1);
        failingVerbs.delete("stop");
        yield* TestClock.adjust("5 seconds");
        yield* TestClock.adjust("1 minute");
        expect(stopsOf(calls)).toHaveLength(2);
      }),
    ),
  );

  it.effect.each([{ oomPolicy: true }, { oomPolicy: false }])(
    "Force stop kills a thread's own scope but never a shared Codex scope (OOM policy $oomPolicy)",
    ({ oomPolicy }) =>
      withFakeSystemd(
        ({ scope, units, calls, cgroupRoot }) =>
          Effect.gen(function* () {
            const agent = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "t",
              threadId: "a",
            });
            exitedAgent(units, cgroupRoot, unitOf(agent), { populated: true, oomKills: 0 });
            const codex = yield* launchCodex(scope, "b");
            exitedAgent(units, cgroupRoot, unitOf(codex), { populated: true, oomKills: 0 });

            expect(yield* scope.kill("a")).toBe(true);
            expect(
              NodeFS.readFileSync(NodePath.join(cgroupRoot, unitOf(agent), "cgroup.kill"), "utf8"),
            ).toBe("1");
            expect(yield* scope.kill("b")).toBe(false);
            expect(NodeFS.existsSync(NodePath.join(cgroupRoot, unitOf(codex), "cgroup.kill"))).toBe(
              false,
            );
            // The session's tools die with it.
            expect(calls.filter(([, verb]) => verb === "kill")).toEqual([
              ["--user", "kill", "--signal=SIGKILL", `${unitOf(agent).slice(0, -6)}-tool-*.scope`],
            ]);
          }),
        { oomPolicy },
      ),
  );

  it.effect.each([{ expandEnvironment: true }, { expandEnvironment: false }])(
    "delegates every agent scope, and keeps systemd from expanding ${VAR} where it can (supported $expandEnvironment)",
    ({ expandEnvironment }) =>
      withFakeSystemd(
        ({ scope }) =>
          Effect.gen(function* () {
            const agent = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "t",
              threadId: "a",
            });
            const codex = yield* launchCodex(scope, "a");
            const terminal = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "terminal",
              survivesRestart: true,
            });
            for (const launch of [agent, codex, terminal]) {
              expect(launch.args).toContain("--property=Delegate=yes");
              const systemdRunArgs = launch.args.slice(0, launch.args.indexOf("--"));
              expect(systemdRunArgs.includes("--expand-environment=no")).toBe(expandEnvironment);
            }
          }),
        { expandEnvironment },
      ),
  );

  it.effect("follows a live memory or swap change at the next launch", () =>
    withFakeSystemd(({ scope, calls, failingVerbs, memory }) =>
      Effect.gen(function* () {
        const launch = scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const memoryLimits = () =>
          calls
            .filter(
              ([, verb, , slice]) => verb === "set-property" && slice === "app-t3code-agents.slice",
            )
            .map((args) => args.slice(4));
        yield* launch;
        yield* launch;
        expect(memoryLimits()).toEqual([[`MemoryHigh=${10 * GiB}`, `MemoryMax=${12 * GiB}`]]);

        // A VM balloon or `pct set --memory` grows RAM while the server keeps running.
        memory.total = 22 * GiB;
        failingVerbs.add("set-property");
        yield* launch;
        yield* launch;
        failingVerbs.delete("set-property");
        yield* launch;
        yield* launch;
        const grown = [`MemoryHigh=${16 * GiB}`, `MemoryMax=${18 * GiB}`];
        expect(memoryLimits()).toEqual([
          [`MemoryHigh=${10 * GiB}`, `MemoryMax=${12 * GiB}`],
          grown,
          grown,
          grown,
        ]);

        // Without swap, MemoryHigh only throttles; MemoryMax must OOM-kill the runaway.
        memory.swapKb = 0;
        yield* launch;
        expect(memoryLimits().at(-1)).toEqual(["MemoryHigh=infinity", `MemoryMax=${18 * GiB}`]);
      }),
    ),
  );

  it.effect("stops agents a killed server left before startup completes", () =>
    withFakeSystemd(
      ({ scope, calls, stateDir }) =>
        Effect.gen(function* () {
          expect(stopsOf(calls)).toEqual([["--user", "stop", ownedAgentSlice(stateDir)]]);
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(sliceOf(agent)).toBe(ownedAgentSlice(stateDir));
          expect(agent.args).toContain("--property=TimeoutStopSec=10s");
          const terminal = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "terminal",
            survivesRestart: true,
          });
          expect(sliceOf(terminal)).toBe("app-t3code-agents.slice");
          expect(terminal.args).toContain("--no-ask-password");
          // The fork caps terminals too, so one command at the cap must not end the shell.
          expect(terminal.args).toContain("--property=OOMPolicy=continue");
          expect(stopsOf(calls)).toHaveLength(1);
        }),
      { leftovers: true },
    ),
  );

  it.effect("runs a thread world's agent in the thread's slice and stops it after a restart", () =>
    withFakeSystemd(
      ({ scope, calls, stateDir }) =>
        Effect.gen(function* () {
          // The server's key names its agents in threads' slices, so a restarted server stops what
          // a killed one left there before any session resumes.
          const owner = ownedAgentSlice(stateDir).replace(/^app-t3code-agents-|\.slice$/g, "");
          expect(calls.filter(isThreadLeftovers)).toEqual([
            ["--user", "stop", `t3code-${owner}-*.scope`],
          ]);
          const slice = "app-t3code-agents-t0123456789abcdef0123.slice";
          const agent = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "claude",
            threadId: "a",
            slice,
          });
          expect(sliceOf(agent)).toBe(slice);
          expect(agent.unit).toMatch(new RegExp(`^t3code-${owner}-claude-[0-9a-f]{8}\\.scope$`));
          expect(agent.tools?.env.T3CODE_AGENT_SLICE).toBe(slice);
        }),
      { leftovers: true },
    ),
  );

  it.effect("stops agents still running when the server shuts down cleanly", () =>
    Effect.gen(function* () {
      const { unit, calls } = yield* withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
        Effect.gen(function* () {
          const unit = unitOf(
            yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" }),
          );
          exitedAgent(units, cgroupRoot, unit, {
            populated: true,
            oomPolicy: "continue",
            oomKills: 0,
            procs: [200],
          });
          return { unit, calls };
        }),
      );
      expect(stopsOf(calls).flat(), "units stopped once the layer has closed").toContain(unit);
    }),
  );

  it.effect("kills agents that ignore the shutdown stop, but not a terminal", () =>
    Effect.gen(function* () {
      const running = yield* Deferred.make<{
        readonly unit: string;
        readonly calls: ReadonlyArray<ReadonlyArray<string>>;
      }>();
      const server = withFakeSystemd(({ scope, calls, timingOutVerbs }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          yield* scope.wrap({
            command: "agent",
            args: [],
            name: "terminal",
            survivesRestart: true,
          });
          timingOutVerbs.add("stop");
          yield* Deferred.succeed(running, { unit: unitOf(agent), calls });
          return yield* Effect.never;
        }),
      );
      const fiber = yield* Effect.forkChild(server);
      const { unit, calls } = yield* Deferred.await(running);
      // A quit signal interrupts the server.
      yield* Fiber.interrupt(fiber);
      expect(calls.slice(-2)).toEqual([
        ["--user", "stop", unit],
        ["--user", "kill", "--signal=SIGKILL", unit],
      ]);
    }),
  );

  it.effect("startup waits only for the cleanup of leftover agents", () =>
    withFakeSystemd(
      ({ completed }) =>
        Effect.sync(() =>
          // The threads' slices, the state check and the stop. The scope probe and slice limits
          // can finish later.
          expect(completed.length, "systemd calls awaited before startup").toBe(3),
        ),
      { leftovers: true, slow: true },
    ),
  );

  it.effect("first uses share one scope setup, even when another waiter is interrupted", () =>
    withFakeSystemd(
      ({ scope, calls, completed }) =>
        Effect.gen(function* () {
          const setupOf = (from: ReadonlyArray<ReadonlyArray<string>>) =>
            from.filter(([, verb]) => verb === "--scope" || verb === "set-property");
          const interrupted = yield* Effect.forkChild(scope.controlGroups, {
            startImmediately: true,
          });
          const reading = yield* Effect.forkChild(
            scope.controlGroups.pipe(Effect.map(() => setupOf(completed).length)),
            { startImmediately: true },
          );
          const launching = yield* Effect.forkChild(
            scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" }),
            { startImmediately: true },
          );
          yield* Fiber.interrupt(interrupted);

          expect(yield* Fiber.join(reading)).toBe(3);
          expect(unitOf(yield* Fiber.join(launching))).toMatch(/^t3code-t-/);
          expect(setupOf(calls)).toHaveLength(3);
        }),
      { slow: true },
    ),
  );

  it.effect("leaves the slice to another live server sharing this home", () =>
    withFakeSystemd(({ calls }) => Effect.sync(() => expect(stopsOf(calls)).toEqual([])), {
      leftovers: true,
      liveOwner: true,
    }),
  );

  it.effect("stops leftover processes only in an active agent scope", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const unit = unitOf(agent);
        expect(agent.unit).toBe(unit);

        yield* scope.stop("session-2.scope");
        expect(calls.some((args) => args.includes("session-2.scope"))).toBe(false);
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, unit, { populated: false, oomKills: 0 });
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 0 });
        units.get(unit)!.activeState = "deactivating";
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([]);

        units.get(unit)!.activeState = "active";
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );

  it.effect("cleans up an OOM exit without losing its diagnosis on systemd before 253", () =>
    withFakeSystemd(
      ({ scope, units, calls, cgroupRoot }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          const unit = unitOf(agent);
          // The kernel records the kill before the agent's exit reaches us.
          exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 1 });
          yield* scope.stop(unit);
          expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);

          units.set(unit, { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.oomKilled("a")).toBe(true);
        }),
      { oomPolicy: false },
    ),
  );

  it.effect("caps each session, but not a scope that several sessions share", () =>
    withFakeSystemd(({ scope }) =>
      Effect.gen(function* () {
        const server = yield* scope.wrap({ command: "agent", args: [], name: "s", shared: true });
        const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const terminal = yield* scope.wrap({
          command: "agent",
          args: [],
          name: "terminal",
          survivesRestart: true,
        });
        for (const launch of [server, agent, terminal]) {
          expect(launch.args).toContain("--property=OOMPolicy=continue");
        }
        const caps = (launch: { readonly args: ReadonlyArray<string> }) =>
          launch.args.filter((arg) => /^--property=Memory(Swap)?Max=/.test(arg));
        expect(caps(server)).toEqual([]);
        // A cap holds RAM and swap together, so a scope can't grow past it into the slice's swap.
        expect(caps(agent)).toEqual([
          expect.stringMatching(/^--property=MemoryMax=\d+$/),
          "--property=MemorySwapMax=0",
        ]);
        expect(caps(terminal)).toEqual(caps(agent));
        // Only a session's own agent runs its commands in scopes of their own.
        expect([server.tools, agent.tools?.env.T3CODE_AGENT_SCOPE, terminal.tools]).toEqual([
          undefined,
          agent.unit,
          undefined,
        ]);
      }),
    ),
  );

  it.effect("leaves sessions and their tools uncapped where the host says `infinity`", () =>
    withFakeSystemd(
      ({ scope }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(agent.args.filter((arg) => /^--property=Memory(Swap)?Max=/.test(arg))).toEqual([]);
          expect(agent.tools?.env.T3CODE_AGENT_TOOL_MEMORY_MAX).toBe("infinity");
        }),
      { env: { T3CODE_AGENT_SESSION_MEMORY_MAX: "infinity" } },
    ),
  );

  it.effect("reports what a session's scope holds against half its memory cap", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const claude = yield* scope.wrap({ command: "agent", args: [], name: "c", threadId: "a" });
        scopeHolds(units, cgroupRoot, unitOf(claude), { cap: 2 * GiB, anon: GiB, swap: GiB });
        expect(yield* scope.memory("a")).toEqual({ held: 2 * GiB, recycleAt: GiB });

        yield* scope.clear("a");
        expect(yield* scope.memory("a")).toBeUndefined();
      }),
    ),
  );

  it.effect("recycles at the host's size when it comes before half the cap", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        // dev-hauke on 2 Dec: an 8 GiB cap, and sessions of 1 to 2.4 GB that never reached half.
        const big = yield* scope.wrap({ command: "agent", args: [], name: "c", threadId: "a" });
        scopeHolds(units, cgroupRoot, unitOf(big), { cap: 8 * GiB, anon: 2 * GiB, swap: 0 });
        expect(yield* scope.memory("a")).toEqual({ held: 2 * GiB, recycleAt: 1.5 * GiB });

        // A scope without a cap recycles at the host's size.
        const uncapped = yield* scope.wrap({
          command: "agent",
          args: [],
          name: "c",
          threadId: "b",
        });
        scopeHolds(units, cgroupRoot, unitOf(uncapped), { cap: 0, anon: GiB, swap: 0 });
        NodeFS.writeFileSync(NodePath.join(cgroupRoot, unitOf(uncapped), "memory.max"), "max\n");
        expect(yield* scope.memory("b")).toEqual({ held: GiB, recycleAt: 1.5 * GiB });
      }),
    ),
  );

  it.effect("takes the host's recycle size, and `infinity` leaves half the cap", () =>
    Effect.gen(function* () {
      yield* withFakeSystemd(
        ({ scope, units, cgroupRoot }) =>
          Effect.gen(function* () {
            const claude = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "c",
              threadId: "a",
            });
            scopeHolds(units, cgroupRoot, unitOf(claude), { cap: 8 * GiB, anon: GiB, swap: 0 });
            expect(yield* scope.memory("a")).toEqual({ held: GiB, recycleAt: 512 * 1024 ** 2 });
          }),
        { env: { T3CODE_AGENT_SESSION_RECYCLE_AT: "512M" } },
      );
      yield* withFakeSystemd(
        ({ scope, units, cgroupRoot }) =>
          Effect.gen(function* () {
            const claude = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "c",
              threadId: "a",
            });
            scopeHolds(units, cgroupRoot, unitOf(claude), { cap: 8 * GiB, anon: GiB, swap: 0 });
            expect(yield* scope.memory("a")).toEqual({ held: GiB, recycleAt: 4 * GiB });
          }),
        { env: { T3CODE_AGENT_SESSION_RECYCLE_AT: "infinity" } },
      );
    }),
  );

  it.effect("reports nothing for an app-server several threads share", () =>
    withFakeSystemd(
      ({ scope, units, cgroupRoot }) =>
        Effect.gen(function* () {
          // Without OOMPolicy on scopes, the app-server gets a capped scope its thread tracks.
          const codex = yield* launchCodex(scope, "b");
          scopeHolds(units, cgroupRoot, unitOf(codex), { cap: 4 * GiB, anon: 3 * GiB, swap: 0 });
          expect(yield* scope.memory("b")).toBeUndefined();
        }),
      { oomPolicy: false },
    ),
  );

  it.effect("confines agents to their own processes, but not terminals", () => {
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-own-processes-"));
    const launcher = NodePath.join(bin, "own-processes");
    const agentExec = NodePath.join(bin, "agent-exec");
    for (const file of [launcher, agentExec]) NodeFS.writeFileSync(file, "", { mode: 0o755 });
    const runs = (launch: { readonly args: ReadonlyArray<string> }, name: string) =>
      launch.args.slice(launch.args.findIndex((arg) => arg.endsWith(`/${name}`)));
    return withFakeSystemd(
      ({ scope }) =>
        Effect.gen(function* () {
          const input = { command: "agent", args: ["--flag"], name: "t" };
          for (const agent of [
            yield* scope.wrap({ ...input, threadId: "a" }),
            yield* scope.wrap({ ...input, shared: true }),
            // A watch, and a provider's service that outlives this server.
            yield* scope.wrap(input),
            yield* scope.wrap({ ...input, shared: true, survivesRestart: true }),
          ]) {
            expect(runs(agent, "own-processes")).toEqual([
              launcher,
              expect.stringMatching(/\/agent$/),
              "--flag",
            ]);
          }
          const terminal = yield* scope.wrap({ ...input, survivesRestart: true });
          expect(terminal.args).not.toContain(launcher);
          // The launcher is out of sight in a project's environment, so agent-exec does it there.
          const inProject = yield* scope.wrap({ ...input, command: agentExec, threadId: "a" });
          expect(runs(inProject, "agent-exec")).toEqual([agentExec, "--own-processes", "--flag"]);
          NodeFS.rmSync(launcher);
          const without = yield* scope.wrap({ ...input, threadId: "a" });
          expect(without.args).not.toContain(launcher);
          expect(without.args.at(-1)).toBe("--flag");
        }),
      { env: { T3CODE_OWN_PROCESSES: launcher, T3CODE_EXECUTION_LAUNCHER: agentExec } },
    ).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(bin, { recursive: true, force: true }))),
    );
  });

  it.effect("confines agents on a host without a systemd user manager", () =>
    withFakeSystemd(
      ({ scope }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: ["--flag"], name: "t" });
          expect(agent.unit).toBeUndefined();
          expect(agent.args.slice(-3)).toEqual([
            "/bin/sh",
            expect.stringMatching(/\/agent$/),
            "--flag",
          ]);
        }),
      { runtimeDir: "", env: { T3CODE_OWN_PROCESSES: "/bin/sh" } },
    ),
  );

  it.effect("starts each command a session's agent runs in a capped scope of its own", () => {
    // The fake host's 16 GiB give each session 4 GiB, and each of its commands as much.
    return withFakeSystemd(({ scope, stateDir }) =>
      Effect.gen(function* () {
        const agent = yield* scope.wrap({ command: "agent", args: [], name: "c", threadId: "a" });
        const tools = agent.tools!;
        expect(tools.launcher).toBe(NodePath.join(stateDir, "agent-tool-scope"));
        // The fake systemd-run records its arguments and runs the command after `--`.
        const systemdRun = /^exec '([^']+)'/m.exec(
          NodeFS.readFileSync(tools.launcher, "utf8"),
        )![1]!;
        const bin = NodePath.dirname(systemdRun);
        const recorded = NodePath.join(bin, "systemd-run.args");
        NodeFS.writeFileSync(
          systemdRun,
          `#!/bin/sh\nprintf '%s\\n' "$@" > '${recorded}'\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n`,
          { mode: 0o755 },
        );
        // Where the host's coreutils are: the launcher names its scope with od and tr.
        const coreutils = NodeChildProcess.execFileSync(
          "/bin/sh",
          ["-c", 'dirname "$(command -v od)"'],
          { encoding: "utf8" },
        ).trim();
        const bashDirectory = NodePath.join(bin, "bash");
        NodeFS.mkdirSync(bashDirectory);
        const run = NodeChildProcess.spawnSync(
          tools.launcher,
          [
            'echo "${BASH_VERSION:+bash} ${T3CODE_AGENT_SCOPE-none} ${CLAUDE_CODE_SHELL_PREFIX-none}"',
          ],
          {
            // Claude Code runs Bash commands with Bash or Zsh even when $SHELL names another.
            env: {
              ...tools.env,
              CLAUDE_CODE_SHELL_PREFIX: tools.launcher,
              // A directory passes `-x`; only an executable file is a shell.
              CLAUDE_CODE_SHELL: bashDirectory,
              SHELL: "/nonexistent/fish",
              PATH: `${coreutils}:/bin`,
            },
            encoding: "utf8",
          },
        );
        // An agent the command starts is no part of this session.
        expect(run.stdout).toBe("bash none none\n");
        const args = NodeFS.readFileSync(recorded, "utf8").trim().split("\n");
        expect(args).toEqual(
          expect.arrayContaining([
            "--user",
            "--scope",
            "--collect",
            "--expand-environment=no",
            "--description=T3 Code agent tool",
            `--slice=${sliceOf(agent)}`,
            `--property=BindsTo=${agent.unit}`,
            `--property=After=${agent.unit}`,
            "--property=OOMPolicy=kill",
            `--property=MemoryMax=${4 * GiB}`,
            "--property=MemorySwapMax=0",
          ]),
        );
        expect(args.find((arg) => arg.startsWith("--unit="))).toMatch(
          new RegExp(`^--unit=${agent.unit!.slice(0, -6)}-tool-\\d+-r\\d+\\.scope$`),
        );
      }),
    );
  });

  it.effect("reports a scope systemd-oomd killed, though the kernel counted no OOM kill", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        // oomd marks the cgroup before it kills it; systemd notices only once the cgroup empties.
        const first = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        exitedAgent(units, cgroupRoot, unitOf(first), {
          populated: true,
          oomKills: 0,
          oomdKills: 1,
        });
        expect(yield* scope.oomKilled("a")).toBe(true);

        const second = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "b" });
        const unit = unitOf(second);
        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 0, oomdKills: 1 });
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([]);
        units.delete(unit);
        NodeFS.rmSync(NodePath.join(cgroupRoot, unit), { recursive: true });
        expect(yield* scope.oomKilled("b")).toBe(true);
      }),
    ),
  );
});

describe("macOS launch marker", () => {
  it.each([
    ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", true],
    ["/Applications/Visual Studio Code.app/Contents/MacOS/Electron", true],
    [
      "/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python",
      false,
    ],
    [
      "/opt/homebrew/Cellar/python@3.13/3.13.1/Frameworks/Python.framework/Versions/3.13/Resources/Python.app/Contents/MacOS/Python",
      false,
    ],
    ["/Applications/Xcode.app/Contents/Developer/usr/bin/python3", false],
    ["/opt/homebrew/bin/node", false],
  ])("tells an app from a job: %s", (executable, app) => {
    expect(isMacApp(executable)).toBe(app);
  });

  it("stops a job and its children, but not an app a job launched or the app's helpers", () => {
    const node = "/opt/homebrew/bin/node";
    const editor = "/Applications/Visual Studio Code.app/Contents/MacOS/Electron";
    const helper =
      "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper.app/Contents/MacOS/Code Helper";
    const row = (ppid: number, startedAt = 100) => ({ ppid, startedAt });
    const table = new Map([
      [10, row(1)], // launcher the agent detached, waiting for the editor
      [11, row(10)], // editor
      [12, row(11)], // editor helper, launched without the marker
      [20, row(1)], // detached job
      [21, row(20)], // its `/bin/sleep`, whose environment SIP hides
      [30, row(1, 50)], // the user's shell, older than the agent
      [31, row(30)],
    ]);
    const executables = new Map([
      [10, node],
      [11, editor],
      [12, helper],
      [20, node],
      [21, "/bin/sleep"],
    ]);
    expect(macTreesStartedSince(table, 100)).toEqual([10, 11, 12, 20, 21]);
    expect(selectMacJobs(table, [10, 11, 20], executables)).toEqual([10, 20, 21]);
  });

  it("reads the marker from the environment, never from an argument", () => {
    const launch = (args: ReadonlyArray<string>, env: ReadonlyArray<string>) => {
      const body = Buffer.from(["/usr/bin/job", "", "", ...args, ...env, ""].join("\0"));
      const output = Buffer.concat([Buffer.alloc(4), body]);
      output.writeInt32LE(args.length, 0);
      return parseMacProcessLaunch(output, output.byteLength, "UNIT");
    };
    expect(launch(["job", "UNIT=argument"], ["HOME=/", "UNIT=marked"])).toEqual({
      executable: "/usr/bin/job",
      value: "marked",
    });
    expect(launch(["job", "UNIT=argument"], ["HOME=/"]).value).toBeUndefined();
  });
});

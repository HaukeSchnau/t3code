// @effect-diagnostics nodeBuiltinImport:off -- fake systemd binaries live in a temp dir.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { makeCodexAppServerSpawnCommand } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";
import {
  agentMemoryLimits,
  classifyScope,
  make,
  ownedAgentSlice,
  type ScopeState,
  parseOomScoreAdjust,
  sessionRecycleAt,
} from "./agentScope.ts";

const GiB = 1024 ** 3;
const memory = vi.hoisted(() => ({ total: 16 * 1024 ** 3, swapKb: 2 * 1024 ** 2 }));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  totalmem: () => memory.total,
}));

const running: ScopeState = {
  loadState: "loaded",
  activeState: "active",
  result: "success",
  oomPolicy: "stop",
  oomKills: 0,
  populated: true,
};

describe("classifyScope", () => {
  it("reports an OOM kill only once systemd records it", () => {
    expect(classifyScope({ ...running, activeState: "failed", result: "oom-kill" })).toBe(
      "oom-killed",
    );
    expect(classifyScope({ ...running, oomKills: 1 })).toBe("stopping");
    expect(classifyScope({ ...running, populated: false })).toBe("stopping");
    expect(classifyScope({ ...running, activeState: "deactivating" })).toBe("stopping");
  });

  it("reports a continuing scope's OOM kills that were not reported yet", () => {
    expect(classifyScope({ ...running, oomKills: 1 }, 0)).toBe("oom-killed");
    expect(classifyScope({ ...running, oomKills: 1 }, 1)).toBe("running");
    expect(classifyScope({ ...running, activeState: "inactive", oomKills: 2 }, 1)).toBe(
      "oom-killed",
    );
    expect(classifyScope({ ...running, populated: false }, 0)).toBe("running");
  });
});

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
    readonly failingVerbs: Set<string>;
    readonly stateDir: string;
    readonly cgroupRoot: string;
  }) => Effect.Effect<A, E>,
  // A user manager older than systemd 253 rejects OOMPolicy on scopes, and
  // systemd-run older than 254 rejects --expand-environment. One older than 250 has no
  // DefaultOOMScoreAdjust and prints nothing for it.
  {
    oomPolicy = true,
    managerOomScore = "",
    expandEnvironment = true,
    stopFails = false,
    leftovers = false,
    liveOwner = false,
    noBinSh = false,
    noScopes = false,
    relativePath = false,
    env = {},
  }: {
    readonly oomPolicy?: boolean;
    readonly managerOomScore?: string;
    readonly expandEnvironment?: boolean;
    readonly stopFails?: boolean;
    readonly leftovers?: boolean;
    readonly liveOwner?: boolean;
    readonly noBinSh?: boolean;
    readonly noScopes?: boolean;
    readonly relativePath?: boolean;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
) =>
  Effect.gen(function* () {
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-scope-"));
    for (const name of ["systemd-run", "systemctl", "getfattr", "agent", "sh"]) {
      NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
    }
    const cgroupRoot = NodePath.join(bin, "cgroup");
    const searchPath = relativePath ? NodePath.relative(process.cwd(), bin) : bin;
    const units = new Map<string, FakeUnit>();
    const calls: Array<ReadonlyArray<string>> = [];
    const failingVerbs = new Set<string>();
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
        Effect.sync(() => {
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
          if (!oomPolicy && args.some((arg) => arg.startsWith("--property=OOMPolicy="))) {
            return output("", 1);
          }
          if (!expandEnvironment && args.some((arg) => arg.startsWith("--expand-environment"))) {
            return output("", 1);
          }
          const [, verb, unit = ""] = args;
          if (failingVerbs.has(verb!)) return output("", 1);
          if (stopFails && verb === "stop") {
            return {
              ...output(""),
              stderr: `Failed to stop ${args.at(-1)}: Unit not loaded.`,
              code: ChildProcessSpawner.ExitCode(5),
            };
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
        }),
    });
    const fileSystem = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    if (leftovers) {
      units.set(ownedAgentSlice(stateDir), { activeState: "active", result: "success" });
    }
    const scope = yield* make.pipe(
      Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: liveOwner }),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(
        HostProcess.Environment,
        noScopes
          ? { ...env, PATH: searchPath }
          : { ...env, PATH: searchPath, XDG_RUNTIME_DIR: "/run/user/1" },
      ),
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        exists: (path) =>
          noBinSh && path === "/bin/sh" ? Effect.succeed(false) : fileSystem.exists(path),
        readFileString: (path, encoding) =>
          path === "/proc/meminfo"
            ? Effect.sync(() => `MemTotal:       16384 kB\nSwapTotal:      ${memory.swapKb} kB\n`)
            : fileSystem.readFileString(path.replace("/sys/fs/cgroup", cgroupRoot), encoding),
        readDirectory: (path, options) =>
          fileSystem.readDirectory(path.replace("/sys/fs/cgroup", cgroupRoot), options),
        writeFileString: (path, data, options) =>
          fileSystem.writeFileString(path.replace("/sys/fs/cgroup", cgroupRoot), data, options),
      }),
    );
    return yield* body({ scope, units, calls, failingVerbs, stateDir, cgroupRoot }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(bin, { recursive: true, force: true }))),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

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
  }: {
    readonly populated: boolean;
    readonly oomKills: number | undefined;
    readonly oomdKills?: number;
    readonly oomPolicy?: string;
  },
) => {
  const controlGroup = `/${unit}`;
  NodeFS.mkdirSync(NodePath.join(cgroupRoot, controlGroup), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(cgroupRoot, controlGroup, "cgroup.events"),
    `populated ${populated ? 1 : 0}\nfrozen 0\n`,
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
  it.effect("launches through sh from PATH when the host has no /bin/sh", () =>
    Effect.gen(function* () {
      const withScopes = yield* withFakeSystemd(({ scope }) =>
        scope.wrap({ command: "agent", args: [], name: "t" }),
      );
      expect(withScopes.command).toBe("/bin/sh");
      for (const noScopes of [false, true]) {
        for (const relativePath of [false, true]) {
          const launch = yield* withFakeSystemd(
            ({ scope }) => scope.wrap({ command: "agent", args: [], name: "t" }),
            { noBinSh: true, noScopes, relativePath },
          );
          expect(NodePath.basename(launch.command)).toBe("sh");
          expect(launch.command).not.toBe("/bin/sh");
          expect(NodePath.isAbsolute(launch.command)).toBe(true);
          expect(launch.shell).toBe(launch.command);
          expect(NodePath.basename(String(launch.args.at(-1)))).toBe("agent");
          if (noScopes) expect(launch.args).not.toContain("--scope");
        }
      }
    }),
  );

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

  it.effect.skipIf(!symlinksSupported)(
    "keeps a symlinked parent in absolute and relative executable paths",
    () =>
      withFakeSystemd(({ scope }) =>
        Effect.gen(function* () {
          const plain = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "s" });
          const bin = NodePath.dirname(String(plain.args.at(-1)));
          NodeFS.mkdirSync(NodePath.join(bin, "real", "sub"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(bin, "real", "agent"), "", { mode: 0o755 });
          NodeFS.symlinkSync(NodePath.join(bin, "real", "sub"), NodePath.join(bin, "link"));
          // The kernel follows the link before "..", so this names real/agent, not bin/agent.
          const command = `${NodePath.join(bin, "link")}/../agent`;
          const wrapped = yield* scope.wrap({ command, args: [], name: "t", threadId: "s" });
          expect(wrapped.args.at(-1)).toBe(command);
          // A relative path is anchored to the cwd the same way, without collapsing "..".
          const relative = `${NodePath.relative(process.cwd(), NodePath.join(bin, "link"))}/../agent`;
          const anchored = yield* scope.wrap({
            command: relative,
            args: [],
            name: "t",
            threadId: "s",
          });
          expect(anchored.args.at(-1)).toBe(`${process.cwd()}${NodePath.sep}${relative}`);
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

  it.effect("reports each live agent scope's cgroup with the thread that owns it", () =>
    withFakeSystemd(({ scope, units, cgroupRoot, stateDir }) =>
      Effect.gen(function* () {
        expect(yield* scope.controlGroups).toBeUndefined();
        units.set("app-t3code-agents.slice", {
          activeState: "active",
          result: "success",
          controlGroup: "/agents",
        });
        const agent = yield* scope.wrap({
          command: "agent",
          args: [],
          name: "claude",
          threadId: "a",
        });
        const codex = yield* launchCodex(scope, "b");
        const owned = NodePath.join("/agents", ownedAgentSlice(stateDir));
        for (const unit of [unitOf(agent), unitOf(codex)]) {
          NodeFS.mkdirSync(NodePath.join(cgroupRoot, owned, unit), { recursive: true });
        }

        const groups = yield* scope.controlGroups;
        expect(groups?.slice).toBe("/agents");
        expect(groups?.scopes.toSorted((a, b) => a.agent.localeCompare(b.agent))).toEqual([
          { path: NodePath.join(owned, unitOf(agent)), threadId: "a", agent: "claude" },
          { path: NodePath.join(owned, unitOf(codex)), threadId: undefined, agent: "codex" },
        ]);
      }),
    ),
  );

  it.effect("keeps a running scope while hundreds of other threads launch", () =>
    withFakeSystemd(({ scope, units }) =>
      Effect.gen(function* () {
        const live = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "live" });
        units.set(unitOf(live), { activeState: "active", result: "success" });
        for (let index = 0; index < 600; index++) {
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: `other-${index}` });
        }
        units.set(unitOf(live), { activeState: "failed", result: "oom-kill" });
        expect(yield* scope.oomKilled("live")).toBe(true);
      }),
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

  it.effect("caps agent memory and yields CPU, disk, and tasks to the server", () =>
    withFakeSystemd(({ scope, calls }) =>
      Effect.gen(function* () {
        yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const setProperties = calls.filter(([, verb]) => verb === "set-property");
        expect(setProperties).toEqual([
          [
            "--user",
            "set-property",
            "--runtime",
            "app-t3code-agents.slice",
            expect.stringMatching(/^MemoryHigh=\d+$/),
            expect.stringMatching(/^MemoryMax=\d+$/),
          ],
          [
            "--user",
            "set-property",
            "--runtime",
            "app-t3code.slice",
            "CPUWeight=10",
            "IOWeight=10",
            "TasksMax=25%",
          ],
        ]);
      }),
    ),
  );

  it.effect("follows a live memory or swap change at the next launch", () => {
    memory.total = 16 * GiB;
    memory.swapKb = 2 * 1024 ** 2;
    return withFakeSystemd(({ scope, calls, failingVerbs }) =>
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
        memory.swapKb = 2 * 1024 ** 2;
      }),
    );
  });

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

  it.effect.each([true, false])(
    "cleans up an OOM exit without losing its diagnosis (OOMPolicy=%s)",
    (oomPolicy) =>
      withFakeSystemd(
        ({ scope, units, calls, cgroupRoot }) =>
          Effect.gen(function* () {
            const agent = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "t",
              threadId: "a",
            });
            const unit = unitOf(agent);
            // The kernel records the kill before the agent's exit reaches us.
            exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 1 });
            yield* scope.stop(unit);
            expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);

            if (oomPolicy) {
              // Under OOMPolicy=continue systemd records no result, and the stop removes the scope.
              units.delete(unit);
              expect(yield* scope.oomKilled("a")).toBe(true);
              expect(yield* scope.oomKilled("a")).toBe(false);
            } else {
              units.set(unit, { activeState: "failed", result: "oom-kill" });
              expect(yield* scope.oomKilled("a")).toBe(true);
            }
          }),
        { oomPolicy },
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

  it.effect("starts each command a session's agent runs in a capped scope of its own", () => {
    // 16 GiB of RAM gives each session 4 GiB, and each of its commands as much.
    memory.total = 16 * GiB;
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

  it.effect("reports each OOM kill in a session that outlives it once", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const unit = unitOf(agent);
        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 0 });
        expect(yield* scope.oomKilled("a")).toBe(false);

        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 1 });
        expect(yield* scope.oomKilled("a")).toBe(true);
        expect(yield* scope.oomKilled("a")).toBe(false);

        exitedAgent(units, cgroupRoot, unit, { populated: false, oomKills: 2 });
        units.get(unit)!.activeState = "inactive";
        expect(yield* scope.oomKilled("a")).toBe(true);
      }),
    ),
  );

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

  it.effect("stops a shared Codex scope after a tool in it was OOM-killed", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const unit = unitOf(yield* launchCodex(scope, "a"));
        exitedAgent(units, cgroupRoot, unit, {
          populated: true,
          oomKills: 1,
          oomPolicy: "continue",
        });
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);
      }),
    ),
  );

  it.effect("reports failed daemon cleanup without failing session teardown", () => {
    const warnings: Array<unknown> = [];
    const logger = Logger.make(({ message }) => {
      warnings.push(message);
    });
    return withFakeSystemd(
      ({ scope, units, cgroupRoot }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          exitedAgent(units, cgroupRoot, unitOf(agent), { populated: true, oomKills: 0 });
          yield* scope.stop(unitOf(agent));
          expect(warnings.flat()).toContain("Could not stop an exited agent's scope");
        }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false }))),
      { stopFails: true },
    );
  });

  it.effect("leaves a quiet slice alone", () =>
    withFakeSystemd(({ scope, calls }) =>
      Effect.gen(function* () {
        yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        expect(stopsOf(calls)).toEqual([]);
      }),
    ),
  );
});

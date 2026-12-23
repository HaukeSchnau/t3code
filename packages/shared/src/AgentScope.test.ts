// oxlint-disable effecttsgo/node-builtin-import -- runs the generated launch command with spawnSync to check its real quoting
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import {
  AGENT_OOM_SCORE_ADJ,
  AgentScope,
  agentScopeCommand,
  agentScopeLauncherScript,
  agentToolScopeScript,
  createScopeStopper,
} from "./AgentScope.ts";
import * as HostProcess from "./HostProcess.ts";

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("agentScopeCommand", () => {
  it("raises the OOM score and execs the command with its arguments in the same process", () => {
    const launch = agentScopeCommand({
      command: "/bin/sh",
      args: [
        "-c",
        'printf "%s\\n" "$$" "$(cat /proc/self/oom_score_adj)" "$@"',
        "agent",
        "a b",
        "$HOME",
      ],
    });
    const child = NodeChildProcess.spawnSync(launch.command, [...launch.args], {
      encoding: "utf8",
    });
    const [pid, score, ...args] = child.stdout.trimEnd().split("\n");
    expect(Number(pid)).toBe(child.pid);
    // At least: a CI job whose score systemd set to 1000 cannot lower it.
    expect(Number(score)).toBeGreaterThanOrEqual(AGENT_OOM_SCORE_ADJ);
    expect(args).toEqual(["a b", "$HOME"]);

    const scoped = (oomScoreAdjust: number | undefined) => {
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-scoped-"));
      try {
        // Stands in for systemd-run, which execs the agent in the same process.
        const systemdRun = NodePath.join(directory, "systemd-run");
        NodeFS.writeFileSync(systemdRun, "#!/bin/sh\ncat /proc/self/oom_score_adj\n", {
          mode: 0o700,
        });
        const scopedLaunch = agentScopeCommand({
          command: "agent",
          args: [],
          scope: {
            systemdRun,
            slice: "app.slice",
            unit: "t3code-agent.scope",
            runtimeDir: directory,
            options: [],
            oomScoreAdjust,
          },
        });
        return Number(
          NodeChildProcess.spawnSync(scopedLaunch.command, [...scopedLaunch.args], {
            encoding: "utf8",
          }).stdout.trim(),
        );
      } finally {
        NodeFS.rmSync(directory, { recursive: true, force: true });
      }
    };
    // The user manager's score for its units, or upstream's without one.
    expect(scoped(900)).toBeGreaterThanOrEqual(900);
    expect(scoped(undefined)).toBeGreaterThanOrEqual(AGENT_OOM_SCORE_ADJ);

    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-launcher-"));
    try {
      const launcher = NodePath.join(directory, "launch's");
      NodeFS.writeFileSync(launcher, agentScopeLauncherScript(launch), { mode: 0o700 });
      const launched = NodeChildProcess.spawnSync(launcher, ["--flag", "it's"], {
        encoding: "utf8",
      });
      const [launchedPid, launchedScore, ...launchedArgs] = launched.stdout.trimEnd().split("\n");
      expect(Number(launchedPid)).toBe(launched.pid);
      expect(Number(launchedScore)).toBeGreaterThanOrEqual(AGENT_OOM_SCORE_ADJ);
      expect(launchedArgs).toEqual(["a b", "$HOME", "--flag", "it's"]);
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("agentToolScopeScript", () => {
  /** The memory properties the script hands systemd-run for a session capped at `max`. */
  const memoryProperties = (max: string) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-tool-scope-"));
    const systemdRun = NodePath.join(dir, "systemd-run");
    NodeFS.writeFileSync(systemdRun, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
    const script = NodePath.join(dir, "tool");
    NodeFS.writeFileSync(script, agentToolScopeScript({ systemdRun, options: [] }), {
      mode: 0o755,
    });
    const child = NodeChildProcess.spawnSync(script, ["true"], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        SHELL: "/bin/sh",
        T3CODE_AGENT_SCOPE: "t3-agent-a.scope",
        T3CODE_AGENT_SLICE: "app-t3code-agents.slice",
        T3CODE_AGENT_TOOL_MEMORY_MAX: max,
      },
    });
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(0);
    return child.stdout.split("\n").filter((arg) => /^--property=Memory/.test(arg));
  };

  it("caps a tool at its session's cap, swap included", () => {
    expect(memoryProperties("8589934592")).toEqual([
      "--property=MemoryMax=8589934592",
      "--property=MemorySwapMax=0",
    ]);
  });

  it("leaves a tool uncapped where the host leaves sessions uncapped", () => {
    expect(memoryProperties("infinity")).toEqual([]);
  });
});

describe("createScopeStopper", () => {
  it.effect("finishes one stop despite interruption and keeps T3's own SIGKILL out of it", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const calls: Array<boolean | undefined> = [];
      const scope = {
        ...AgentScope.defaultValue(),
        stop: (_unit: string, options?: { readonly sigkill?: boolean | undefined }) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
            calls.push(options?.sigkill);
          }),
      };

      const exited = createScopeStopper(scope, "t3code-a.scope");
      const onExit = exited.stop(true);
      exited.beginTeardown();
      const observer = yield* Effect.forkChild(onExit);
      yield* Deferred.await(entered);
      const closing = yield* Effect.forkChild(Fiber.interrupt(observer));
      yield* Deferred.succeed(release, undefined);
      yield* exited.stop();
      yield* Fiber.join(closing);
      expect(calls).toEqual([true]);

      const closed = createScopeStopper(scope, "t3code-b.scope");
      closed.beginTeardown();
      yield* closed.stop(true);
      expect(calls).toEqual([true, false]);
    }),
  );
});

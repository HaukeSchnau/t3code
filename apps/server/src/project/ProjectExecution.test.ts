import { assert, it } from "@effect/vitest";
import * as ChildProcess from "effect/process/ChildProcess";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import {
  projectExecutionArguments,
  separateProjectAcpSpawn,
  separateProjectSessionCapabilities,
  withProjectExecution,
} from "./ProjectExecution.ts";

it("wraps both sides of a pipeline while preserving cwd, env and pipe options", () => {
  const source = ChildProcess.make("printf", ["a b"], { cwd: "/project", env: { TOKEN: "value" } });
  const destination = ChildProcess.make("cat", [], { cwd: "/project" });
  const wrapped = withProjectExecution(ChildProcess.pipeTo(source, destination), "/bin/agent-exec");
  assert.equal(wrapped._tag, "PipedCommand");
  if (wrapped._tag !== "PipedCommand") return;
  for (const part of [wrapped.left, wrapped.right]) {
    assert.equal(part._tag, "StandardCommand");
    if (part._tag !== "StandardCommand") continue;
    assert.equal(part.command, "/bin/agent-exec");
    assert.equal(part.options.cwd, "/project");
  }
  if (wrapped.left._tag === "StandardCommand") {
    assert.deepEqual(wrapped.left.args, ["exec", "--cwd", "/project", "--", "printf", "a b"]);
    assert.deepEqual(wrapped.left.options.env, { TOKEN: "value" });
  }
});

it("leaves host probes and unconfigured environments unchanged", () => {
  const command = ChildProcess.make("codex", ["--version"]);
  assert.strictEqual(withProjectExecution(command, "/bin/agent-exec"), command);
  assert.strictEqual(withProjectExecution(command, undefined), command);
});

it("keeps shell metacharacters literal when constructing terminal arguments", () => {
  assert.deepEqual(
    projectExecutionArguments("/project with spaces", "/bin/bash", ["-c", "echo $HOME"]),
    ["exec", "--cwd", "/project with spaces", "--", "/bin/bash", "-c", "echo $HOME"],
  );
});

it("gives each Codex thread its own process on a launcher host", () => {
  const launcherHost = separateProjectSessionCapabilities(CodexProviderCapabilities, {
    T3CODE_EXECUTION_LAUNCHER: "/bin/agent-exec",
  });
  assert.isFalse(launcherHost.sessions.supportsMultipleProviderThreadsPerSession);
  assert.isTrue(launcherHost.sessions.supportsModelSwitchInSession);
  assert.strictEqual(
    separateProjectSessionCapabilities(CodexProviderCapabilities, {}),
    CodexProviderCapabilities,
  );
});

it("starts an ACP agent through the launcher, with its MCP endpoint and slice in the environment", () => {
  const spawn = {
    command: "/bin/agy",
    args: ["acp"],
    cwd: "/host/project",
    env: { T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:4000/mcp", GEMINI_HOME: "/profile" },
    extendEnv: false,
  };
  assert.strictEqual(separateProjectAcpSpawn(spawn, undefined), spawn);
  assert.deepEqual(
    separateProjectAcpSpawn(
      spawn,
      {
        launcher: "/bin/agent-exec",
        hostCwd: "/host/project",
        cwd: "/home/agent/project",
        id: "0123456789abcdef0123",
        listenerAddress: async () => "127.64.1.2",
        scratch: "/state/tmp",
        endpoint: (url) => url.replace("127.0.0.1", "10.0.2.2"),
        slice: "app-t3code-agents-world.slice",
      },
      ["--antigravity-profile", "/profile"],
    ),
    {
      command: "/bin/agent-exec",
      args: [
        "exec",
        "--antigravity-profile",
        "/profile",
        "--cwd",
        "/host/project",
        "--",
        "/bin/agy",
        "acp",
      ],
      env: { T3_ACP_MCP_ENDPOINT: "http://10.0.2.2:4000/mcp", GEMINI_HOME: "/profile" },
      extendEnv: false,
      slice: "app-t3code-agents-world.slice",
    },
  );
});

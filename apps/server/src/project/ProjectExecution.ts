import type { AcpSpawnInput } from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import { isSeparateProject, projectProviderView } from "./SeparateProjectRegistry.ts";
import * as ChildProcess from "effect/process/ChildProcess";

/**
 * The launch of a command in the project environment registered for `cwd`. Callers have resolved
 * the registration already, so `exec` fails rather than running on the host if it is gone.
 */
export function projectExecutionArguments(
  cwd: string,
  command: string,
  args: readonly string[],
  launcherOptions: readonly string[] = [],
) {
  return ["exec", ...launcherOptions, "--cwd", cwd, "--", command, ...args];
}

export function withProjectExecution(
  command: ChildProcess.Command,
  launcher: string | undefined,
): ChildProcess.Command {
  if (!launcher) return command;
  if (command._tag === "PipedCommand") {
    return ChildProcess.pipeTo(
      withProjectExecution(command.left, launcher),
      withProjectExecution(command.right, launcher),
      command.options,
    );
  }
  const cwd = command.options.cwd;
  if (!cwd) return command;
  return ChildProcess.prefix(command, launcher, ["exec", "--cwd", cwd, "--"]);
}

const inspectRegistry = <A>(lookup: () => Promise<A>) =>
  Effect.tryPromise({
    try: lookup,
    catch: (cause) =>
      PlatformError.systemError({
        _tag: "Unknown",
        module: "ProjectExecution",
        method: "lookup",
        cause,
        description: "Could not inspect the project environment.",
      }),
  });

const requireLauncher = (environment: NodeJS.ProcessEnv) => {
  const launcher = environment.T3CODE_EXECUTION_LAUNCHER;
  return launcher
    ? Effect.succeed(launcher)
    : Effect.fail(
        PlatformError.badArgument({
          module: "ProjectExecution",
          method: "launch",
          description: "This separate project requires the managed execution launcher.",
        }),
      );
};

/** Resolve before spawning so ordinary project commands avoid an extra launcher process. */
export const executionLauncherForCwd = Effect.fn("ProjectExecution.launcherForCwd")(function* (
  cwd: string,
  environment: NodeJS.ProcessEnv,
) {
  const separate = yield* inspectRegistry(() =>
    isSeparateProject(cwd, environment.AGENT_EXEC_STATE),
  );
  return separate ? yield* requireLauncher(environment) : undefined;
});

/** Counts a registration that cannot be read, so nothing of such a project starts on the host. */
export const inSeparateProject = Effect.fn("ProjectExecution.inSeparateProject")(function* (
  cwd: string,
  environment: NodeJS.ProcessEnv,
) {
  return yield* inspectRegistry(() => isSeparateProject(cwd, environment.AGENT_EXEC_STATE)).pipe(
    Effect.orElseSucceed(() => true),
  );
});

export const resolveProjectExecution = Effect.fn("ProjectExecution.resolve")(function* (
  command: ChildProcess.Command,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<ChildProcess.Command, PlatformError.PlatformError> {
  if (command._tag === "PipedCommand") {
    const left = yield* resolveProjectExecution(command.left, environment);
    const right = yield* resolveProjectExecution(command.right, environment);
    return ChildProcess.pipeTo(left, right, command.options);
  }
  if (!command.options.cwd) return command;
  const launcher = yield* executionLauncherForCwd(command.options.cwd, environment);
  return withProjectExecution(command, launcher);
});

const SEPARATE_PROJECT_DRIVERS: ReadonlySet<string> = new Set([
  "codex",
  "claudeAgent",
  "antigravity",
]);

/** Other providers' launch paths are unverified, so they must not start on the host instead. */
export const assertSeparateProjectDriver = Effect.fn("ProjectExecution.assertDriver")(function* (
  driver: string,
  cwd: string | null,
  environment: NodeJS.ProcessEnv,
) {
  if (cwd === null || SEPARATE_PROJECT_DRIVERS.has(driver)) return;
  if ((yield* executionLauncherForCwd(cwd, environment)) === undefined) return;
  return yield* PlatformError.badArgument({
    module: "ProjectExecution",
    method: "provider",
    description:
      "This project runs in a separate environment, which only supports Codex, Claude and Antigravity. Switch the thread to one of them.",
  });
});

/**
 * A provider session for a registered project. The process launches through the launcher
 * in `hostCwd`; provider protocol paths and host integrations use the agent's view.
 * Undefined for unregistered cwds, which keep the provider's ordinary launch.
 */
export const resolveSeparateProjectProvider = Effect.fn("ProjectExecution.resolveProvider")(
  function* (cwd: string | null, environment: NodeJS.ProcessEnv) {
    if (cwd === null) return undefined;
    const view = yield* inspectRegistry(() =>
      projectProviderView(cwd, environment.AGENT_EXEC_STATE),
    );
    if (view === undefined) return undefined;
    return { ...view, hostCwd: cwd, launcher: yield* requireLauncher(environment) };
  },
);

/**
 * A disposable working directory for a helper run of `project`'s agent. For a separate project it
 * is in the environment's /tmp, which the environment also shows at this host path.
 */
export const projectScratchDirectory = Effect.fn("ProjectExecution.scratchDirectory")(function* (
  project: string,
  environment: NodeJS.ProcessEnv,
  prefix: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const separate = yield* resolveSeparateProjectProvider(project, environment);
  if (separate) yield* fs.makeDirectory(separate.scratch, { recursive: true });
  const cwd = yield* fs.makeTempDirectoryScoped({
    prefix,
    ...(separate ? { directory: separate.scratch } : {}),
  });
  return { cwd, project: separate ?? null };
});

export type SeparateProjectProvider = NonNullable<
  Effect.Success<ReturnType<typeof resolveSeparateProjectProvider>>
>;

/**
 * A provider process runs either on the host or inside one project environment, and the
 * launcher decides that when the process starts. On a launcher host, a provider that shares
 * one process across threads would run every thread wherever the first one opened it, so each
 * thread gets its own process there.
 */
export function separateProjectSessionCapabilities<
  Capabilities extends {
    readonly sessions: { readonly supportsMultipleProviderThreadsPerSession: boolean };
  },
>(capabilities: Capabilities, environment: NodeJS.ProcessEnv): Capabilities {
  return environment.T3CODE_EXECUTION_LAUNCHER &&
    capabilities.sessions.supportsMultipleProviderThreadsPerSession
    ? {
        ...capabilities,
        sessions: { ...capabilities.sessions, supportsMultipleProviderThreadsPerSession: false },
      }
    : capabilities;
}

/** Only the session's own directory is mapped; its process cannot see other host paths. */
export function separateProjectPolicy<Policy extends { readonly cwd: string | null }>(
  project: SeparateProjectProvider | undefined,
  policy: Policy,
): Policy {
  return project !== undefined && policy.cwd === project.hostCwd
    ? { ...policy, cwd: project.cwd }
    : policy;
}

/**
 * An ACP agent's launch for a registered project. The launcher starts from the host cwd inside
 * the agent scope; the spawn keeps no cwd, so ProviderProcessSpawner does not route it again.
 */
export function separateProjectAcpSpawn(
  spawn: AcpSpawnInput,
  project: SeparateProjectProvider | undefined,
  launcherOptions: readonly string[] = [],
): AcpSpawnInput {
  if (project === undefined) return spawn;
  const { cwd: _hostCwd, ...launch } = spawn;
  const mcpEndpoint = spawn.env?.T3_ACP_MCP_ENDPOINT;
  return {
    ...launch,
    command: project.launcher,
    args: projectExecutionArguments(project.hostCwd, spawn.command, spawn.args, launcherOptions),
    ...(mcpEndpoint
      ? { env: { ...spawn.env, T3_ACP_MCP_ENDPOINT: project.endpoint(mcpEndpoint) } }
      : {}),
    ...(project.slice === undefined ? {} : { slice: project.slice }),
  };
}

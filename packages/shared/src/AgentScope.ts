import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";

export interface AgentProcess {
  readonly agent: string;
  readonly threadId?: string | undefined;
  readonly registeredAt: number;
}

export interface AgentScopeShape {
  /** On macOS the native monitor can only identify an agent tree by its live root PID. */
  readonly processes?: {
    readonly roots: ReadonlyMap<number, AgentProcess>;
    readonly register: (pid: number, agent: string, threadId?: string) => () => void;
  };
  readonly wrap: (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly name: string;
    readonly threadId?: string | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
    /** Terminals may survive restarts; agents must remain eligible for orphan cleanup. */
    readonly survivesRestart?: boolean | undefined;
    /** Serves several threads, so none of them can force-stop it or be charged its memory. */
    readonly shared?: boolean | undefined;
    /**
     * The thread's own slice under the agents slice, which also holds its commands and dev
     * servers, as a thread world's does. Without it, the scope goes to the server's slice.
     */
    readonly slice?: string | undefined;
  }) => Effect.Effect<AgentScopeCommand>;
  readonly oomKilled: (threadId: string) => Effect.Effect<boolean>;
  /**
   * Reaps processes left after the owning agent exits, including setsid
   * descendants outside its process group. `sigkill` says the agent died of a SIGKILL
   * T3 did not send, which `oomKilled` reports if the kernel counted an OOM kill.
   */
  readonly stop: (
    unit: string,
    options?: {
      readonly sigkill?: boolean | undefined;
      /** Grace for descendants to exit by themselves; the OOM check does not wait for it. */
      readonly stopDelay?: Duration.Input | undefined;
    },
  ) => Effect.Effect<void>;
  /**
   * Windows has no scope to launch into: once the agent is running, this puts it in a job
   * object that `stop` ends, so background work whose shell has exited ends with it.
   * On Linux the scope already holds the agent, and its PID tells its own OOM kill from a tool's.
   */
  readonly hold: (unit: string, pid: number) => Effect.Effect<void>;
  /** Windows only: the processes in the unit's job, including workers whose shell has exited. */
  readonly windowsJobPids?: (unit: string) => ReadonlyArray<number>;
  /**
   * SIGKILLs every process in the thread's own scope, which works even while
   * the kernel throttles them. Shared scopes serve other threads and are never
   * killed here. Succeeds with whether a scope was killed.
   */
  readonly kill: (threadId: string) => Effect.Effect<boolean>;
  /**
   * Where agents' memory can be read: the cgroup of the agents slice and of each
   * live agent scope, with the thread that owns it. Undefined without scopes.
   */
  readonly controlGroups: Effect.Effect<AgentControlGroups | undefined>;
  /**
   * Forgets the thread's scope. The session manager calls it before it opens
   * a provider session, so a scope only answers for the session that launched
   * it, even when the next session runs without one (Cursor, OpenCode).
   */
  readonly clear: (threadId: string) => Effect.Effect<void>;
  /**
   * What the scope of the thread's own provider process holds. Undefined where scopes are off,
   * the thread has no scope of its own, or neither a cap nor the host's recycle size applies.
   */
  readonly memory: (threadId: string) => Effect.Effect<AgentMemory | undefined>;
}

export interface AgentMemory {
  /** Anonymous memory in RAM and swap; page cache is left out, since the kernel reclaims it. */
  readonly held: number;
  /**
   * Past it, a session starts over in a fresh process: half the scope's memory cap, or the
   * host's recycle size when that is lower.
   */
  readonly recycleAt: number;
}

export function trackAgentProcess(
  { processes }: AgentScopeShape,
  scope: Scope.Scope,
  pid: number,
  agent: string,
  threadId?: string,
) {
  if (!processes) return Effect.void;
  return Effect.uninterruptible(
    Effect.sync(() => processes.register(pid, agent, threadId)).pipe(
      Effect.flatMap((unregister) => Scope.addFinalizer(scope, Effect.sync(unregister))),
    ),
  );
}

// Effect reports a signal exit only as this message.
const SIGNAL_EXIT = /receipt of signal: '(SIG[A-Z0-9]+)'/;

/** Signal name from an Effect ChildProcess `exitCode` failure, if reported. */
export function exitSignalFromCause(error: unknown): NodeJS.Signals | undefined {
  const inner =
    typeof error === "object" && error !== null && "cause" in error ? error.cause : error;
  if (!(inner instanceof Error)) return undefined;
  return SIGNAL_EXIT.exec(inner.message)?.[1] as NodeJS.Signals | undefined;
}

/**
 * Stops an agent's scope once, whether its exit or its session's close comes first.
 * Call `beginTeardown` before T3 kills the agent, so that SIGKILL is not taken for an OOM kill.
 */
export function createScopeStopper(agentScope: AgentScopeShape, unit: string | undefined) {
  let stopped: Deferred.Deferred<void> | undefined;
  let tearingDown = false;
  return {
    beginTeardown: () => {
      tearingDown = true;
    },
    stop: (sigkill = false, stopDelay?: Duration.Input) => {
      if (unit === undefined) return Effect.void;
      // Read now: a teardown that begins after the exit did not cause it.
      const unexpectedSigkill = sigkill && !tearingDown;
      return Effect.suspend(() => {
        if (stopped !== undefined) return Deferred.await(stopped);
        const done = Deferred.makeUnsafe<void>();
        stopped = done;
        return agentScope
          .stop(unit, { sigkill: unexpectedSigkill, stopDelay })
          .pipe(Effect.onExit((exit) => Deferred.done(done, exit)));
      }).pipe(Effect.uninterruptible);
    },
  };
}

export interface AgentControlGroups {
  /** Relative to the cgroup root, such as `/user.slice/.../app-t3code-agents.slice`. */
  readonly slice: string;
  readonly scopes: ReadonlyArray<{
    readonly path: string;
    /** Undefined for a process several threads share. */
    readonly threadId: string | undefined;
    /** What launched it, such as `claude` or `codex`. */
    readonly agent: string;
  }>;
}

export interface AgentScopeCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** The systemd scope the command runs in, or the Windows job it is held in, for `stop`. */
  readonly unit?: string | undefined;
  /**
   * For an agent that runs commands through a launcher (Claude Code's
   * `CLAUDE_CODE_SHELL_PREFIX`): `launcher` with the command line as its one argument starts
   * the command in a capped scope of its own, given `env` in the agent's environment.
   */
  readonly tools?: { readonly launcher: string; readonly env: Readonly<Record<string, string>> };
  /** The POSIX shell that runs the launch script; hosts without /bin/sh resolve another. */
  readonly shell?: string | undefined;
  /** macOS: variables to launch with, by which `stop` finds what the agent left running. */
  readonly env?: Readonly<Record<string, string>> | undefined;
}

export const AgentScope = Context.Reference<AgentScopeShape>("@t3tools/shared/AgentScope", {
  defaultValue: () => ({
    wrap: ({ command, args }) => Effect.succeed({ command, args }),
    oomKilled: () => Effect.succeed(false),
    stop: () => Effect.void,
    hold: () => Effect.void,
    kill: () => Effect.succeed(false),
    controlGroups: Effect.undefined,
    clear: () => Effect.void,
    memory: () => Effect.undefined,
  }),
});

export const AgentScopeThreadId = Context.Reference<string | undefined>(
  "@t3tools/shared/AgentScope/ThreadId",
  { defaultValue: () => undefined },
);

// Above the user manager's default (200) so agents die before the session, but close
// to it: jobs agents detach with `systemd-run --user` get that default, so a detached
// job using most of memory dies before an agent does.
export const AGENT_OOM_SCORE_ADJ = 300;

const raiseOomScoreLine = (score: number) =>
  `{ echo ${score} >/proc/self/oom_score_adj; } 2>/dev/null`;

export const RAISE_OOM_SCORE_LINE = raiseOomScoreLine(AGENT_OOM_SCORE_ADJ);

const LAUNCH_SCRIPT = [RAISE_OOM_SCORE_LINE, 'exec "$@"'].join("\n");

// systemd-run needs XDG_RUNTIME_DIR to reach this user's manager.
const scopedLaunchScript = (score: number) =>
  [
    raiseOomScoreLine(score),
    ': "${XDG_RUNTIME_DIR:=$1}"',
    "export XDG_RUNTIME_DIR",
    "shift",
    'exec "$@"',
  ].join("\n");

export interface AgentSystemdScope {
  readonly systemdRun: string;
  readonly slice: string;
  readonly unit: string;
  readonly runtimeDir: string;
  readonly options: ReadonlyArray<string>;
  /**
   * The score the user manager gives its own units, so that size alone decides which process
   * the kernel kills when the agents' slice runs out. Without it, `AGENT_OOM_SCORE_ADJ`.
   */
  readonly oomScoreAdjust?: number | undefined;
}

const DEFAULT_SHELL = "/bin/sh";

const quoteShell = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** An executable file for launchers that take a path, not a command line, such as Playwright. */
export function agentScopeLauncherScript(launch: AgentScopeCommand): string {
  const command = [launch.command, ...launch.args].map(quoteShell).join(" ");
  const shell = launch.shell ?? DEFAULT_SHELL;
  const interpreter = shell.startsWith("/") && !/[\s\0]/.test(shell) ? shell : DEFAULT_SHELL;
  return `#!${interpreter}\nexec ${command} "$@"\n`;
}

/**
 * Starts `$1` in a scope beside the agent's, so a runaway dev server, typecheck or test run dies
 * at its own cap instead of filling the session's scope or the slice. The scope is bound to the
 * session's, which stops it with the session, and is named after it for a forced kill. Where the
 * host leaves sessions uncapped (`infinity`), the tool's scope has no cap either.
 */
export function agentToolScopeScript(input: {
  readonly systemdRun: string;
  readonly options: ReadonlyArray<string>;
}): string {
  const options = input.options.map(quoteShell).join(" ");
  return [
    "#!/bin/sh",
    // Claude Code runs Bash commands with Bash or Zsh only, whatever $SHELL says.
    "shell=",
    'for candidate in "${CLAUDE_CODE_SHELL-}" "${SHELL-}"; do',
    '  case $candidate in */bash | */zsh) [ -f "$candidate" ] && [ -x "$candidate" ] && shell=$candidate && break ;; esac',
    "done",
    '[ -n "$shell" ] || shell=$(command -v bash) || shell=/bin/sh',
    "scope=${T3CODE_AGENT_SCOPE-} slice=${T3CODE_AGENT_SLICE-} max=${T3CODE_AGENT_TOOL_MEMORY_MAX-}",
    // An agent the command starts gets its own session from T3, or none: not this one's.
    "unset T3CODE_AGENT_SCOPE T3CODE_AGENT_SLICE T3CODE_AGENT_TOOL_MEMORY_MAX",
    '[ "${CLAUDE_CODE_SHELL_PREFIX-}" != "$0" ] || unset CLAUDE_CODE_SHELL_PREFIX',
    '[ -n "$scope" ] || exec "$shell" -c "$1"',
    'cap=; [ "$max" = infinity ] || cap=1',
    // A background job can outlive this PID, so the name takes a random part too, never 8 hex
    // digits at the end, which HostPressure counts as an agent.
    'id=$(od -An -N4 -tu4 /dev/urandom 2>/dev/null | tr -d " ")',
    // The description lands in the journal; the command could hold a secret.
    `exec ${quoteShell(input.systemdRun)} --user --scope --quiet --collect ${options} \\`,
    '  --description="T3 Code agent tool" --slice="$slice" --unit="${scope%.scope}-tool-$$-r$id.scope" \\',
    '  --property=BindsTo="$scope" --property=After="$scope" \\',
    '  ${cap:+--property=MemoryMax="$max" --property=MemorySwapMax=0} \\',
    '  -- "$shell" -c "$1"',
    "",
  ].join("\n");
}

/** The scopes `agentToolScopeScript` starts for a session's scope. */
export const agentToolScopes = (unit: string) => `${unit.replace(/\.scope$/, "")}-tool-*.scope`;

/** Exec at every step preserves the agent PID, stdio, and signals; systemd-run places it and descendants in the scope. */
export function agentScopeCommand(input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly scope?: AgentSystemdScope | undefined;
  readonly shell?: string | undefined;
}): AgentScopeCommand {
  const { command, args, scope, shell = DEFAULT_SHELL } = input;
  if (scope === undefined) {
    return { command: shell, args: ["-c", LAUNCH_SCRIPT, "t3-agent", command, ...args], shell };
  }
  return {
    command: shell,
    args: [
      "-c",
      scopedLaunchScript(scope.oomScoreAdjust ?? AGENT_OOM_SCORE_ADJ),
      "t3-agent",
      scope.runtimeDir,
      scope.systemdRun,
      "--user",
      "--scope",
      "--quiet",
      // systemd < 250 forks pkttyagent when stdin is a tty, and it stays as the command's child.
      "--no-ask-password",
      `--slice=${scope.slice}`,
      `--unit=${scope.unit}`,
      ...scope.options,
      "--",
      command,
      ...args,
    ],
    shell,
  };
}

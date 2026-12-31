# Agents signal only their own processes

## Requirement

All agents of a host run as one user, so any of them could signal every other session's processes.
On 26 Dec a `pgrep` pattern that matched everything, followed by `kill`, stopped 124 shells of about
20 threads on one host. The written rule never to kill by pattern had failed before. A session must
be able to stop only what it started itself.

## Behavior

`T3CODE_OWN_PROCESSES` names a launcher the host provides: `LAUNCHER COMMAND [ARG]...` runs the
command so that the kernel refuses its signals to processes outside. It must exec the command with
its environment unchanged, and also when it can't confine it, since T3 only checks that the launcher
exists. Fleet's uses Landlock's signal scope (schnau/fleet, `services/t3/own-processes`). Without
the variable nothing changes.

- `AgentScope.wrap` starts every agent, app-server, stdio MCP server and `t3_watch` command through it. Terminals are
  the user's, so they stay as they were. The launcher runs inside the scope and execs the agent, so
  the agent keeps its PID, and T3, which is outside, can still signal and stop it.
- Each launch looks the launcher up. A host that goes back to an older system loses it while this
  server still runs, and an agent then starts without it, with a warning in the log.
- A project's environment hides the host's launcher. There T3 passes `--own-processes` to
  agent-exec, which puts the launcher from the system's profile in front of the command inside
  Bubblewrap, unless `/run/own-processes.off` turns it off. An environment without a workspace has a
  PID namespace of its own and needs neither.

A PID namespace per session was the other candidate. In one, `systemd-run --user` fails, which
starts each of Claude's commands (patches/runtime-performance-observability.md), and PIDs that
start at 1 in every session collide in files named by PID.

## Limits

- Threads that share one Codex app-server share its limits, and so do a session and its native
  subagents: they can stop each other's processes.
- A watch is a session of its own. `kill -0` in one fails for its thread's processes although they
  run; `tail --pid` and `/proc/<pid>` work.
- Some launches don't go through `AgentScope.wrap` and aren't confined: title generation and other
  helper runs, and a Claude Code installed as a script.
- `/proc/<pid>/{cwd,exe,fd,ns}` of other sessions' processes can't be read from inside. So `ss -p`
  names only the session's own, and an agent on the host can't enter a project's environment with
  agent-exec.

Drop this once upstream keeps agents from signaling each other's processes.

## Upstream touch points

- `apps/server/src/process/agentScope.ts`: `confine` and its call in `wrap`.

# Agent environment

## Fork requirement

An agent, a terminal and a watch command start with the user's environment, not with the
configuration of the T3 server that starts them. The fork's Nix wrapper runs the server with
`NODE_ENV=production`, and the hosts configure it through `T3CODE_*`. Agents inherited both:

- React loaded its production build in an agent's shell, so browser tests failed with "reactAct is
  not a function".
- `T3CODE_HOME` pointed development tools at the live T3.
- A development server read the live server's `T3CODE_*_FILE` paths and stopped at startup.

Upstream drops `T3CODE_*` from terminals only, and gives providers the server's whole environment.

## Behavior

`serverChildEnvironment` in `packages/provider-core/src/server/instanceEnvironment.ts` decides what a
child inherits. It drops `NODE_ENV` and every `T3CODE_*` name except these:

| Kept                        | Read by                                                                                                                                              |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `T3CODE_EXECUTION_LAUNCHER` | `project/ProjectExecution.ts`, from the environment built for Codex, Claude and terminals; a development server in an agent's shell, to run Worlds   |
| `T3CODE_CODEX_LAUNCH_ARGS`  | `provider/codexLaunchArgs.ts`, from the environment built for Codex                                                                                  |
| `T3CODE_*_PROBE_TIMEOUT_MS` | `resolveProviderProbeTimeoutMs` in `provider-core/src/server/snapshotProbe.ts`, from the environment built for the provider (`docs/user/install.md`) |
| `T3CODE_WORKFLOWS`          | agents that follow `skills/t3-workflows/SKILL.md`, to find the folder for workflow files                                                             |

- Providers get it through `mergeProviderInstanceEnvironment`, which then sets the instance's own
  variables, so a `NODE_ENV` or `T3CODE_*` configured for a provider still arrives. Cursor is the
  exception, as before: its instances share one worker, which gets no instance variables. That worker
  (`CursorAgentSdkProcessRunner.ts`), terminals (`terminal/Manager.ts`) and watch commands
  (`watches/WatchRuntime.ts`) build their environment themselves and call the function directly.
- `T3CODE_ANTIGRAVITY_SHARED_PROCESS=0` works only in the provider's own variables, as the user docs
  say. Set on the server, it doesn't reach the driver.
- T3 sets `T3CODE_THREAD_ID` and the agent scope's variables per session, after this step.
- Dropped names stay in the result as `undefined`, because a spawn with `extendEnv` copies every
  missing name back from `process.env`.
- A server whose home isn't `~/.t3`, such as a development server, loses two defaults in its agents'
  shells, as terminals already did. `t3` talks to `~/.t3` unless it gets `--base-dir`. `agent-exec`
  looks for the device CLI and a separate project's attachments under `~/.t3`.

This hides no secret: agents run as the server's user and can read the same files.

`ProviderProcessEnvironment.test.ts` starts a stand-in for every driver in `BUILT_IN_DRIVERS`, so a
new provider that passes the server's environment on fails it.

## Removal

Remove this once upstream filters the environment of provider processes and drops `NODE_ENV`.

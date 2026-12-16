# Project execution

The `agent-exec` launcher (`native/agent-exec`) owns project registration, private runtime state,
mounts, and the preview bridge. The Linux Release ships it and points `T3CODE_EXECUTION_LAUNCHER`
at its own copy, so the launcher and its caller always come from the same commit. The host
supplies what a package cannot: FUSE and the `agent-workspace-files@` user unit, which infra
starts through an `agent-exec` command that runs the active Release's copy. T3 Code only reads
registrations (`project/SeparateProjectRegistry.ts`) and routes processes for registered
directories through the launcher (`project/ProjectExecution.ts`).

Registrations are keyed by canonical root, so T3 walks a cwd's ancestors to find one. An
unregistered cwd never touches the launcher. A registered cwd whose launcher is missing fails
instead of falling back to host execution. T3 starts registered commands with `agent-exec exec`,
which fails when the registration has gone since T3 resolved it, where `auto` would run them on
the host.

Every process entry point resolves execution before spawning: `ProviderProcessSpawner` for
provider subprocesses and text generation, `ProcessRunner`, and `TerminalManager`. Codex, Claude
and Antigravity sessions build their launcher command before the agent scope
(`process/agentScope.ts`) wraps it, because `systemd-run` inside the project environment cannot
reach the user manager. The Codex and Antigravity commands then have no cwd, so
`ProviderProcessSpawner` leaves them alone.

The server stays on the host. Provider traffic continues over stdio, so the v2 adapters keep the
host cwd for the subprocess but show the agent its visible cwd (`workspace.visibleRoot`) in thread
and turn parameters. Local MCP URLs are rewritten to the environment's host gateway, because v2
reaches every orchestration and preview tool over the `t3-code` MCP endpoint. Files the agent names
by an environment path resolve through `projectHostPath` in `WorkspaceFileSystem` and
`AssetAccess` before T3 reads them, and Antigravity's `fs/read_text_file` requests through the same
function.

T3 reads Antigravity's sessions and the logs it names from its profile directory on the host, and
runs agy there itself, for sign-in and model lists, with the profile's configuration. So the
environment must not change anything else in the profile. T3 asks for the profile with
`--antigravity-profile` only when it launches agy, and agent-exec refuses a path outside T3's
profile layout. Inside, the profile is a tmpfs for that launch: the host's entries are read-only,
the sign-in is a copy, and only the session folders and `log/t3` are the host's, writable.

Isolated workspaces that earlier versions created are registrations too. Deleting one runs
`agent-exec retire --remove-checkout` from `/` (`workspace/IsolatedWorkspaces.ts`), because
removal is a host operation even when the workspace's source project is itself registered; see
[workspaces](../../patches/workspaces.md).

`ProviderSessionManager` admits only the Codex, Claude and Antigravity drivers in registered
directories, since their execution paths are the only verified ones. `ProjectService.update` refuses to move a
registered project's root, because the registration is keyed by that root.

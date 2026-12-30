# Separate project environments

Directories with an agent-exec registration (`native/agent-exec`, shipped in the Linux Release)
run their agents inside a separate filesystem environment, while T3 Code itself stays on the host.
T3 no longer creates these registrations for projects or workspaces. Earlier versions did: the
fork's separate projects and the isolated workspaces they forked, on srv-1, srv-2 and dev-hauke.
Their threads must keep resuming, and deleting a workspace must still retire it. Thread worlds
([Worlds](worlds.md)) are registrations too and are still created. Upstream has no project
execution backend.

## Requirements

- Read registrations at `$AGENT_EXEC_STATE/projects/<sha256(canonical-root)[:20]>.json`, defaulting
  to `~/.local/state/agent-exec`. Records carry `version: 1`, `root`, `projectId`, and optionally
  `home` and `workspace.visibleRoot`. A cwd is registered when one of its canonical ancestors is.
- Run registered commands as `<launcher> exec --cwd <cwd> -- <executable> <args...>`, with
  arguments kept separate. `exec` fails if the registration is gone by then. Unregistered
  commands never touch the launcher. A registered cwd without `T3CODE_EXECUTION_LAUNCHER` fails; it
  never falls back to host execution.
- Route every process entry point: provider subprocesses such as probes and text generation through
  `ProviderProcessSpawner`, `ProcessRunner`, and `TerminalManager`.
- Codex and Claude v2 sessions build the launcher command themselves, before upstream's agent scope
  wraps it, so the launcher runs inside the `systemd-run` scope. Inside the project environment,
  agent-exec replaces `XDG_RUNTIME_DIR` and drops the session bus, so a scope started there could
  not reach the user manager. Codex spawns that command without a cwd, so `ProviderProcessSpawner`
  does not route it again (`CodexAdapter.ts`). Claude points the SDK's executable at the
  launcher and passes the host cwd to upstream's own spawn (`withSeparateProjectLaunch` in
  `ClaudeAdapter.ts`), which holds and stops the agent scope; a spawn of its own would leave each
  scope running. Antigravity does the same for every agy
  runtime, text generation included, through `separateProjectAcpSpawn` in `AntigravityDriver.ts`;
  `AcpSpawnInput.slice` puts a thread world's agy scope in the world's slice.
  Upstream runs the threads of one host in a shared agy process. A thread in a project environment or
  a thread world keeps its own (`shareProcess` in `AntigravityDriver.ts`), because the launcher
  decides where a process runs only when it starts.
- Codex, Claude and Antigravity show the agent its visible cwd in thread, turn and `session/new`
  parameters. Local MCP URLs use the environment's host gateway, because v2 reaches its
  orchestration and preview tools over MCP; for Antigravity that covers HTTP entries and the stdio
  bridge's `T3_ACP_MCP_ENDPOINT`.
  `device_open` binds the same gateway into the thread's agent-device launcher, which moves a
  loopback daemon URL there on every run, since the port T3 forwards to a device host changes on
  reconnect.
- Antigravity's profile holds its sessions, which T3 reads on the host, and the configuration
  agy runs on the host with. T3 launches agy with `--antigravity-profile`, which agent-exec accepts
  only for T3's profile layout. agent-exec mounts a tmpfs at the profile path for that launch: the
  host's entries read-only and the sign-in copied in. The writable `conversations`, `brain`,
  `annotations` and `log/t3` belong to one registration under `antigravity-acp/projects/<id>`.
  The server records each native session's project so transcript and outcome reads use the same
  files after a restart. When a thread leaves its registered project, T3 hands the conversation
  to a fresh session in the destination. The original native files stay with their owner.
  If T3 cannot verify ownership during recovery, it keeps the existing session ID so a retry can resume
  the same conversation after repair.
  A pre-partition resume imports the session, detached children with a
  matching parent record and a launch or later instruction, and transcripts for roster-only swarm
  workers. Stop the original runtime before resuming. The launcher checks for changes during
  staging and installation. Until T3 records ownership, a retry refreshes an outdated copy from
  the original. If both copies changed, the launcher stops and preserves both for reconciliation.
  Older releases cannot read later writes or new project sessions. Preserve both `projects/` and
  `session-projects/` and return to a compatible release to resume current history. A capsule
  cannot transfer that state, so a thread with an Antigravity session can shelve locally but
  cannot move hosts until capsules carry its session. Switching providers keeps the old session
  available for a switch back. In a thread environment only agy gets its variables
  (`GEMINI_*`, `AGY_*`, `SSH_CONNECTION`, `BROWSER`, `GOOGLE_API_KEY`). Text generation starts agy
  in the project's environment from a disposable folder in its /tmp (`projectScratchDirectory`).
  The helper keeps that registration through launch. Its native files go away with its tmpfs.
  T3 reaches the workspace's profile MCP listener through its assigned loopback address.
  The launcher copies only the active sign-in, using the same account selection as the usage probe.
  In a plain project only agy gets the selected executable from the user's home and the
  `~/.gemini` instructions, rules, skills and MCP configuration that T3 links into its profile.
  Those mounts are read-only. Edit checks use the project path agy sees for that session.
  agy's `fs/read_text_file` paths resolve
  through `projectHostPath`, and T3 reads the file it opened only if it is still the one at the
  checked path.
- Codex metadata probes (`withCodexAppServerClient` in `provider/CodexProvider.ts`) set
  `AGENT_EXEC_ENVIRONMENT=baseline`. Listing a project's skills needs its files and the provider
  credentials, not a devenv or flake setup that can take minutes.
- On a launcher host, Codex reports no session sharing (`separateProjectSessionCapabilities`), so
  each thread gets its own app-server. Upstream shares one per provider instance, and the launcher
  decides where a process runs only when it starts, so a shared process would run every thread
  wherever the first one opened it. `CodexDriver.ts` and `CodexManagedProvider.ts` report the same,
  because upstream's lazy adapter answers capabilities itself until the first session loads it.
- Claude resumes a session in a registered directory even when the host has no transcript for it.
  Upstream fails such a resume (#59224), but the environment keeps its transcripts in its own home.
  Its CLI also starts the user's stdio MCP servers itself, because upstream's gateway serves them on
  the host's loopback.
- Codex and Antigravity start the user's stdio MCP servers themselves too. Upstream's command relay
  (`mcp/CommandRelay.ts`) would start them on the host on first use, so `ProviderSessionManager` and
  `CodexAdapter.ts` don't relay a session in a registered directory.
- `ProviderSessionManager` rejects drivers other than Codex, Claude and Antigravity in registered
  directories.
- Agent-reported environment paths resolve through `projectHostPath` in `WorkspaceFileSystem` and
  `AssetAccess`. Identical `/tmp` or project paths in different environments must never fall back to
  an arbitrary host file.
- `ProjectService.update` refuses to move a registered project's root.

This reduces accidental context discovery. It is not a security boundary.

New workspaces stay on the host, also in a project whose root is registered ([Workspaces](workspaces.md)).
A thread that resumes in an existing registration runs inside it through the routing above.
Deleting such a workspace runs `agent-exec retire ROOT --remove-checkout`
(`workspace/IsolatedWorkspaces.ts`). Isolated workspaces of plain directories read their files
through a directory view: the `agent-workspace-files@` user unit that infra declares runs
`agent-exec filesystem`, which mounts a unionfs-fuse overlay of the source directory. Nothing new
uses the view, but those workspaces need it until they are retired; `nix/agent-exec.nix` keeps
unionfs-fuse and its quiet patch.

## Not carried after the v2 merge

Creating a separate project from T3 (`project.create.separateEnvironment`, `t3 project add
--separate`, `separateProjectsSupported`) went away, and later agent-exec's `create`, `fork` and
`collect`. The pre-merge requirements are in
`git show 49e8d42dbde4:patches/separate-project-environments.md`. Claude's native fork and
subagent helpers still pass the host cwd, and native forks with private provider homes remain
unverified.

## Upstream maintenance

Upstream's agent scopes (`apps/server/src/process/agentScope.ts`) replaced the fork's provider
systemd scopes. Agents run in `app-t3code-agents-<hash>.slice` and terminals in
`app-t3code-agents.slice`; infra's limits and observability cgroup paths must follow those names.

Keep the helpers in `project/ProjectExecution.ts` and `project/SeparateProjectRegistry.ts`, and keep
the hooks in upstream-owned files to single calls. If upstream adds a project execution backend,
move these adapters onto it. See [project execution](../docs/internals/project-execution.md).

# Nix flake packaging

## Purpose

This fork ships a root `flake.nix` so the server can be built and deployed with Nix.
The flake exposes:

- `packages.default`: a packaged `t3` server with the bundled web client and production dependencies.
- `apps.t3`: a runnable `t3` app entrypoint. The flake intentionally has no default app.
- `packages.projectRelease`: the immutable server artifact and its idle-gated release actions. On Linux it
  also contains `bin/agent-exec`, and the web action sets `T3CODE_EXECUTION_LAUNCHER` to it.
- `packages.agent-exec` (Linux): the agent-exec launcher from `native/agent-exec`. It pins devenv
  2.3.1 through the `devenv` input, on the same revision as infra's Projects devenv manager.
  devenv builds from `nix/devenv-nixpkgs`, which patches its process manager: it took a manager it may
  not signal for dead and broke the running instance (`patches/own-processes.md`).
- `project.nix`: shared typed requirements, parameters and release policy.
- `devenv.nix`: native dependency setup, web/server development and Metro, using the same pinned toolchain.
  Managed previews supply endpoint and per-instance state bindings. Standalone `devenv up` uses `.devenv`
  state and loopback endpoints. Generated JSON is an artifact, not a source file or manual export step.
  Its shell puts `node_modules/.bin` on PATH, so `vp` and the other workspace CLIs run by name as
  AGENTS.md writes them; upstream expects a globally installed `vp`.
- `devShells.default`: Node 26.12.1, pnpm 12.26, JJ, Git, SSH, and native build tooling.
- `nixosModules.default`: a `services.t3code` systemd service module for NixOS hosts.

Pushes to the fork's `main` branch call the shared Project Release workflow from the pinned public
infrastructure module. The workflow verifies `projectReleaseGate`, publishes the immutable closure to the
configured binary cache, and asks every infrastructure-owned placement to activate that exact revision.
GitHub remains a downstream code mirror and the home of the upstream project.

## Packaging behavior

The package follows the existing server publish flow, but models the web bundle, server bundle, and
production dependencies as independent derivations:

1. Install and build only the `@t3tools/web...` workspace dependency closure.
2. Install and build only the `t3...` workspace dependency closure for `apps/server/dist/bin.mjs`.
3. Use `pnpm deploy --prod --filter t3` to create an isolated production dependency tree.
4. Rebuild only `node-pty` from source, then remove packaged prebuild directories for other platforms.
   Both steps run in the build folder, and the result moves to `$out`: pnpm stages a deploy in a folder beside its
   target, and macOS's build sandbox allows no folder beside `$out`.
5. Assemble the three immutable outputs in a tiny wrapper derivation and add Node plus common runtime tools
   to `PATH`.

The dependency fetches use pnpm's matching workspace filters instead of installing all workspaces. The runtime
fetch takes the whole `t3...` closure too: the deploy injects the server's workspace dependencies, and their
own dependencies must be in the offline store. The runtime
uses pnpm's current injected-workspace deploy algorithm with the dedicated `pnpm-deploy-lock.yaml`; the normal
`pnpm-lock.yaml` and workspace configuration retain linked-workspace semantics for development installs.
One set of fetch hashes serves every system, so the store archive must not depend on the build host: on
macOS pnpm leaves an empty `v11/dir-clone-cache` that Linux never has, and `mkPnpmDeps` removes it before
nixpkgs archives the store (`release-aarch64-darwin` failed on a hash mismatch without it).
pnpm installs only the build platform's optional packages (its default `supportedArchitectures`), preventing foreign
Claude and native prebuilds from entering the result. `node-pty` is rebuilt explicitly because it needs a
platform-specific native module and its generic install script cannot run during the broad script-free
production install.

`pnpm-deploy-lock.yaml` is generated, not hand-edited. After changing a workspace manifest, run
`pnpm run fork:lockfile`; it regenerates and validates the canonical lockfile, derives the deploy lock,
refreshes the three fixed-output Nix hashes, and verifies `projectReleaseGate`. Review and commit the
generated files together. The scripts require the pnpm version the root `packageManager` pins and restore temporary edits even
when pnpm fails.

The web and server bundles contain no native code and no store paths, and every system builds the same
JavaScript, so `packages` and `projectRelease` of all systems share one x86_64-linux build of each. Only the
runtime dependencies and the wrapper are built per system. Building the package of another system therefore
needs an x86_64-linux builder or the binary cache; `lib.mkT3CodePackage` builds everything for the system of
the `pkgs` it gets. The web bundle's `third-party-licenses.json` lists the native packages of the system that
built it, so every release names the x86_64-linux ones. Production web builds skip compressed-size reporting,
which only fills the terminal summary.

The three derivations deliberately have separate source filters. Web-only edits do not invalidate the server
bundle or runtime dependencies; server-only edits do not invalidate the web bundle; documentation changes do
not invalidate dependency fetches. Lockfile and manifest changes remain shared inputs because they can change
any dependency graph. Vendored package tarballs such as `apps/web/deps/*.tgz` count as manifests, since
pnpm installs from them. Both bundles import every `packages/provider-*`, `packages/secret-provider-*`,
`packages/source-control-*` and `packages/issue-tracker-*` package except the test kits, so
`integrationPackages` in `flake.nix` selects those by name and picks up packages upstream adds. A build
config that imports a new `scripts/lib` helper needs that file added to its source set. The server bundle inlines
workspace packages it declares only as dev dependencies, such as `@t3tools/audio-cpp`, so each one needs
its folder in the server's source set too; without it the bundle keeps the import, and the release fails
to start with `ERR_MODULE_NOT_FOUND`.

Production Nix builds disable web and server source maps. Local and development builds retain source maps by
default; set `T3CODE_WEB_SOURCEMAP=false` or `T3CODE_SERVER_SOURCEMAP=false` to reproduce the production mode.
Production configs use Vite without importing the test configuration. Vitest has dedicated config files, so
the test resolver plugin is not loaded during production bundling. `apps/server/vite.config.ts` is therefore a
plain object, where upstream merges the root config into it; Vite+ reads lint and fmt settings from the
workspace root, and server sources use no `~` alias.
Upstream test setup belongs in these dedicated Vitest configs, including the shared temporary-directory
setup and the server Git configuration fixture.

The flake's pnpm is the exact release the root `packageManager` pins, and it uses fetcher version 4 with `trustLockfile`. This avoids re-resolving and
re-verifying an already frozen lockfile while retaining Nix's fixed-output dependency hash as the integrity
boundary.

Node, pnpm, `fetchPnpmDeps` and `pnpmConfigHook` come from the `nixpkgs-node` input (flake and devenv),
because the root `package.json` pins Node 26.12.1 exactly and pnpm 12, which the main nixpkgs pin predates.
pnpm 12 is a Rust program whose newer releases nixpkgs cannot build from source, so `nix/pnpm.nix` installs
the published `@pnpm/exe.<platform>` binary; bumping `packageManager` means updating its version and the
four per-platform hashes. A pnpm that differs from `packageManager` tries to download the pinned release,
which fails in the sandbox. Drop `nixpkgs-node` once the main pin ships Node 26.12.1 and nixpkgs' `pnpm_12`
reaches the pinned release.

`fetchPnpmDeps` runs a helper whose npm hook holds a copy of Node's source (`srcOnly`), which the public cache
lacks for this Node. On macOS the copy inherits Node's `sandboxProfile`, and Nix refuses a build with a profile
where `sandbox = true`, so `flake.nix` clears it. Drop the override once nixpkgs' `srcOnly` clears it itself.

The build environment sets `SSL_CERT_FILE` and `NODE_EXTRA_CA_CERTS` to nixpkgs' `cacert` bundle. Vite+'s
Rust-side build tooling initializes an HTTP client during `vp build`; without an explicit CA bundle, sandboxed
Nix builds can inherit `/no-cert-file.crt` and abort before the web bundle is produced.

## Hash refresh workflow

When either lockfile changes, the fixed-output `pnpmDeps` hashes in `flake.nix` can drift. The lockfile
workflow above refreshes them automatically. To refresh them directly, use:

- `vp run --workspace-root deps:nix-refresh`

The command builds the web, server, and runtime dependency stores concurrently with `lib.fakeHash`, rewrites
their defaults in `flake.nix`, and verifies `projectReleaseGate`. `just qa-nix-deps` is its non-mutating check.

## Development state

The web process always passes an explicit private `--home-dir`, preserving the existing managed
`<state>/t3-home` path. It must never inherit the production `T3CODE_HOME`. Web and Metro keep separate
cache directories and share native dependency preparation. Setup uses `CI=true` so pnpm can repair stale
node_modules without an interactive prompt. Production keeps its independent flake build and
`wait-for-idle` pre-deploy action; migrating development must not force restart an active T3 server.

Native setup owns dependency installation. `scripts/setup-worktree.ts` runs the devenv
`t3:dependencies` task when started inside the devenv root, and `pnpm install --frozen-lockfile --yes`
elsewhere, instead of upstream's `vp i`. The task runs one install at a time and starts from an empty
node_modules after an install that didn't finish, because a killed install once left a package with
part of its files that the next install kept. It records the inputs it installed under its lock and
skips through `status`, not `execIfModified`, which devenv records after the task, outside that lock. Like upstream, it closes stdin so a prompt fails instead of
hanging. It does not warm the Vite dependency cache; the dev server
does that on start. Metro starts the installed Expo binary
directly so pnpm does not attempt a second install when entering a managed
workspace. The local `.pnpm-store` cache is ignored and excluded from source
snapshots.
Metro listens on the private workspace network so the preview proxy can reach it.
Its cold-start readiness allowance is 300 seconds.

## Release idle gate

Release promotion depends on the candidate release's `t3 status idle --drain`. `project.nix` runs
it as the `wait-for-idle` pre-deploy task (`idleAction` in `flake.nix`). A failed task leaves the
running release untouched. With `failureMode = "defer"`, exit 75 keeps the new release queued so
the updater retries later; any other failure, such as a release that crashes on start, rejects it.
`--drain` takes the release lease (patches/release-lease.md): the running server starts nothing new
until the restart, and for up to an hour it takes no placed threads and can go idle
(patches/fleet-placement.md). A running server that predates the lease route gets the drain
route and the idle check instead, and one that predates both answers 404 and gets only the check.
The task prints each blocking thread's title and what it waits for, the user's questions and
approvals first, and the deploy keeps that output as the reason the release waits (`deferred` in
projects-sdk's `GET /status/<name>`). For the lease, a turn that waits only on its user's answer
does not block: the restart keeps the question answerable by message. A release that waited past the host's
`T3CODE_RELEASE_RESTART_AFTER_HOURS` (6 by default) restarts T3 once no tool call runs, after at
most 10 minutes; projects-sdk passes the time the host first put it off as
`PROJECT_RELEASE_DEFERRED_SINCE`, and the task's 15-minute timeout leaves room for the wait. The
task's `deferDeadlineSec` stays as the last resort, for a server that can't answer: once a release
has waited a day, the deploy activates it although T3 is busy, and the restart cuts off whatever
is running. Upstream has no idle check. `t3 status idle` (`cli/status.ts`),
`GET /api/server/idle` (`status/http.ts`) and the `ServerIdleStatus` contract are fork additions.
`idle` is a subcommand of upstream's own `t3 status`, so the command line stays the same.
`apps/server/src/feedback/FeedbackReport.ts` lists it among the `t3` commands a feedback report may name.

The command asks the running server first and falls back to reading the database. It exits 0 when
idle and 75 (EX_TEMPFAIL) when busy or when neither the server nor the database answers, so the
release waits; a crash exits with another code and fails the release. `status/IdleStatus.ts` reads
the orchestration v2 tables. Startup recovery would end the following work, so each item blocks a restart:

- runs that are preparing, starting, running or waiting, except a placed thread's run that waits
  for room, which waits again after the restart
- provider sessions that are starting, running or waiting
- pending runtime requests that need the live provider process. The lease's check passes over a
  question restart recovery keeps answerable by message, and its thread's turn and session; plain
  `t3 status idle` keeps them busy, because tower's sleep check reads it
- pending or running process-bound outbox effects

Queued runs and requests that a later message answers survive a restart. The check counts them
without blocking. A thread launched without an initial message has no run row yet, so its startup
does not block.

Keep the `ServerIdleStatus` shape stable. During the v2 cutover the new release's CLI must decode
the answer of the still-running v1 server. An offline check against a database that is still v1
finds no v2 tables and reports unknown.

## Database attach and the v2 copy

On its first start an orchestration v2 server copies `state.sqlite` to `statev2.sqlite` and
migrates only the copy (`persistence/initializeV2Database.ts`). Upstream's CLI commands open the
database through the same migrating layer. Here the candidate release's idle check would then
create the v2 copy or rewrite the schema under the older running server, holding the write lock
until the task timed out.

CLI commands therefore attach without migrating (`layerConfigAttached` in
`persistence/Sqlite.ts`). The auth CLI and `t3 status idle` use it. Offline `t3 project` keeps
upstream's migrating layer, because it first takes the server ownership lock
(`serverOwnership.ts`), so no server can be running underneath. Attached commands open
`statev2.sqlite` when it exists and `state.sqlite` otherwise. They never create `statev2.sqlite`
or call `initializeV2Database`, because the next v2 server start would then skip importing the v1
state. They run migrations only on a database without a migrations table. Like upstream's CLI layer,
they use no SQLite workers and leave WAL checkpoints to the server. Only the server migrates
a database in use. Remove this once upstream stops migrating from CLI
processes or the idle check no longer opens the database.

## Service behavior

The NixOS module runs `t3 serve` as a dedicated system user. By default it binds to `127.0.0.1:3773`, stores
state under `/var/lib/t3code`, and uses `/var/lib/t3code/projects/default` as the default provider working
directory. Deployments that should be reachable beyond localhost must set `services.t3code.host`, and usually
`services.t3code.openFirewall`.

Some deployments already have a user, home directory, and agent credentials managed by their host
configuration. Those hosts can set `services.t3code.createUser = false`, `createBaseDir = false`, or
`createCwd = false` and provide their own user, tmpfiles, and environment values such as `HOME` or
`CODEX_HOME`. The default remains self-contained so new installs do not need host-specific user management.

Provider CLIs such as Codex, Claude, Cursor, or OpenCode are intentionally not bundled into the package. Add
them through `services.t3code.providerPackages` or configure absolute binary paths in T3 Code settings.

## Offline license notices

The Nix web build runs upstream's third-party license generation. It reads the SPDX templates
upstream commits under `third-party-licenses/spdx/`, so `webSource` must include that directory;
sandboxed builds cannot fetch a missing template. Package overrides supply verified MIT notices that the fastdom, strictdom and khroma npm packages
omit. Remove those overrides when the published packages contain usable notices.

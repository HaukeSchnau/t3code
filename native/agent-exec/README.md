# agent-exec

Linux filesystem environments for T3 workspaces. T3's Linux Release ships it (`nix/agent-exec.nix`) and sets `T3CODE_EXECUTION_LAUNCHER` to it, so T3 always calls the agent-exec it was released with. Its mounts, file publishing and account adapters are policy for Hauke's NixOS hosts. Those hosts provide FUSE, the `agent-workspace-files@` user unit and an `agent-exec` command that runs the active Release's copy.

T3 no longer creates isolated workspaces or separate projects. It runs the agent-exec registrations earlier versions created, and new thread worlds, with `auto --cwd CWD -- COMMAND...`, and deletes a workspace with `retire ROOT --remove-checkout`. A workspace owns files and runtime state; several threads can use it. `exec` requires a registration; `inspect ROOT` reports it.

State lives below `~/.local/state/agent-exec`: `projects` contains version-1 registry records, and `environments` contains each environment's home layer (`home`), provider state, and bridge sockets. Registration is outside the agent-visible filesystem and survives T3 restarts. T3 reads the records in `apps/server/src/project/SeparateProjectRegistry.ts`.

A thread environment sees the host as it is: the Nix store and the host's `/etc` (with its own `resolv.conf`, and a `hosts` that maps `localhost` to IPv4 only so forwarded ports reach dev servers), the home, `/srv/agent-share`, the Nix daemon, host processes and the user's service manager. Only what collides is the thread's own: its checkouts, `/tmp`, its network namespace, and writes to the home, which land in the thread's home layer (`home_layer.py`): a unionfs union over the live home, mounted once per thread on the host. Other threads and the host don't see the layer; T3 lists its files and copies one to the host on request (`home-changes`, `home-keep`). Separate projects keep a private home. This is not a security boundary.

The launcher hands every `--setenv` to Bubblewrap through `--args` on a memfd, never on the command line. Command lines are readable in `/proc` and `systemctl --user status`, and the inherited environment includes provider tokens such as `ANTHROPIC_AUTH_TOKEN`.

With `--own-processes` before `exec` or `auto`, a workspace's command can signal only what it starts, where the host has the `own-processes` program and `/run/own-processes.off` doesn't exist. T3 passes it for agents and watches, not for terminals ([why](../../patches/own-processes.md)).

Codex keeps its sessions in the thread's home layer, with its native auth file bind-mounted writable. Verified against `rust-v0.153.4`'s `FileAuthStorage::save`, which updates the file in place. Login/logout or storage-format changes need outside help and a runtime review. Claude's configuration directory supports native atomic credential replacement; existing non-configuration entries and known runtime directories are masked with project-private storage. `--antigravity-profile` sets up T3's Antigravity profile for a launch of agy: a tmpfs at its path with the host's entries read-only and a copy of the sign-in, so agy's own state stays in the launch, and only that registration's session folders and `log/t3` persist on the host. A helper keeps none. The launcher checks the registration ID T3 chose before launch and imports the requested legacy session and its verified detached child inboxes and transcripts. In a thread environment only that launch also gets agy's variables. Account tools keep their configuration, secrets, refresh tokens, and keyrings on the host. There is no separate list of mail/vault/forge secret mounts to maintain. Git and Jujutsu stay local to the project, with normal Git/SSH configuration and GitHub credential helpers routed through `gh`. An available SSH agent socket is forwarded. Connection multiplexing sockets configured under `~/.ssh` are disabled inside the environment, because that directory is read-only there.

Native account commands include `gog`, `himalaya`, `personal-email-health`, `bw-personal`, `bw-work`, `bitwarden-agent-health`, `slackcli`, `gh`, `gt`, `tea`, and the store CLIs `asc` and `gplay`. They keep their CLI arguments, stdin/stdout/stderr, exit status, cancellation, and interactive terminal behavior. A Unix socket passes the standard file descriptors to the host worker. Interactive calls with all three descriptors attached to a terminal get a controlling PTY with window-size forwarding. Mixed terminal/redirection calls retain their separate descriptors but do not get a new controlling terminal.

`agent-device` uses the launching T3 environment's generated launcher under `userdata/device/bin`. Call `device_open` first and retain its `--config` and `--session` arguments. The host executes the command with access to T3's SSH forwards; project paths, `/tmp`, and published artifacts use the same file exchange mounts as account commands. `agent-exec` writes the capability wrapper to that path in the home layer on every launch. Unlike mounts, this reaches provider processes started before a runtime update. `help`, `--help` and `-h` calls need no device flags; the host still validates `--config` for everything else. The bridge does not fall back to a global device CLI. It runs in the host network namespace, so `agent-device cdp` without `--url` probes host loopback. Device reservations and human takeover remain responsibilities of T3 and the device host.

File exchange uses canonical project paths, shared `/tmp`, the host's `/srv/agent-share`, and project-scoped Bitwarden attachment staging. Put uploads and downloaded files there. Files in the home layer are not automatically translated into the account tool's host home. Host account tools deliberately retain normal host access; this is not a security boundary. Native secret refresh remains the tool's responsibility.

A transient user-systemd bridge starts on demand, uses readiness notification, and is replaced when the launcher version changes. Every command it runs on the host starts at the OOM score `AGENT_EXEC_COMMAND_OOM_SCORE_ADJ` names, which the host gives the bridge's unit, or else at T3's agents' 300, while the bridge itself, which every command of the thread needs, keeps the unit's lower score. It provides:

- `agent-service`: project-scoped names, finite logs/status, list, publication, and service processes that re-enter the project environment. `--help` describes the supported project commands.
- `chat-export`: the host share-link exporter, with output files exchanged through the project and scratch mounts.
- Account CLIs: native host execution with project file-exchange mounts. A fresh `/dev` is necessary for native CLI startup in Bubblewrap. Its user namespace shows root-owned Nix store files as `nobody`'s, and OpenSSH refuses such configs, so SSH from an account CLI reads the environment's owned config copies, without multiplexing. Host values such as `HOME`, `PATH` and `SHELL` override the caller's; ssh runs `Match exec` through `$SHELL`, and the environment's `/bin/bash` does not exist on the host.
- `agent-browser`: a persistent browser profile and socket directory scoped to the project; `--session NAME` creates another context within that project. Screenshots and default downloads go into shared project scratch storage. Chromium's internal sockets use the shorter host `/tmp` path.
- `agent-browser-personal` and `agent-browser-buildlinx`: explicit access to the existing host account browsers, using their native managed profiles. These contexts are shared with outside work. Coordinate their use as usual; there is no cross-agent transaction lock covering a sequence of browser commands.
- `bitwarden-browser-ui-personal` and `bitwarden-browser-ui-work`: the Bitwarden extension popup controllers for those account browsers, needed for passkey ceremonies.
- `play-console-browser`: the persistent `srv-2` Google Play Console browser, signed in to the Urbs developer account, for console-only steps the Android Publisher API lacks. It is shared host state like the account browsers.

Agents reach T3 itself through its MCP tools, which work inside the environment. For outside infrastructure help, the generated instructions tell them to start a thread in the infra project and watch it, so its answer wakes them.

No browser is launched during package tests. Run `python3 -B -m unittest discover -s native/agent-exec -p 'test_*.py'` with `tomli-w` and `backports.zstd` installed for focused launcher tests. The derivation also runs these tests.

Deleting a workspace in T3 runs `retire ROOT --remove-checkout`, which removes the checkout, the registration and the private state: home layer, provider state and tool caches. Published files stay. Removing a T3 project does not remove its files or private environment state. Stop its previews with `agent-service` and its threads through T3 before manually retiring the registration/state. Native session imports are not implemented.

## Thread worlds

`world ROOT --thread KEY --world WORLD --path PATH [--repo URL] [--mount PATH]... [--layout JSON] [--profile familiar|minimal] [--project-id ID]` registers a thread world: an isolated workspace whose files are served by the worldfs daemon ([its README](../worldfs/README.md)). The agent sees every repo of the world at `PATH`, and a repo checks out for this thread when the agent changes into it or writes to it. The holder's pid registers the thread, each launch applies the daemon's binds and calls `sync` from its new namespace before the command, and `retire ROOT --remove-checkout` refuses while the daemon holds work no remote has or ROOT holds files outside the thread's checkouts. It only tears down a thread the daemon accepted for this ROOT, and deletes nothing but empty directories itself. It keeps the home layer for a thread that resumes; `forget-state ROOT...` removes the home layer of each ROOT that has no registration, and keeps it for one that does. The daemon's socket is `$WORLDFS_SOCKET`, else `/run/user/<uid>/worldfs/ctl.sock`.

With `--repo`, the world repo is cloned as ROOT, so its instructions and notes sit at the top of the world, and its `world.json` gives the layout unless `--layout` does. `world-notes ROOT` commits the world repo's changes, merges the remote's and pushes. Files that `world.json`'s `neverCommit` lists, files over 1 MiB and private keys stay out of its commit, and any of them among the files the push would send, merge results included, stops the push. `retire --remove-checkout` keeps the world while its notes have changes, a stash, or commits on HEAD, a local branch or a tag that origin lacks, and otherwise removes the clone with the rest. A launch binds the world repo's `.git` and the user's `~/.config/git` read-only, so the git T3 runs on the host never follows hooks, config or filters the thread wrote. Each `--mount` is a host path every launch binds read-only at the same path, such as a store of material that must never enter git; a path missing on the host is skipped.

Capsules carry a thread world between turns to another Linux host, or shelve it on this one ([#301](https://git.schnau.dev/schnau/t3code/issues/301)). `capsule-export ROOT --out DIR` first writes the residue, what runs and can't move, to `DIR/residue.json`: each unit in the thread's slice other than agent-exec's own and the provider's scope, with its command, its cwd as the thread sees it, its TCP listeners and the T3 thread its `T3CODE_THREAD_ID` names, and each agent-service service with its command, cwd, port and URL. A preview's scope is listed as its service. Then it stops the thread as `retire` does, has worldfs hold it and export its checkouts into `DIR/world/repos`, and packs the rest: `DIR/world/root.tar` holds the world repo clone with its `.git` and loose files, without any repo directory worldfs manages; `DIR/layer/home.tar` holds the home layer with its whiteouts, without `.cache`; `DIR/layer/tmp.tar` holds `/tmp` without `runtime/`; and `DIR/world/registration.json` is the record. The tars are zstd-compressed; older capsules hold plain ones under the same names, and import reads both. It prints `{residue, bytes}` and deletes nothing. `world-stop ROOT` records the same residue and stops the thread as `retire` does, without a hold or a pack, and prints `{residue}`; T3's forced release restart runs it so worldfs can follow its release. `capsule-release ROOT` lifts worldfs's hold when the capsule goes nowhere, so the thread runs here again. `capsule-import ROOT --from DIR [--project-id ID]` unpacks a capsule at the root it left, which must be new or empty and unregistered. The record gets this host's home, base profile and GC root, a newly probed address and `--project-id` when given; a stale layer at that root goes first, and the clone's commits name this host. Then it registers with worldfs as `world` does and has worldfs import the checkouts. A failure undoes all of it. Once the thread runs from its capsule, `retire ROOT --remove-checkout --moved` removes this copy with its layer, without the notes and loose-file checks, and has worldfs drop the checkouts though they hold work no remote has.

## Publishing

The host's `/srv/agent-share` is the environment's, at the same path and Tailnet URLs. Copying or moving an existing private file can preserve a mode that blocks the web server; run `chmod -R g+rX` on what you publish.

## Entering from SSH

After connecting to srv-2, run `agent-exec exec --cwd /absolute/project/path -- bash`. The host command runs the active Release's copy, the one T3 providers and terminals use. Reopen an existing terminal or provider process after a runtime update to pick up mount and wrapper changes.

## Isolated workspaces

Earlier versions created isolated workspaces with `fork`: a colocated jj repository at a selected revision, inside as `~/<name>`, or for a plain directory a directory view. Their registrations still route commands, and `retire` stops them.

```sh
agent-exec exec --cwd /host/workspace -- bash
agent-exec inspect /host/workspace
agent-exec retire /host/workspace
```

The `minimal` profile omits global instructions and skills. `familiar` snapshots the current global instructions and exposes normal skills/plugins. Both pin the same small Nix baseline and keep native account commands available through the bridge. The host's system/profile bin directories are absent; its nix-ld loader at `/lib` and `/lib64` and the libraries `programs.nix-ld.libraries` declares are present, so prebuilt binaries such as npm's native packages run as they do on the host. Provider binaries, jj convenience commands and `residential-egress` are selected explicitly. `residential-egress run -- COMMAND` runs the command in the environment; bridged browser commands carry its proxy variables to the host browsers. Provider configuration omits unrelated project registrations. Account capabilities and familiar-profile skills remain host-managed, not frozen copies of credentials. This is context isolation, not a security boundary.

A directory view uses the same private runtime. A userspace union filesystem reads ordinary files from the source and copies individual files into private storage when written. Untouched files can reflect later source changes; this is not a snapshot. The source must remain available. Each repository inside it has an independent checkout, and source-only ignored files inside those repositories are hidden.

The directory mount is owned by an `agent-workspace-files@` user service, which runs `filesystem --id ID`. It survives provider retirement and returns after login or reboot, keeping retained files available to editors and T3. Explicit `retire ROOT --remove-checkout` removes it and its private writes; deletion refuses a source still used by another directory workspace.

The launcher selects the nearest `devenv.nix` or `flake.nix` between the command
and workspace root. Devenv takes precedence when both occur together, so the
flake can still own releases. Nested projects choose their own definition.
Bash commands refresh the environment, including `/bin/bash` invoked by a
running provider, for the directory they start in; a `cd` inside a running
shell does not switch environments. A shell started outside the workspace,
such as a project tool's install in a `/tmp` copy, keeps its caller's
environment, and so does a shell whose caller cleared the launcher's variables,
as Vite+ does for cached tasks. So does a shell ssh starts for its config's
`Match exec`, ProxyCommand or LocalCommand: ssh runs them through `$SHELL`, and
activating there would evaluate the project for every connection git or jj
opens. So does a shell that activation's own tools start, such as a git that is a
`#!/bin/sh` script: activating there would run that tool again, without bound.
`/bin/sh` and `/bin/bash` are compiled
wrappers that re-enter `agent-exec activate`, because tools that follow a
`#!/bin/sh` line themselves, such as Vite+'s file tracking for cached tasks,
refuse an interpreter that is a script. Existing processes retain their environment.
Claude's Bash tool sources a shell snapshot after `/bin/bash` activated the
project, and the snapshot exports the PATH Claude itself started with. Claude
runs `CLAUDE_ENV_FILE` after the snapshot, so the launcher points it at a file
that restores the PATH the activation chose (`AGENT_EXEC_PATH`). Codex runs its
snapshot before it starts `/bin/bash`, so its commands activate last anyway.

For devenv, commit `devenv.nix`, `devenv.yaml`, and `devenv.lock`. The runtime pins
CLI 2.3.1 and runs `tasks run devenv:enterShell --mode all` followed by
`print-dev-env --json`, then the hook and task exports. This explicit task command
fails setup reliably; 2.3.1's `devenv shell` convenience command ignores failed
entry tasks. Successful entries print nothing except hook output and task
messages. A created or updated `devenv.lock` is announced on stderr.
Native devenv creates a missing lock and reconciles changed declared inputs during
entry. Review and commit the resulting lock; the adapter does not freeze it.
Use `agent-exec exec --cwd WORKSPACE --environment baseline -- bash` to repair a
broken definition or run an explicit `devenv update`. The override also accepts
`auto`, `devenv`, and `flake`.

Cold devenv setup reports its current phase on stderr every 15 seconds while it
runs or waits for another entry. Warm entries stay quiet. A setup step stops
once its processes have used less than 1% of a CPU for 15 minutes, so a first
install on a busy host keeps going while a hung download or lock still ends; a
wait for another entry's lock has a 15-minute limit. `--setup-timeout SECONDS`
changes both, for example
`agent-exec exec --cwd WORKSPACE --setup-timeout 1800 -- bash`, and leaves the
requested command's runtime alone.

When setup fails or times out, the command still runs, with baseline tools;
a cancelled setup cancels the command. An agent's shell starts every command in the directory it last
changed into, so stopping there would leave it unable to run even a `cd` or a
fix. The command first prints Nix's final error and the path of the full log,
the tools-cache `error` file; the whole trace is tens of kilobytes, more than
an agent's tool shows. Shells the command starts keep its baseline environment
instead of repeating the failed setup. Each new command tries setup again. To
skip a setup that fails slowly while you fix it, create
`.devenv/agent-exec-baseline` at the selected environment root. Commands then
use baseline tools and print a repair-mode notice until you delete the marker.
The marker lives in private, ignored devenv state.

Devenv evaluation/task state, generated files and sockets stay private in each
workspace. Plain-directory lower caches are masked at mount and at entry,
including a nested root first used by an existing shell. Concurrent automatic
entries serialize setup. Native tasks already own their environment and do not
recursively activate wrapped shells. Removed declared variables disappear on
nested entry. Store closures have host-visible GC roots. The adapter shares the
Nix store, but does not share exported devenv environments or task success.
The workspaces of one project, or the threads of one world, share pnpm's store
and its metadata cache (`~/.cache/pnpm`). Without the metadata cache, each new
thread downloads every package's registry metadata for pnpm's supply-chain
check before its first command gets tools.

Flake-only projects still provide `devShells.<system>.default`. Nix uses the Git
tracked-file view. In a jj repository, activation snapshots the working copy
when a non-ignored file is missing from the Git index; files jj declines to
track, such as oversized ones, do not repeat the snapshot. Successful evaluations share
a cache per project, tracked source, revision, visible path, architecture and
baseline; tracked non-Nix edits invalidate it too. Plain-directory flakes and
relative path inputs keep local caches. A failed flake rebuild retains previous
tools, prints Nix's final error, and writes the full log to the tools-cache
`error` file named in that message. The same inputs are not evaluated again for
60 seconds, so a broken definition does not cost an evaluation per command;
edits retry immediately. Devenv reads the working tree directly and needs
neither behaviour. Project tools and
the baseline remain on PATH in either backend, including managed login shells.
Custom startup files remain user-owned; only the generated startup is upgraded.

jj writes its per-repository `repos` and `workspaces` metadata to the home layer, so it never binds the host's view of a checkout.

Nested shells retain PATH entries added inside the workspace, including package-manager executables for install scripts. Refreshing Nix tools replaces the previous Nix paths while keeping those additions. Initial activation still starts from the baseline, without inheriting the host PATH.

Each environment has its own network namespace with normal outbound networking through pasta, which forwards every port the thread listens on to the thread's own host address in 127.64.0.0/10 (`network.address` in its registration), so two threads can serve one port at once. A rule in the namespace points that address at `127.0.0.1`, so a server bound to localhost is reached too. `agent-service run preview --port 3000 --publish -- node server.mjs` allocates a host port and adds a pasta forward to this environment's port 3000 (`pesto`); `$PORT` is the internal port. The bridge translates service paths, ids and ports back into the environment's view. Published URLs use the Tailnet route; `agent-service verify NAME` checks the service from the host. pasta maps `10.0.2.2` to the host's loopback, where T3 maps its own MCP endpoint, and answers DNS at `10.0.2.3`.

Commands share the host's PID namespace: `systemd-run --user` refuses to talk to the user's manager from inside another one, and every launch of a thread joins one user namespace held by `agent-pid-*`, by which worldfs knows the thread. Its runtime directory is fresh on each holder start; devenv caches and application data remain in the checkout. A command T3 didn't already start in the thread's slice gets its own systemd scope there, which is stopped on command exit or cancellation. Preview scopes are also bound to their owning agent-service unit.

Everything a thread runs sits in its slice under T3's agents slice, `app-t3code-agents-t<key>.slice` (`thread_slice`): its provider (T3 scopes it there), each command, its dev servers, and the home union, pasta and namespace holder. T3 sets the limits and shows the usage on the thread. `retire` unpublishes and stops registered services, the bridge, and that slice. It retains the checkout, home layer, profile, registration and changes; entering again starts it again. T3 hides workspaces after their last thread settles or archives, but keeps the files and runtime registration. Searching or showing settled workspaces finds them again. Preview leases run independently. Explicit workspace deletion retires the runtime before removing the checkout and refuses active or running member threads.

Existing workspaces can be selected in the composer. T3 keeps host workspace identity while provider protocol cwd and file references use namespace paths. Media/editor reads resolve through that workspace's registration, including `/tmp` and publication files. This also repairs private scratch-image reads for existing separate projects. SSH uses the same `agent-exec exec` entry point.

The focused derivation checks include path separation, checkout removal, thread worlds, and environment refresh/failure behaviour: `nix build .#agent-exec`.

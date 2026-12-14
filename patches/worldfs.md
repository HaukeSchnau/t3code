# worldfs

## Fork requirement

A fleet world shows every repository of an area of work at one path, like `~/Buildlinx` does
today, on any machine, without cloning them ([#191](https://git.schnau.dev/schnau/t3code/issues/191),
decisions 1, 7, 8 and 9). Agents read and search unopened repositories with their own tools, and a
repository checks out for one thread the moment that thread writes to it or changes into it.
Upstream has no notion of worlds, a machine cache or per-thread checkouts on demand.

## Behavior

`native/worldfs` is a Go daemon; its [README](../native/worldfs/README.md) holds the layout, the
control socket and the rules. In short:

- One read-only FUSE mount per machine serves every repository version of the machine cache that
  infra keeps in `/var/lib/worlds`. Each thread's mount namespaces bind the versions they show.
- A write, a `chdir`, `jj`, or a hook's `checkout` call checks the repository out into the thread
  world with `git read-tree -u` and a colocated jj repository, removes the view from that thread's
  namespaces only, and answers ESTALE so the kernel retries the call on the checkout.
- Checkouts are capped per thread (20 free, then 10 a minute, none past 50 or 10 GB), close again
  after 10 idle minutes when nothing would be lost, and pin the thread's version. Untouched
  repositories follow the catalog.
- `status` reports unpushed work across checkouts, worktree admin dirs and the mirrors'
  `refs/heads`, and when each checkout began (`checkedOutAt`); `teardown` refuses while any of
  that work would be lost.
- `hold`, `export` and `import` carry a thread's checkouts, with their unpushed commits, jj
  operation log and ignored files, to another host or into a shelved capsule
  ([#301](https://git.schnau.dev/schnau/t3code/issues/301)); `teardown` with `moved` then lets the
  source's copy go.
- The Linux Release ships the binary (`nix/worldfs.nix`, a payload in `flake.nix`). Infra runs it
  as the `worldfs` user unit and owns the machine cache. The daemon moves to a new Release's
  binary in its own process once no thread runs, so no deploy restarts it. A process left in a
  thread, such as a dev server, keeps that thread running in the daemon's eyes: on 3 Dec one held
  tower's daemon on the old build for two and a half days, and capsule moves are refused while a
  daemon is behind. T3 lets the daemon go in two ways:
  - Every minute it vouches for the worlds the upgrade waits on where no thread that shares them
    runs anything of its own: no turn or background work, no provider session, one still opening
    included, and no open terminal (`upgrade`, `vouchIdleThreads` in
    `apps/server/src/capsules/ThreadMoves.ts`). What else runs there, such as that dev server, keeps
    running. It is the only help when T3 updates at an idle moment.
  - At T3's forced release restart (patches/release-lease.md) worldfs updates too, as Hauke
    decided on 6 Dec (fu-cc6c5dee): dev servers in threads stop and start again on the next turn.
    Before the effect worker resumes any turn, startup recovery stops every world the upgrade waits
    on with `agent-exec world-stop` and vouches for them (`stopWorldsForRelease` in
    `apps/server/src/world/worldfsRelease.ts`, through `WorldThreadHooks.followRelease`). Each
    thread of a stopped world reads what ran there as restart-cancelled background work on its
    next turn; a process names its thread by the `T3CODE_THREAD_ID` T3 gives agents and
    terminals, and what names none, such as an agent-service, goes to every thread of the world.
    Terminals need nothing more: no shell outlives T3's restart, and the stop ends jobs a user
    detached in one, so T3's terminal records stay as they are. Test: "a %s release restart's %s
    pass stops the worlds worldfs waits on" in `apps/server/stories/RestartAndRecovery.story.ts`.

  `upgrade` checks the Release before it answers, because T3 restarts right after a deploy and the
  daemon polls every 30 seconds, and says `checked` once that check finished. An upgrade that waits
  on nothing then stops accepting before the answer, so whatever T3 launches next waits for the new
  daemon. T3 stops worlds only on a `checked` answer: a daemon from before forced upgrades answers
  with its last poll's state, and one from before vouching refuses `upgrade`; T3 then stops nothing
  and recovery goes on. A check a slow catalog poll holds past 10 seconds answers `checked: false`,
  and T3 asks up to three more times. Recovery waits for the stops it started for up to 10
  minutes. A stop cut short goes on in systemd and could end the agent of a turn resumed in that
  world, but `/healthz` waits for startup and a deploy rolls back after 30 minutes without it.
  agent-exec waits for the project controller's retirement, which stops each instance within its
  own limit, and bounds each `systemctl stop` itself; systemd kills what ignores the stop. Only a
  project instance lock held for minutes, as a bundle refresh can, runs past the cap.
  A vouch counts only for the upgrade attempt it asks for, and only for threads launched before T3
  began to check (`since`). One with `stopped` says T3 stopped those worlds itself, so a launch in
  the minute before no longer holds them.

- A daemon behind its Release still serves capsules as long as it knows their methods. Both hosts
  ask, without changing anything, before the source records a move and before the target accepts
  it (`worldfsCannotMove` in `world/worldfsRelease.ts`: an import of a thread it doesn't have answers
  `unknown-thread` from a daemon that can import), and a move or shelve asks it to `hold` the thread
  before anything stops (#328). On 4 Dec a move failed with
  `agent-exec: unknown method "hold"` from a daemon twelve hours behind its T3. agent-exec itself
  is never stale; T3 runs its own Release's copy for every call.

agent-exec runs each thread's agent inside its world (`native/agent-exec/worlds.py`):

- `agent-exec world ROOT --thread KEY --world W --path P [--repo URL] [--mount PATH]... [--layout JSON]` registers a thread
  world. It is an isolated workspace whose files come from worldfs: same home layer and network
  namespace, one user-namespace holder per thread. The holder's pid registers the thread with the daemon,
  so the holder's user namespace is the thread key.
- Every launch registers again (a restarted holder moves the thread), applies the daemon's `binds`
  in order with bwrap's default slave propagation, and runs `agent-exec world-sync` as the first
  command in the new namespace, which calls `sync` before it execs the real command.
- The world's threads share one pnpm store and keep agent-exec's `clone-or-copy` import, so
  `node_modules` in a checkout are reflinks that an edit can't push into the store.
- With `--repo`, the world repo is cloned as ROOT and its `world.json` gives the layout unless
  `--layout` names one.
  `world-notes ROOT` commits its changes, merges the remote's (git's union driver for notes, from
  the repo's `.gitattributes`) and pushes, after checking every file the push would send against
  `world.json`'s `neverCommit`, a 1 MiB limit and private keys. `--mount` binds a host path
  read-only at the same path in every launch; a path missing on the host is left out, so a store
  that is absent in a world means the host hasn't mounted it.
- `world-stop ROOT` stops everything the thread world runs, as `retire` does, keeps its files and
  registration, and prints what ran, as a capsule's residue lists it.
- `retire ROOT --remove-checkout` stops the thread's processes and calls `teardown`. It refuses,
  and keeps everything, while the daemon reports work no remote has or ROOT holds files outside
  the thread's checkouts (the daemon's `status`), or the world repo's notes have changes or
  commits its remote lacks. A key is torn down only once the daemon has
  accepted it for this ROOT. It keeps the home layer, so a thread resumed in the same ROOT
  keeps its provider sessions.
- `forget-state ROOT...` removes that home layer when T3 asks ([Worlds](worlds.md), "Private state"): for each
  ROOT without a registration it stops the root's units and removes its state the way retire
  does, under the lock registration takes and after any `home-keep` in progress, and finishes a
  removal that failed after its rename.
  A ROOT with a registration keeps everything. It prints each ROOT's outcome (`removed`,
  `absent`, `registered`, `failed`), so one call can name many roots.

T3's side, world projects, thread worlds, Claude's checkout hook and the thread's world state,
is in [Worlds](worlds.md).

## Upstream touch points

None in upstream-owned code: `native/worldfs`, `native/agent-exec`, `nix/worldfs.nix`, the payload
and package in `flake.nix`, and the generated package list in `.calder/flake.ts`.

## What worlds replace later

Once the BuildlinX and Schnau worlds have replaced `~/Buildlinx` and the other umbrella
directories (decision 5 keeps both running until then), this fork addition has no remaining
caller and should go:

- The Librarian's `librarian_read_file` fallback through the forges, since every indexed
  repository is then a readable path ([Librarian](librarian.md)).

## Removal

Remove this when upstream ships lazy multi-repository workspaces on Linux, or when fleet worlds
are retired.

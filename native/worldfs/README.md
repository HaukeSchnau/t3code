# worldfs

The Linux daemon behind fleet worlds ([#191](https://git.schnau.dev/schnau/t3code/issues/191),
decisions 1, 7, 8 and 9). It shows every repo in the machine cache as a read-only directory, and
checks a repo out for one thread the first time that thread writes to it or changes into it. T3's
Linux Release ships it as `bin/worldfs` (`nix/worldfs.nix`); infra's `worldfs` user unit runs it:

```sh
worldfs daemon --cache /var/lib/worlds --state ~/.local/state/worldfs
```

## Layout

| Path                                       | What                                                                                                                                      |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `<cache>/<world>/catalog.json`             | Infra's list of repos: forge path, default branch, newest commit whose tree is local, mirror. Re-read within `--poll` (30 s) of a change. |
| `<cache>/<world>/mirrors/<forge path>.git` | Infra's blobless mirrors. Upstream refs live in `refs/remotes/origin/*`; `refs/heads` belongs to threads.                                 |
| `<state>/mnt/views`                        | One FUSE mount for the machine. `<world>/<forge path>@<commit>` is a version of a repo; `.admin/<thread>` holds the thread's admin links. |
| `<state>/state.json`                       | Threads, and per repo each touched: version, phase, admin dir.                                                                            |
| `$RUNTIME_DIRECTORY/ctl.sock`              | The control socket (`--socket`).                                                                                                          |

A thread world is a host directory (`root`) that a thread sees at a canonical path (`path`). For
each repo the thread hasn't checked out, its namespaces bind the version's view directory over
`<path>/<dir>`. A checkout is a plain directory at `<root>/<dir>`: a git worktree of the mirror,
locked and registered on first use, with a colocated jj repo.

Every view's `.git` file says `gitdir: /run/worldfs/admin/<forge path>`. Each thread binds its
`.admin/<thread>` there. Looking up a link registers the thread's worktree in the mirror, with an
index whose stat data matches the view, so `git status` on a view is clean without reading a blob.
Only a process named `git` registers one: `grep -r` reads every `.git` file and ripgrep follows it
to `info/exclude`, and neither should cost a worktree per repo and thread.

## Checkouts

- **Triggers.** A write of any kind (open for writing, create, unlink, rename, mkdir, chmod and so
  on), a `chdir` (FUSE sends ACCESS with X_OK, so `access(dir, X_OK)` and `git -C` count too), a
  lookup of `.jj` by a process named `jj`, or `checkout` on the socket. Writes don't wait for jj;
  the others do.
- **How.** `git read-tree -u` of the thread's index (so anything staged on the view survives) into
  `<root>/<dir>`, without touching the network. The daemon sets every file's mtime to the commit
  time and writes the index from real stat data, so the first `git status` doesn't rehash the tree.
  Then it unmounts the view in every mount namespace of the thread and answers the trigger with
  ESTALE. The kernel retries the system call once, finds no view, and lands in the checkout. jj
  initializes in the background.
- **Which thread.** The user namespace that owns the caller's mount namespace (`NS_GET_USERNS`).
  agent-exec starts every launch in a new mount namespace inside one holder user namespace, so all
  launches of a thread share it. To change mounts the daemon joins that owner with `nsenter` and
  runs `worldfs ns-mount`, so the binary has to be visible inside (it is, under `/nix`).
- **Limits.** Per thread, 20 checkouts never wait, then 10 a minute; past 50 repos or 10 GB the
  write gets EROFS and the socket answers `cap` with a readable reason. `force` skips both.
- **Idle close.** Every minute, a checkout that is 10 minutes old, unchanged for 10 minutes, has
  no process with a cwd, root or open file in it, no changes, no ignored files, a HEAD some remote
  has, and no jj commits off the remote bookmarks besides an empty `@`, goes back to the view. It
  puts the view over the checkout in every namespace, checks all of that again, and only then
  deletes the files.
- **Versions.** A thread follows the catalog for a repo until it checks it out or moves its HEAD;
  a checkout pins the version, also after an idle close. When the catalog moves, the daemon
  advances a follower's HEAD and index under git's `index.lock` and swaps the bind with
  `MOVE_MOUNT_BENEATH` (Linux 6.5), so no lookup sees an empty directory in between.
- **Repos that leave the catalog.** A thread that never used one loses its view and its empty
  directory at the next poll; one that did keeps its version. Fleet's sync removes the mirror once
  the repo is deleted on its forge and no work on the host needs it. The daemon then drops the
  repo from every thread, `state.json` and the views, but never a checkout's files. It trusts a
  missing mirror only under the sync's lock (`<cache>/<world>/lock`) with nothing in `aside/`,
  where the sync keeps a mirror while it checks whether it may go.

## Control socket

One JSON request per line and one JSON response per line, one request per connection.
`worldfs ctl '<json>'` sends one and exits 2 on a refusal. A failure is
`{"ok": false, "error": {"code", "message"}}`, and `message` is meant to be shown as it is. A
caller inside a thread (any mount namespace but the daemon's) may only use `checkout`, `status`,
`close`, `sync` and `stats`, on its own thread.

| Method     | Params                                                                                                                                                   | Result                                                                                                                                                                                                                                                                                                                                           |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `register` | `thread`, `world`, `root`, `path`, `pid` (a process in the thread's user namespace, such as agent-exec's holder), optional `layout: [{"prefix", "dir"}]` | `binds`. Idempotent; a new `pid` moves the thread to a new holder.                                                                                                                                                                                                                                                                               |
| `binds`    | `thread`                                                                                                                                                 | The ordered binds for a new launch: the world, the views mount's parent, the admin links, the cache, the socket's directory, and one view per repo not checked out.                                                                                                                                                                              |
| `checkout` | `path` (inside the thread or under `root`) or `repo`; `thread` (default: the caller's, by SO_PEERCRED); `force`                                          | `repo`, `dir`, `ms`. Codes: `cap`, `outside`, `not-in-thread`, `unknown-repo`, `missing-objects`, `failed`.                                                                                                                                                                                                                                      |
| `status`   | `thread`, `brief`                                                                                                                                        | Each touched repo with `state`, `version`, `checkedOutAt`, `following`, `dirty`, `commits`, `jjCommits`, unpushed `branches` and `lostOnTeardown`; totals; `held`; recent refusals with the process. With `brief`, only each repo's `state`, `version` and `checkedOutAt`, without the seconds reading its work and its mirror's branches takes. |
| `close`    | `thread`, `repo`                                                                                                                                         | Codes: `work`, `busy`, `not-checked-out`.                                                                                                                                                                                                                                                                                                        |
| `teardown` | `thread`, `moved`                                                                                                                                        | Codes: `live`, and `work` unless `moved`. Deletes `refs/worldfs-capsule/<thread>/*`. Branches in `refs/heads` survive; they live in the mirror.                                                                                                                                                                                                  |
| `hold`     | `thread`, `held`                                                                                                                                         | Persisted. A held thread's catalog moves and idle closes wait, and `checkout` refuses with `held`. Releasing it catches up with the catalog.                                                                                                                                                                                                     |
| `export`   | `thread`, `dir`                                                                                                                                          | `repos` with `repo`, `dir`, `phase`, `version`, `bundleBytes`, `filesBytes`; writes a capsule's `dir` (see Capsules). Codes: `not-held`, `live`, `too-big`.                                                                                                                                                                                      |
| `import`   | `thread`, `dir`                                                                                                                                          | `repos`. Recreates an export's repos in a registered thread that holds none of them. Codes: `unknown-repo`, `branch-clash`, `missing-objects`, `invalid`.                                                                                                                                                                                        |
| `carries`  | `thread`                                                                                                                                                 | `repos`: each repo `export` would carry, with the mirror's `branches` among its commits (`name`, `commit`). It holds nothing and runs no jj: for a jj checkout it names every branch but `HEAD` that no remote or tag reaches, which jj's snapshot imports. Gives up after 10 s.                                                                 |
| `clashes`  | `world`, `repos` (as a source host's `carries` answered)                                                                                                 | `clashes`: each branch `import` would refuse, with `repo`, the thread's `branch` at `thread`, and the `hereBranch` at `here` that keeps it out: the same name, or one git can't keep beside it (`topic/x` for `topic`). A mirror it can't read fails it only when no other repo clashes. Codes: `unknown-repo`. Gives up after 10 s.             |
| `sync`     | `thread`                                                                                                                                                 | Applies checkouts and catalog moves to every live namespace of the thread. A launch calls it from its new namespace before it starts the command, so nothing that raced `binds` is missed.                                                                                                                                                       |
| `stats`    |                                                                                                                                                          | `revision`, the `cache` root, a pending `upgrade` (`revision`, `since`, `waitingFor`), repos, threads, RSS, OS threads, fds.                                                                                                                                                                                                                     |
| `upgrade`  | optional `idle` (threads T3 vouches run nothing), `since` (ms, when T3 began to check)                                                                   | The pending `upgrade` after a check of the Release, without those threads' live namespaces. One that waits on nothing starts with the answer (see Upgrades). Host only.                                                                                                                                                                          |

A repo lands at `<path>/<dir><rest>` for the longest matching `layout` prefix, else at
`<path>/<forge path>`.

## Capsules

A capsule carries a thread to another host between turns, or shelves it on this one
([#301](https://git.schnau.dev/schnau/t3code/issues/301)). agent-exec stops the thread and calls
`hold` and `export`; the target registers the thread and calls `import`; the source then calls
`teardown` with `moved`.

- **What travels.** Each checked-out repo, and each view whose HEAD or reflog holds work.
  `<n>.bundle` holds what no remote or tag has of jj's visible heads and `@` at its last 50
  operations (so `jj undo` works on the target), HEAD, the commits only HEAD's reflog keeps, and a
  `git stash create` commit for a checkout without jj; `index.json` names the mirror's branches
  among those commits. `<n>.tar` holds `.jj` and the untracked and ignored files, without
  `node_modules`, `.turbo`, `.direnv`, `.devenv`, `.gradle`, `target`, `__pycache__`, `.venv`
  and `.cache` at any depth, up to 1 GiB per repo.
- **Blobless mirrors.** jj's old heads reach commits whose blobs the mirror never fetched, such as
  a deleted pull request branch's, and `git bundle create` dies on them. The daemon writes the
  bundle itself without them, with a `blob:none` filter so the target takes its pack as a
  promisor pack. The target fetches origin once when it lacks the bundle's prerequisites, and the
  checkout's missing blobs in one request.
- **On the target.** A branch that exists at another commit refuses the import before anything
  is written. The heads stay in `refs/worldfs-capsule/<thread>/*` until teardown, so gc keeps
  jj's hidden commits. A checkout is a new locked worktree, whose admin dir may get another name,
  with the working copy's files, HEAD's tree as the index plus jj's intent-to-add files (or the
  stash's index), and the tar. It is recorded checked out and pinned, so no view covers it.
- **Before a move.** T3 asks `clashes` with the source's `carries` when it offers the move, so a
  branch clash fails the move before the source stops the thread. `import` still checks.

## Crash recovery

`state.json` records a phase per repo before each step, and a step that exposes a checkout or
deletes files only runs once its phase is saved. On start the daemon lazily unmounts a dead
`mnt/views`, mounts a new one, and then:

- rolls back any checkout not yet recorded as done, restoring the view's index (the view still
  covered the directory, so only read-tree wrote there);
- keeps the checkout of an interrupted close, since files may have changed after its checks;
- finishes moving a follower's HEAD and index to a catalog commit;
- reruns a jj init that never finished, adopts a worktree registered just before a crash, and
  advances followers to catalog changes made while it was down;
- swaps every thread namespace's binds, admin links included, onto the new mount.

Namespaces see the new mount because agent-exec binds the parent of `mnt/views`, which receives
host mount events.

## Upgrades

The daemon follows its Release without a restart by systemd. On every poll it asks the command it
was started as (infra's `current/bin/worldfs`) for its revision with `worldfs version`, again only
once that command resolves to another file. When the revision differs from its own, `stats` lists
the upgrade as pending, with the threads it waits for.

The daemon waits until no thread has a live mount namespace and none called `register` or `binds`
in the last minute. A restart detaches every live namespace's views until the new daemon rebinds
them, and a file a process holds open in a view stays dead. A thread without a live namespace has
nothing to lose: its next launch gets its binds from the new daemon.

A process left running in a thread keeps its namespace live for as long as it runs: a dev server
held tower's daemon on the old build for more than a day in December, and the T3 release that
called it used a method the old build lacked. So T3 vouches, with `upgrade`, for the threads the
upgrade waits on whose world runs no turn, background work, provider session or open terminal; T3
asks again every minute while an upgrade waits. A vouch counts only for the attempt that request
starts, and not for a thread launched since T3 began to check. Its remaining processes, such as that dev server in a
checkout, keep running across the restart.

Then it stops accepting connections, waits for the requests and jj inits in flight, and executes
the command in its own process, passing the control socket's listener in `WORLDFS_LISTEN_FD`.
Callers that connect meanwhile wait in the listener's backlog. The new process starts as after a
crash (above), with the listener it was given. systemd sees the same main process throughout.

At its forced release restart T3 goes further. Before it resumes any turn it asks `upgrade` without
a vouch, stops every world the answer names with `agent-exec world-stop`, and vouches for those
with `stopped`, so a launch in the last minute doesn't hold them busy. `upgrade` checks the
Release before it answers, as a poll does, since T3 restarts right after a deploy and the last
poll may predate it. It waits for that check at most 10 seconds, because a poll that re-executes
holds the daemon until every request has ended, and says `checked` only when the check finished;
T3 stops nothing on an answer without it. An upgrade that then waits on nothing stops accepting
connections before the answer, so a launch T3 starts after it waits for the new daemon.

`nix/worldfs.nix` sets the revision to the store hash of the daemon's source. A Release that
changes no file in `native/worldfs` leaves the daemon alone, and hosts that run the same source
report the same revision.

## Tests

`go test ./...` covers the cap and throttle, idle close, unpushed-work status, catalog refresh,
recovery, teardown, capsules and when an upgrade runs, with real git and jj. `TestIntegration` runs the daemon against real FUSE
and bwrap namespaces built like agent-exec's, up to an upgrade to another build, and
`TestIntegrationCapsule` moves a thread between two daemons over two caches. Both need `/dev/fuse`, user namespaces, `bwrap`,
`unshare` and `nsenter`, so CI skips them:

```sh
WORLDFS_INTEGRATION=1 go test -run Integration -v .
```

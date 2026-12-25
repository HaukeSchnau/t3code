# Capsules: world threads move between hosts and shelve on their own

## Requirement

A world thread is tied to the host that started it. When that host is full, draining for a release
or asleep, a message for the thread waits, while another host has room. And a settled thread whose
world holds work no remote has keeps its 4 to 5 GB thread world forever (patches/worlds.md). The
design and Hauke's decisions are in schnau/t3code#301.

A thread now moves between turns to another linked Linux host that serves its world, with its
files, commits, jj changes, home layer and provider session. A settled or archived thread whose
world sat untouched for three days is packed into a capsule on its own host and its world removed,
until its next turn unpacks it.

## Why upstream doesn't meet it

Upstream has no worlds and no overlay home layer. Its thread handoff (`peer/handoff/`, upstream
#44774) moves a repository thread's conversation and git work to a linked environment, where it
continues as a new thread. It can't carry a world's checkouts, jj changes, home layer or provider
session, and it keeps no id, so links to a world thread would break. Agents can only ask for it
with a card the user accepts, while capsules let an agent move its own world thread (#301).

## Design

- **A capsule** is one directory per move: the thread's projection rows (`record.json`), its
  attachments, `residue.json` (what ran and didn't move), the world repo clone and each checkout's
  work (`world/`, worldfs's `export`), and the home layer and `/tmp` (`layer/`). Rows, not events:
  T3 prunes events after a day and can't rebuild projections from them
  (`apps/server/src/capsules/CapsuleRecord.ts`). Trigger-kept counts are left out; the target's
  triggers rebuild them.
- **The source drives everything** over its peer link, because links point one way
  (`apps/server/src/capsules/ThreadMoves.ts`, routes in `CapsuleHttp.ts`): offer, stop (provider
  sessions released, terminals closed), pack, copy, unpack there, then one write here, the flip
  (`move.state: "moved"`), which hands the thread over. Everything before the flip undoes: the
  thread unfreezes and its held messages run here. After it, the source keeps asking the target to
  activate, sending the rows it exports only now, since a moved thread takes no message and starts
  no run, until the target confirms. `capsule_moves` (migration 163; `reconcileCapsuleMovesId` drops
  the 149 row that earlier `redesign` builds wrote) admits one unfinished move per thread and makes both sides finish or undo a move a restart cut off.
- **Each row keeps why and when** (`moveRows.ts`): the first error stays through the later states
  of an undone move, `detail_json.steps` holds when the row last entered each state, `failedStep`
  the state the first error came in, and `bytes` the capsule's size. On 16 Dec a branch clash
  undid a 16-minute move, and the later states cleared the reason; only the journal, which rotates
  within days, still had it. The target's row has the `trigger` the offer carried and the bytes it
  received. The source counts each move once in `t3_capsule_moves_total` (`outcome` done, aborted or
  stayed, `failedStep`, `trigger` user, agent, rebalance or waiting), when it is done or when its first
  error decides it won't land, so a target that never confirms the discard doesn't hide a failure.
  It counts once the write that decides the outcome commits (`sql.afterCommit`), so a rollback or a
  failed COMMIT counts nothing, and no later write, such as a stale undo, counts it again. A process
  that ends between the commit and the count loses that one count: the counter starts over on a
  restart anyway, and `rate()` reads the reset.
- **The thread keeps its id**, so the worldfs key, ROOT, agent-exec's state, the slice and Claude's
  project slug are the same on the target. Only ROOT's base path has to match, which every fleet host
  has (`~/.t3`).
- **Orchestration** (`Orchestrator.ts`): while `moving`, a new message queues held behind the last
  run and travels in the rows; `moved` refuses messages; `startNextQueuedRun` starts nothing for
  either. `thread.move.set` / `thread.move-updated` carry every step to clients.
- **A turn that waits for room moves along.** On 16 Dec an agent had to interrupt a turn that waited
  for memory on tower before its thread could move, because its run counted as running. A start no
  worker has claimed is not a running turn. It stays in the outbox while the thread is `moving`, at
  its place in admission's line, but no worker claims it, so an undone move starts it when its turn
  comes, as if it had stayed. The write that sets `moved` cancels the start and puts the run back at
  the head of its queue (`requeueWaitingRun`), so the rows carry a queued message, which any older
  target starts through its own admission. A run that continues a turn cut off here stays. So does a
  thread whose process holds a wake that a waiting or queued run takes in (`holdsWake`): the move
  stops that process, and the run would find nothing to show on the new host.
  The session's release checks this again. A turn that only reports a delegated task's wait stays too.
- **A move gives way to its waiting turn** (`checkStays`, every 3 seconds until the flip). Once
  admission gives that turn room here, or the user picks Start anyway, the move is undone and the
  turn starts here, so moving never makes a turn wait longer than staying would. Once the user stops
  that turn, the move is undone too. A message sent while the thread moves is marked `heldByMove`,
  and a Stop, a failure or a restart that holds it for a person drops the mark. Undo and arrival
  release only marked messages. Neither end leaves an error on
  the thread, and both count as `stayed`. This holds for any move, one the user asked for too.
- **What can't move** is listed in the note the first turn on the new host reads
  (`moveNote.ts`, read at turn start next to the restart note). A move waits while a turn,
  approval, provider background task, workflow or subagent runs, while a `t3_watch` is open (it runs
  on this host, and the copied row would start only when the new host's T3 restarts), and while either side of a
  delegated task is unfinished (`moveGate.ts`). T3's idle check counts the same background work, so
  a release no longer restarts under a workflow (fu-13ec0516, `IdleStatus.ts`).
- **Triggers:** upstream's one Continue on another machine… entry (thread menus, command palettes)
  opens the capsule dialog for a thread in a world and upstream's handoff for any other (web:
  `state/continueElsewhere.ts`, which the thread menus and the palette's thread actions share;
  mobile `CommandPalette.tsx`). Upstream's handoff refuses a thread whose directory lies in a world,
  so an agent's request card or a client without the split can't send one down the git path
  (`ThreadHandoff.ts`, `IN_A_WORLD`). Agents move world threads with `t3_thread_move` (after the
  caller's turn, with an optional continuation that starts the next turn there).
- **Background moves** (`layerRebalance` in `ThreadMoves.ts`, `rebalance.ts`): a host that has had
  no room for one more agent at three checks ten minutes apart (a release drain doesn't count)
  moves one idle world thread to the host placement picks among those that take moved threads over
  a full-access link, then counts again. It takes the most recently active thread that went quiet
  at least an hour ago and ran within a day, has finished a run (a message waits for a move only
  behind one), is neither settled, archived, a delegated task nor a workflow step, has no queued run (a move resumes the queue, which would start runs the user held
  with Stop, so the write that sets `moving` refuses a held queue again under the thread's lock), and hasn't moved in the last six hours (by its `capsule_moves` rows, which outlast the thread's
  move record). It also skips a thread whose terminal still runs a program, or whose world another
  thread shares, such as a side chat and its parent: the move stops both. A message that arrives
  meanwhile goes along, as with any move. Until 7 Dec placement moved a thread at turn start
  instead, holding the message that started the turn: of 34 moves from 4 to 6 Dec, 28 failed after
  holding it 7 to 20 minutes, and one srv-2 thread tried nine times in 21 hours.
- **A turn that waits too long moves** (`waitingTurns.ts`, also in `layerRebalance`): every 15
  seconds a host looks for turns that have waited for memory for `moveWaitingTurnsAfterMinutes`
  (3 by default, null turns it off; fleet sets it per host). It moves the first in line that has
  somewhere to go, to the host placement picks among those that take moved threads, with the wait's
  reason, such as "tower has 5.5 GiB free for agents, 7.4 per thread". In the 14 days to 23 Dec tower
  had under 4 GiB available 15% of the time, and in 96% of that time dev-hauke had over 12 GiB free.
  - Only T3-made Task Worlds move this way, with all their threads. Hauke decided on 19 Dec that
    legacy world threads never do, since a branch clash can refuse them. Delegated tasks, workflow
    steps and Antigravity sessions stay too, and so does a world where a terminal runs a program, a
    queue is held, a run still prepares, or a thread moved or failed to in the last six hours.
  - One automatic move, of either kind, is on its way from a host at a time.
  - The offer says `needsRoom`: the target refuses it without room for one more agent, and counts the
    turn as a launch in flight until the thread arrives, for an hour at most, in case the source is
    gone. A turn that arrives later waits like any other here. That room then goes to the arrived turn, ahead of turns that began to wait there meanwhile,
    unless memory ran short on the way. A target that filled up refuses before anything stops, which
    counts as `stayed`. The thread may move at the next check, but not to that host for ten minutes.
    The offer carries the `waiting` trigger too, which a T3 from before it refuses.
    A host says in its placement report that it keeps this room (`keepsRoomForArrivals`). One on an
    older T3 doesn't, and would accept and then leave the turn waiting there, so no waiting turn
    moves to it by itself.
- **Shelving** reuses the same export with the capsule kept under `~/.t3/capsules/shelved/<key>`;
  `ThreadWorlds.ensure` unpacks it before the next turn's provider starts. Shelving holds the
  workspace lease turn startup takes, and once the shelf is recorded it wins over whatever a failed
  removal left of the world.
- **What the sweep packs** (`capsules/taskWorldShelf.ts`): a Task World T3 made whose threads are all
  settled or archived and quiet for three days, where no turn, terminal program or other process of
  the user runs and no `t3_watch` is open. Shelving stays on the host, so it asks `shelveBlocker`, not `moveBlocker`: a
  delegated task's thread still reports through this store, and an Antigravity session lives in the
  profile outside the world. Until 24 Dec it asked `moveBlocker`, so no delegated thread's world was
  ever packed, 33 worlds on dev-hauke, and only a debug log said so. A world that stays is now logged
  once per reason. The server setting `packTaskWorlds` decides which go: `saved` (the default) those
  without unpushed or uncommitted work, where a commit without changes is no work, `all` those too,
  `never` none. `never` is the switch that stops the sweep without a restart, and what a settings file
  that can't be read falls back to. It is read again right before a capsule is published, so a world
  being packed goes back, and before anything an earlier sweep left is deleted.
- **The world goes only once its capsule has proven itself** (`shelveFolder`). Every check looks at
  the same moment of the world:
  1. `world status --as-of` reads what it holds, and says from when on a later change shows.
  2. `world pack --shelf` writes the capsule under a name no turn looks for.
  3. The folder is renamed aside, so nothing reaches it by its path any more.
  4. The threads are asked again whether they rest, and `/proc` whether a process still has it by
     its directory, open files or mappings (`processesIn`). Only a full look with no process hidden
     says that nothing does. Only Linux can tell, so other hosts pack nothing.
  5. `world verify` (`native/worlds/internal/taskworld/verify.go`) compares every path with the
     archive by type, mode and content, `.git` and `.jj` included. It refuses a file changed since
     step 1, and one any user's process can still write to, by asking the kernel for a read lease.
  6. Step 4 runs once more, for whatever stayed hidden from it.
  7. The capsule is published, the threads record it, and the folder goes.

  Any end before step 7 puts the folder back; after a crash the next turn or sweep does. Each rename
  is synced before the next step, and an unpacked world before its capsule goes.

- **A crash never makes a folder deletable.** One left aside after step 7 becomes `.t3-shelved-*`, and
  the sweep compares it with its capsule again before it deletes it. It skips that only for a copy
  T3 marked under `capsules/proven` before it started deleting. What it can't prove stays.
- **A world is unpacked beside its place** (`unshelveFolder`) and renamed into it, so a failed unpack
  touches no folder it didn't make. What stands in the place is kept as `<slug>.stray-*`. The capsule
  is renamed in the same step, so no later turn unpacks it over newer work.
- **A place is taken while anything of it is left** (`taskWorldHeld`): the world, one aside, or its
  capsule. No new or arriving world gets that name.
- **A shelf capsule leaves out less than a moving one** (`reproducible.go`): the packages in a
  `node_modules` and compiled Python where a repository of the world ignores them, pnpm's registry
  metadata and Go's build cache where every file has the form these tools write, host logins,
  sockets, and the empty lock. Anything else in these folders is carried, and so is a folder that
  only has a cache's name, since someone may keep notes in `target/`. It splits hard links and
  refuses `user.*` attributes. It leaves out nothing git or jj tracks, and `world verify` judges the
  list by the same rule instead of trusting the capsule.
- **The sweep yields to the host.** It packs one world at a time at the lowest CPU and disk priority,
  stops below 2 GiB of available memory or under memory pressure, and packs nothing that could
  leave less than 10 GiB of disk. A capsule that failed is tried again after six hours.
- **Nothing deletes a shelved capsule** but the turn that unpacks it, also when its threads are deleted.
- **Tags from the clone are not work.** A ref the host's mirror holds at the same object counts as
  saved in `world status`; a repository inside the world saves nothing. T3's own turn records under
  `refs/t3/` are history, not work. It used to count 23 in every t3code world and 35 in every
  fleet-management world, so `world rm` refused clean worlds too.
- **worldfs** (`native/worldfs/capsule.go`) writes the bundle itself, because `git bundle create`
  dies on a blobless mirror, and runs one `jj git import` that abandons nothing after an import, so
  jj doesn't drop the base of the thread's work when the target's branches differ. **agent-exec**
  (`native/agent-exec/capsules.py`) records the residue, stops the thread and packs and restores the
  layer and the world repo clone; T3's forced release restart runs the residue and stop alone
  (`world-stop`, patches/worldfs.md). T3 has it ask worldfs to hold the thread (`capsule-hold`)
  before the session and terminals stop: a daemon that runs on from before capsules knows no
  `hold` and upgrades itself only once none of its threads runs (`native/worldfs/upgrade.go`), so
  on a busy host the move is refused with the thread still running, and the abort's release has
  nothing to lift. T3's forced release restart helps only a daemon that answers `checked`.
- **A branch clash refuses a legacy move at the offer.** A legacy world's branches are its host
  mirror's `refs/heads`, shared by every thread there, so worldfs's import refuses a capsule that
  brings a branch the target holds at another commit, or one git can't keep beside a branch there
  (`topic` where `topic/x` exists). On 16 Dec that refusal came after a
  16-minute stop, pack and copy. The source now sends the branches its worldfs says the capsule
  would carry (`carries`) with the offer, and the target answers with import's own check
  (`clashes`), so the move fails at `offered` with the thread untouched and the branch named
  (`capsules/branchClash.ts`). `carries` writes nothing and runs no jj. For a jj checkout it names
  every branch of the mirror that no remote or tag reaches, other threads' too, because export's
  jj snapshot imports them all, all but `HEAD`, which jj skips. Reading git alone, it misses a
  bookmark git doesn't show as jj holds it: one the snapshot moves with an edit, or `topic` while
  `topic/nested` exists, which export carries once `topic/nested` is gone. Import refuses those,
  as before. A ref transaction left half done on the source mirror can make the offer refuse a
  branch jj has deleted, until a jj command in the checkout exports the deletion. Neither is
  worth reading jj's store without jj. Import keeps its check. It is the only one when either
  side runs an older T3 or worldfs, or when a read for the offer fails or takes over 10 s, which
  skips the offer's check, even for a clash worldfs found before a mirror that hung, since T3
  stops waiting as worldfs gives up. Such a thread stays until the branches agree: carrying the
  thread's branch beside the target's (#479) lost commits and repointed other threads' branches
  in review, and Phase 4b retires legacy worlds (fu-e3a46e25). Task Worlds keep private git state.
- **Import fetches** take what a source's checkouts use and the target's blobless mirror lacks from
  the forge. For a private repository worldfs sends the token the machine cache sync uses, when
  infra names a readable token file, by absolute path, for an HTTPS origin's host in
  `<cache>/<world>/forges.json` (fleet's
  worlds-sync writes it; without one the fetch goes without a token, as before) (`native/worldfs/forgeauth.go`; on 5 Dec eleven
  imports of schnau/fleet failed asking for a user name). It also keeps origin's URL as
  configured, since a thread's `git config` writes into the mirror's shared config and one added
  an ssh `insteadOf` there that the daemon has no key for. worldfs's own jj commands drop commit
  signing (`jjNoSigning`), since an ssh signing config needs `ssh-keygen`, which its PATH lacks.
  The HTTP server allows a request as long as a capsule upload may take (`server.ts`), past Node's
  five-minute default that cut one off with a 408.
- **Clients** follow a moved thread to its new host, leave moved threads out of lists, and show the
  move's state on the thread (`packages/client-runtime/src/state/threadMoves.ts`, web
  `ThreadMoveDialog.tsx` and `ThreadMoveChip.tsx`, mobile `ThreadMoveSheet.tsx` and
  `ThreadMoveStatus.tsx`). The rows arrive without their events, so a client that cached the thread
  during an earlier stay on that host can't catch up by sequence: the arrival event makes it load
  the thread again (`state/environmentThreads.ts`).

## Not yet

- Delegated tasks: neither the parent nor the child of an unfinished delegation moves, because
  completions are delivered within one store. Following a moved thread for deliveries would lift it
  (#301, decision 6).
- macOS hosts (no worlds). Repository threads move with upstream's handoff instead.

## Removal

Delete this if upstream's handoff learns to carry a world thread with its checkouts, home layer and
provider session under the same id; then the split in the menus and the refusal in
`ThreadHandoff.ts` go with it.

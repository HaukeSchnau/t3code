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
- **The thread keeps its id**, so the worldfs key, ROOT, agent-exec's state, the slice and Claude's
  project slug are the same on the target. Only ROOT's base path has to match, which every fleet host
  has (`~/.t3`).
- **Orchestration** (`Orchestrator.ts`): while `moving`, a new message queues held behind the last
  run and travels in the rows; `moved` refuses messages; `startNextQueuedRun` starts nothing for
  either. `thread.move.set` / `thread.move-updated` carry every step to clients.
- **What can't move** is listed in the note the first turn on the new host reads
  (`moveNote.ts`, read at turn start next to the restart note). A move waits while a turn,
  approval, provider background task, workflow or subagent runs, and while either side of a
  delegated task is unfinished (`moveGate.ts`). T3's idle check counts the same background work, so
  a release no longer restarts under a workflow (fu-13ec0516, `IdleStatus.ts`).
- **Triggers:** upstream's one Continue on another machine… entry (thread menus, command palettes)
  opens the capsule dialog for a thread in a world and upstream's handoff for any other (web:
  `state/continueElsewhere.ts`, which the thread menus and the palette's thread actions share;
  mobile `CommandPalette.tsx`). Upstream's handoff refuses a thread whose directory lies in a world,
  so an agent's request card or a client without the split can't send one down the git path
  (`ThreadHandoff.ts`, `IN_A_WORLD`). Agents move world threads with `t3_thread_move` (after the
  caller's turn, with an optional continuation that starts the next turn there), and placement moves
  one at turn start when the turn would otherwise wait here and another host has room
  (`CapsuleHooks.ts`, `turnMove.ts`; #190, 4 Dec): its provider session is gone and this host has
  no room for a new agent, or the host is past its memory-pressure limit or draining for a release.
  On a host that is only full, a turn in a live session costs nothing more, so it stays; memory
  pressure or an update moves it anyway. A thread in its first ten
  minutes never moves by itself: on 4 Dec one moved two minutes after its first turn and lost the
  `node_modules` it had installed. One that arrived or failed to move in the last ten minutes
  stays too (`moveSettling`).
- **Shelving** reuses the same export with the capsule kept under `~/.t3/capsules/shelved/<key>`;
  `ThreadWorlds.ensure` unpacks it before the next turn's provider starts. Shelving holds the
  workspace lease turn startup takes, and once the shelf is recorded it wins over whatever a failed
  removal left of the world.
- **worldfs** (`native/worldfs/capsule.go`) writes the bundle itself, because `git bundle create`
  dies on a blobless mirror, and runs one `jj git import` that abandons nothing after an import, so
  jj doesn't drop the base of the thread's work when the target's branches differ. **agent-exec**
  (`native/agent-exec/capsules.py`) records the residue, stops the thread and packs and restores the
  layer and the world repo clone; T3's forced release restart runs the residue and stop alone
  (`world-stop`, patches/worldfs.md). T3 has it ask worldfs to hold the thread (`capsule-hold`)
  before the session and terminals stop: a daemon that runs on from before capsules knows no
  `hold` and upgrades itself only once none of its threads runs or at T3's next forced release
  restart (`native/worldfs/upgrade.go`), so on a busy host the move is refused with the thread
  still running, and the abort's release has nothing to lift.
- **Clients** follow a moved thread to its new host, leave moved threads out of lists, and show the
  move's state on the thread (`packages/client-runtime/src/state/threadMoves.ts`, web
  `ThreadMoveDialog.tsx` and `ThreadMoveChip.tsx`, mobile `ThreadMoveSheet.tsx` and
  `ThreadMoveStatus.tsx`). The rows arrive without their events, so a client that cached the thread
  during an earlier stay on that host can't catch up by sequence: the arrival event makes it load
  the thread again (`state/threads.ts`).

## Not yet

- Delegated tasks: neither the parent nor the child of an unfinished delegation moves, because
  completions are delivered within one store. Following a moved thread for deliveries would lift it
  (#301, decision 6).
- macOS hosts (no worlds). Repository threads move with upstream's handoff instead.

## Removal

Delete this if upstream's handoff learns to carry a world thread with its checkouts, home layer and
provider session under the same id; then the split in the menus and the refusal in
`ThreadHandoff.ts` go with it.

# Fleet placement

## Requirement

Auto balance must not send a new thread to a machine that is about to kill agents for memory, and
every device must see one placement choice per machine. On 2026-11-16 srv-2 ran about 15 agents,
its agents slice held 8 GB of RAM and 13 GB of swap, PSI memory `some` sat at 65 to 92, and
systemd-oomd killed whole agents. `MemAvailable` still looked fine, and the machine only looked
full once CPU passed 95%. Upstream scores machines from CPU and `MemAvailable` alone and keeps the
on/off switch and per-machine weights in each browser's client settings, so web, desktop and phone
disagree. This is phase 1 of fleet worlds (schnau/t3code#186, #189).

Phase 2 (#190) lets any new thread run on whichever linked machine has room: from clients, agents
(`t3_thread_launch`, `delegate_task`) and scheduled tasks, including machines that do not have the
thread's repository yet. Upstream only balances in the browser, among machines that already have
the project, and never waits for room.

## Design

- `HostResourcesSnapshot` (`packages/contracts/src/resourceTelemetry.ts`) gains optional fields,
  absent where the host cannot report them: PSI memory `some` avg10 and avg60, swap free and total,
  the macOS `kern.memorystatus_vm_pressure_level`, and the `app-t3code-agents.slice` cgroup's
  `memory.current`, `memory.max` and running agent scopes. `HostResources.ts` reads them through
  the parsers in `apps/server/src/resourceTelemetry/HostPressure.ts`, and finds the slice's cgroup
  with `systemctl --user show`. Terminal, watch and preview-browser scopes are not agents.
- A host may budget agents above T3's slice: fleet hosts cap `user.slice`, everything the agent
  user runs, and leave T3's slice unlimited. `readAgentSlice` therefore also reports the enclosing
  cgroup that leaves agents the least room (`agents.budget`, reclaimable page cache counted as
  free), and slots count against it too. On 1 Dec srv-2 reported plenty of `MemAvailable` while its
  5 GiB agents budget was full and swapping.
- `freeAgentSlots` and `decidePlacement` (`packages/shared/src/placement.ts`) score
  weight × free agent slots × warmth. Slots are the smallest of idle cores, the memory left (the
  lesser of `MemAvailable` and the slice's headroom) divided by the larger of 1.4 GiB and the
  running agents' average, and the host's `placementAgentLimit`. Launches in flight and threads
  already waiting count against every bound, so a burst spreads. A machine at PSI 20 or a macOS
  level above normal gets no work, and pressure below that scales its score down linearly. The
  1.4 GiB and 20 come from the srv-2 incident above.
- A thread is sized by its project as well (`placement/familyPeaks.ts`): each host samples its
  threads' slices every minute and keeps, per thread with the delegated tasks it started, the most
  they held at once (`placement_family_peaks`, migration 166). A report for a `match` carries the
  75th percentile of that project's last 14 days there (`projectPeakBytes`, from three threads),
  and the decider takes the most it or any peer knows. A host admits the thread by that size when
  it is less than the host's own measure, never by more, so it never makes a thread wait, and hosts
  rank by how many such threads fit. The decision carries it (`ThreadPlacement.threadMemoryBytes`)
  so the chosen host admits by the same measure. On 6 Dec tower showed 3.9 GiB free and no slot,
  because every project there was sized by its heaviest threads. The note on a full host names both
  numbers ("has 3.9 GiB free for agents, 4.5 per thread"): the room is the agents' budget fleet
  sets, not the host's free memory.
- CPU counts what agents compete with: where the host reports the agents slice's CPU PSI
  (`agents.cpuPressure`), agents that wait for a CPU 20% of the time fill the host and less scales
  its score, and the load average no longer counts. On 4 Dec Calder CI held srv-2's load at 28.7
  on 12 CPUs, so the load average kept a thread waiting from 14:42, while its agents waited for a
  CPU 2.5% of the time. Hosts that don't report it are measured by the load average as before.
- Each server stores `placementWeight` in its settings: null until set, 0 for Manual only, and
  25, 50 or 100 to take balanced work. Fleet declares each host's weight with its other host facts
  and applies it as a setting; the web settings section edits it per machine. Upstream's
  `loadBalancingEnabled` and `loadBalancingWeights` client settings stay in the schema, unread, so
  old values still decode and upstream syncs don't conflict there. Upstream's browser balancer
  (`client-runtime/src/load-balancing.ts`, `useLoadBalancedEnvironment.ts`) is gone, so its later
  changes don't apply here, such as preferring `alwaysOn` machines.

### Placement service (phase 2)

- **Load reports.** Every environment answers `POST /mcp/placement/report` (`placement/PlacementHttp.ts`)
  with its `PlacementReport`: host resources, running agents, launches in flight, threads waiting
  for room, served worlds, enabled provider instances, and its weight and agent limit. The route
  admits a request exactly as `/mcp` does (`McpHttpServer.makeRequestAuthenticator`), so a peer
  link's own token reads it. Nothing polls: a preview or launch reads the stored, unexpired links
  and asks each peer whose report is older than 5 seconds, in parallel, before it decides. An
  open automatic draft previews every 10 seconds, which keeps its reports that fresh, and an idle
  fleet sends no load traffic. Reports flow over the link in the direction a launch can go: a
  machine that can start threads on a peer is the one that reads that peer's load.
- **Decision.** `Placement.decide` classifies the thread by its project: a world project needs a
  host that serves that world (worldfs on Linux; m1 serves none), a repository needs a host with a
  project of the same `repositoryIdentity.canonicalKey` or one that may clone it (cold hosts,
  below), and scratch goes anywhere. Peers are asked
  for their matching project with the report request (`match`), cached for a minute. A thread with
  composer context that refers to this machine (a terminal, the preview; not image/file records
  that name attachments or thread/environment records that name an environment by id, though a peer
  takes those only when it is that environment or reports a live link to it), an existing
  worktree or a local base commit stays here, and its placement says why. Attachments go along: the decider streams each pending upload to the
  chosen machine (`POST /mcp/placement/attachment`, from a linked machine only, stored there as a
  new pending upload; the URL names only type, name, MIME type and size), and the launch carries
  them, with their screenshot provenance and the context records that name them, beside the
  `t3_thread_launch` arguments, whose schema an agent reads and which has neither. On 1 to 4 Dec five of six threads that waited for room did so only because an attachment
  kept them on the machine that received the upload, for up to 1 h 43 min. A peer whose link here only reads, or allows less than the runtime
  mode a launch asks for, is passed over: it would refuse the launch. Launches this environment sent count against their machine for 20 seconds.
  A retried launch reuses its first decision for 30 minutes. That decision lives in memory, so a
  retry after a restart can pick another machine and start the thread twice.
- **Cold hosts (decision 2).** A host without the repository is a candidate at half warmth when
  it reports `canClone`. Before the launch, the decider sends `POST /mcp/placement/hydrate` with
  the repository's remote and the source project's git-ignored env files (`.env`, `.env.*`,
  `.envrc`, `.dev.vars`, 1 MiB each). The host clones from the forge into
  `<baseDir>/placement/repos/<repository>` with upstream's `cloneRepository`, whose server-only
  `reference` option borrows the objects of the worlds mirror that a catalog in the worldfs
  daemon's cache lists (`stats` names the cache; `/var/lib/worlds` when the daemon doesn't answer),
  so only refs and the objects the mirror lacks travel. Upstream's `ProjectCloneTracker` does not
  fit: it registers the project first, clones in place and shows progress on every client, while
  placement stages the clone beside its place and registers it once it is whole. The clone becomes
  a hidden project, archived in its first write: project pickers leave it out, its threads still
  show with the repository's other copies, and later launches find it warm. One clone runs at a
  time.
  - Room: once a host's clones take more than 30 GB together, an hourly sweep
    (`placement/PlacementClones.ts`, first at least an hour after the server starts) removes the
    hidden ones whose threads were active least recently until the rest fit. A clone stays while a
    thread holds it or was active in the last 6 hours (`busyReason`, as for thread worlds), while it
    has changes or commits no remote has (`threadWorldNotesState`), while tracked files are flagged
    so that git status skips them, while linked worktrees of it remain, and for an hour after
    placement offered it as warm, longer than a launch's retries reuse that decision. The last check
    and the removal hold placement's clone lock and a reservation that turn starts in the clone wait
    on. Its project goes too, unless threads remain: then it stays, archived, with their
    transcripts, placement passes over it while its folder is missing, and the next clone of the
    repository reuses it. Clones made before they were hidden were archived once; a clone someone
    unarchives is theirs, which placement still uses but never removes.
  - Who may clone: the user's own launches from a session that may write source control (as for
    cloning here), and agents at full access and default interaction (as for `t3_project_clone`),
    over a full-access link with Linked environments on. Before every hydrate
    request the decider checks the link as stored again; for an agent's launch or delegation it
    also rereads the caller's modes, and that its turn is still running. A user's launch checks
    its session once, when it is placed. A host whose
    managed policy caps runtime below full access reports no `canClone`, and neither does a Windows
    host: the env-file guards (mode 0600, path checks) are written for POSIX hosts.
  - Copied files: the host writes only env-file names, with mode 0600, never through a symlink,
    never over an existing file, and never at a path Git tracks in the index or `HEAD`, compared
    without case. It adds the path to the clone's `.git/info/exclude` even when a `.gitignore` covers
    it, as another branch may not, and writes the file only once the clone ignores it, so a secret
    stays out of commits and checkpoints. The file is written whole in the git folder and then
    linked into place, so a full disk leaves no partial copy. Where the link fails (the git folder on
    another filesystem, or no hard links), the file is written in place instead.
  - Slow clones: the host clones in the background and answers "pending" after 20 seconds. The
    sender polls with the request id and no files, retries a lost answer, and gives up after 15
    minutes, so a clone fits within a relay's idle limit. The host keeps each outcome for those
    15 minutes too. A clone still running at the sender's deadline goes on there, and a retry of
    the launch may clone on another linked machine, so both get the env files.
  - Retries: one launch's retries share its single clone and keep its machine for 30 minutes. A
    failed clone keeps that host out of cold placement for that repository for 10 minutes, and
    a retry of that launch decides again. A refusal by the caller or the link does not count as
    a failed clone.
  - Placement requests never follow redirects. A remote's query or fragment is dropped, as the
    repository identity drops it, so the host clones the remote without it.
- **Waiting.** When no machine has room, the thread goes to the machine it prefers by weight and
  warmth, behind the fewest waiting threads, with `placement.waitingSince` set.
  `ThreadLaunchService` holds that run's workspace preparation on `LocalPlacement.awaitRoom` until
  the machine has a free slot (checked every 3 seconds, oldest first) or someone calls
  `placement.startNow`. Either ends the wait with `thread.metadata.update { placementWaitEnded }`.
  Stopping the run (the composer's stop, or archiving) cancels the wait.
- **Admission.** Every agent start on a host waits until one more agent fits its memory: a thread's
  first run, later turns, wakes, restart continuations and delegated tasks all start through a
  `provider-turn.start` outbox effect, and the effect worker claims one only after
  `LocalPlacement.admitStarts` admits it. From 11 Nov to 11 Dec host overload hurt 17% of
  Hauke's threads; on 9 Dec the kernel killed 66 processes on dev-hauke, and seven children
  started at once on srv-2 were killed. He ruled out memory or process caps per agent session on
  10 Dec and chose waiting in his December retro, so running work is never stopped, capped or
  killed to make room.
  - The measure is placement's memory measure (`agentMemoryNote`): memory pressure under its limit
    and room for one agent of the host's size. CPU, the agent limit and a release drain stay
    placement's: they kill nothing, and m1 shares its CPU with CI builds. A later turn on a session
    whose process lives is measured the same way: its tools are what grow. Runs still preparing
    don't count against a typed turn, whose wait would otherwise follow another thread's setup;
    agent work still leaves them the room they were admitted for. On 14 Dec, at normal
    pressure, m1 measured 8.5 GiB and the laptop 6.4 GiB from `vm_stat`, so Macs keep the measure.
  - A turn start is sized by its own family, as a placed thread is sized by its project: its
    family's peak in `placement_family_peaks`, where a delegated task belongs to the thread that
    started it, else its project's. On 20 Dec two turns on tower waited for hours, sized by an
    idle world's 7.43 GiB peak, while their own families had peaked at 2.79 and 5.67 GiB.
  - A host where no turn is at work and no start is in flight, where the peaks fit nothing, still
    has one slot of 1.4 GiB, in placement as in admission. Admission protects running agents, and an
    idle host has none; the agents' cgroup confines a thread that outgrows the host. Otherwise a
    thread whose peak passed the agents' budget kept every turn waiting for good, as the 7.43 GiB
    world did against tower's 7.41 GiB. The first start counts in flight (below), so the next is
    sized by the peaks again and a burst still waits. Memory pressure and the 1.4 GiB floor still
    apply, so a host that CI squeezes starts nothing. A typed turn ignores another thread's setup
    here too, so it may start beside one preparing thread.
  - Beside one turn at work, with no start in flight, a turn also starts where half the budget is
    free, however high the peaks: the least of the host's memory, the agents slice's limit and the
    budget above it, halved. The peaks are real memory, but rare: on 17 Dec a Nix evaluation filled
    tower's 7.5 GiB, on 22 Dec another thread's Node processes did. The two held more than 4 GiB for
    17 minutes and for 2 in nine days, and kept every turn of that size from starting beside another. A third turn still needs the peaks' size, so a burst like
    that of 9 Dec doesn't start whole. Two turns that spike together can still outgrow the budget,
    and then the kernel kills in the agents' slice, as it did on 23 Dec with one turn: in a replay,
    tower's seven heaviest turns asked for at once pass it for 1 to 4 minutes, and for 7 with no
    admission. Refusing the slot to threads known to be heavy would prevent some of that and give
    back most of what it gains (27 of 33 hours remain).
  - A replay of the starts of 17 to 24 Dec against the recorded memory chose this rule. Waits of a
    minute or more on tower fall from 66 to 23, and from 33 to 5 hours; srv-2, dev-hauke and srv-2's
    night of 9 Dec stay as they were. The budget is passed for one minute in that week, at two moments
    when the kernel killed there anyway. Counting only memory the kernel can't reclaim left tower at
    27 hours. Leaving out slices without an agent for 6 hours took srv-2 from 7 to 70, since the
    slices that stay are the heavy ones. Counting a start in flight for a minute took dev-hauke from
    8 to 113.
  - "At work" counts runs, not live agent processes, and leaves out turns that wait for the user's
    answer: neither an idle session's process nor a turn someone answers tomorrow frees memory
    soon. On an idle host, what agents whose scopes may swap hold counts as room, since it moves to
    swap as the new agent grows, as far as the host's free swap and the swap limits of the slices
    around them reach: tower had 38 GiB free on 24 Dec, and T3's slice 0.4 of its 1.25. That day one
    idle process on tower turned this slot off for six starts.
  - The run that takes in a buffered wake (`creationSource: "provider"`) waits only for memory
    pressure. Claude had
    already run that wake in its live process, the process stays until the run reads its output, and
    so a run held for memory held that memory itself. That was the idle process of 24 Dec, and it
    kept tower idle for the eight hours before 04:31 that day as well.
  - A waiting start stays pending in the outbox, which survives restarts and holds no worker; a
    Stop cancels it as it does under the release lease, and stopping a native subagent on that
    thread goes ahead of it. The thread shows `roomWait` (the machine, why, and the memory agents
    have left, rewritten at most once a minute), and the composer and thread list show it like a
    placed thread's wait, with Start anyway and Cancel. Start anyway on a placed thread also lets
    its run's start skip the wait.
  - A thread that is moving to another host keeps its place in line, but no worker claims its start.
    Room given to it ends the move, and it starts here (patches/capsules.md). A turn that has waited
    3 minutes moves on its own to a host with room, if its thread may.
  - Order: what the user typed first (`messageUserTyped`: not a schedule's prompt, a notification,
    a delegated completion or a send the server made, as recovery decides), then the longest
    waiting, across turn starts and placed threads waiting to prepare. Once the first in line does
    not fit memory, nothing behind it starts; a placed thread that waits for the CPU, its limit or
    a release lets turns behind it that fit go first. A report that a task waits (below) counts as
    typed here, or its parent would start after the task it could move. The effect worker admits starts as it
    claims; only the 3-second check releases placed threads, since their record is a dispatch. A
    new placed launch counts waiting turns against the host, so it goes elsewhere rather than
    ahead of them.
  - An admitted start counts as a launch in flight at a full agent's size for 20 seconds from its
    claim, as a launch placement sent does, so a burst cannot all fit into the room of one agent
    (on 9 Dec seven children started on srv-2 at once). Growth after that shows as memory and
    pressure, which hold the next starts; nothing predicts it.
  - No deadlock: a parent waiting on its children holds only the memory its process measures, not
    a slot. T3's delegation ends the parent's turn while it waits (`delegate_task` returns at once,
    `t3_thread_wait` within 45 seconds with a `next` that ends the turn), and an idle session's
    process is released two minutes after its turn (thirty for providers that cannot resume), so
    the parent's memory comes back and its children start; its wake is an ordinary start, and the
    child that finished freed the room it needs. A child whose result its parent has not taken
    keeps its process for up to 4 hours (`maxIdlePinMs`), and a dev server or a background command
    keeps one for as long as it runs; the slot above starts work beside them.
  - The thread that delegated the work sees the wait. `task_status`, `t3_thread_read` and
    `t3_thread_wait` carry `roomWait`, the check-in names it, and a task whose turn has waited five
    minutes wakes its parent once (`delegatedTaskRoomWait.ts`): `WaitWatchdog` for a child here,
    the `RemoteDelegation` follower for one on a linked host. A wake still queued when the turn
    starts is withdrawn.
- **Bouncing.** The chosen machine admits a placed launch as it creates the thread
  (`LocalPlacement.admit`). Without room it refuses (`PlacementNoRoom`, carried in
  `ThreadLaunchError` as `admit-placement` and over the link as the `placement_full` failure),
  and the decider decides again with that machine counted as full and its reason as its note
  (`Placement.placeAndLaunch`). So a thread waits only once no machine has room, on the best one,
  and its reason names the real cause. This replaced #190's decision 1 on 4 Dec: srv-2 had picked
  srv-1, which had two slots in srv-2's view and none on arrival, and the thread waited there. A
  launch that already waits is never refused, nor is the retry of one a machine accepted. Both
  sides run attempts of one launch in turn, or a slot that freed between two checks could start
  the thread on two machines. The decider sends a later attempt where the earlier one went; the
  machine makes a retry wait for an attempt still starting there (its decider lost the answer),
  then replays it by its receipt. It also refuses, for ten minutes, a launch it refused before,
  so an attempt delayed past its retry's refusal can't start the thread beside the copy its
  decider started elsewhere. A peer from before attachments went along answers their upload with
  404, which rules it out for that launch, as a place to wait too. A launch whose attachments a
  thread here already holds stays here (`messageNeedsThisMachine`); only pending uploads go along.
  A decider from before bouncing sends no `bounce`, and its launch waits where it arrived, with the
  cause as its reason.
- **Waking.** A machine that suspends when idle (tower) does not answer its load report, so
  placement passed it over. `T3CODE_PLACEMENT_WAKE`, host configuration rather than a setting a
  client could write, maps a linked environment id to the argv that wakes it; fleet sets
  `tower-wake`, which returns once tower answers SSH. When a launch (never a preview, which drafts
  ask for every few seconds) finds no machine that can take the thread now, placement runs the wake
  command of each machine that did not answer this decision's probe (a refusal is an answer), and
  decides again, but only for a caller that could send its launch there. A wake runs
  in the service's scope, one at a time per machine, so a launch that stops waiting leaves it to the
  next. Tower suspends itself after 5 idle minutes.
- **Release drain.** The fork's deploys install a T3 release only once its host is idle
  (patches/nix-flake-packaging.md), and placement kept sending work to a busy host: dev-hauke ran
  release 4173ce9 for two days while srv-1, srv-2 and tower moved on. While a release waits, the
  deploy retries its idle check, `t3 status idle --drain`, which first calls
  `POST /api/server/drain`. `LocalPlacement` then reports the host as `updating` for 15 minutes,
  and each retry (every 2 to 10 minutes, as infra sets the host's update timer) renews that, so a
  withdrawn release frees the host within 15 minutes. Calls less than 15 minutes apart form one
  drain, whichever release makes them, and it ends an hour after its first call; after a 15-minute
  gap the next call starts a new hour, even for the same release. Hosts with long agent turns
  rarely go idle (srv-2 deferred a release for 28 hours until 1 Dec, and that evening dev-hauke and
  tower had both waited since the morning), so a drain without that limit left placement almost
  nowhere to send work. Past the hour the host takes placed threads again, and its release lands
  once it goes idle. Both limits count wall time, so a night tower spends suspended ends the drain
  it slept through. While the release updater's lease lives (patches/release-lease.md), the host
  is updating whatever the hour says, so no placed thread starts between the idle check and the
  restart. An updating host has no room
  (`freeAgentSlots`, note "is updating"): placement passes it over, and a thread that has nowhere
  else to go waits there instead of starting on whichever host decided. A host that would first
  have to clone the repository is no place to wait, since the clone would start before the wait
  and the restart could cut it off. A thread waiting for room survives a restart, so the idle check
  does not count it as busy, and it starts once the release has landed. Running threads and
  launches sent there explicitly still run.
  Linked hosts drain one at a time (`Placement.drain`): before it drains, a host asks its peers for
  their reports, and while one drains (`drainingSince`) it starts no drain of its own and ends one
  that began later; the earliest goes on, the lower environment id on a tie. A release reaches
  every host together, and from 1 to 5 Dec 19 of dev-hauke's decisions found all four hosts
  updating, so a thread had nowhere to go and one waited 6.6 hours. The next host drains once the
  first has restarted or reached its hour; a peer that doesn't answer, such as tower asleep, doesn't
  count.
- **Launching.** Clients call `placement.launch` with the ordinary launch input and open the thread
  it returns on its environment. `t3_thread_launch` places a thread when it names `"auto"`, and
  when an agent thread here names no machine (`McpToolAccess.routed`, `placement/autoLaunch.ts`):
  agents launched most of srv-2's threads on 1 Dec and placed none. `"here"` keeps it on this
  machine, for work bound to it such as `just switch` for this host, and the tool's description
  says so. A launch a link forwards, the CLI, an HTML page, or a thread a fenced link started still
  starts here unless it asks for `"auto"`. `delegate_task` places a child that needs no checkout
  of its parent's: `isolation: "worktree"`, or `"own"` for a task that clones or makes its own
  workspace. A `"shared"` child (the default) needs its parent's uncommitted edits and stays, a
  named `target.environmentId` wins, `"here"` keeps any child here, and `"auto"` places a shared one
  too. On 2 Dec one orchestrator's seven delegates filled dev-hauke's agents class while srv-2 had
  room. A placed delegation may wake tower like a launch, and its result names where it started
  and why. Scheduled tasks with `placement: "auto"` start each new thread
  through placement. A launch on a peer goes to
  its `POST /mcp/placement/launch`, which runs that peer's own `t3_thread_launch` handler with the
  link's credential and stamps the decision through `PlacementStamp`, so no tool argument can
  claim a placement, and a stamped launch is never placed again.
- **Thread record.** `thread.placement` (`ThreadPlacement` in `packages/contracts/src/placement.ts`)
  stores who decided, where, why, every candidate's score and note, and the wait. Only a thread
  placement placed has one, its own: subagent, delegated-task and forked threads never copy their
  parent's (`makeSubagentChildThread`, `ThreadForkService`), nor its `move`, and a placed
  delegation gets the decision placement made for it.
  Before 4 Dec they copied the parent's, and 89 threads on tower showed "srv-1 at 75 to 81% memory
  pressure" from one morning's decisions.

### Clients

- Each candidate carries what agents hold against that budget (`agentMemory`). The composer's Run
  on menu and the placement chip show it as the memory each machine has left for agents.
- Web replaces upstream's browser-side Auto balance, including its recheck of machine load before
  a send, because the server decides at send time. Of upstream's `refreshBeforeSend` only the wait
  for a new worktree's default base branch remains; a managed workspace (patches/workspaces.md)
  skips it. A draft with pasted API keys is locked to the machine that stores them, so it has no
  Auto. An automatic draft stays
  on its machine and shows the server's `placement.preview` ("Auto → dev-hauke"). Its send calls
  `placement.launch` (`startThreadTurn` with `placement: "auto"`), resent after a dropped socket
  like upstream's launch, and `redirectPromotedDraftThread` points the draft at the thread
  wherever it started. A send that is offline or loses its reply waits in the
  durable outbox with `placement: "auto"` and replays the same command, so the server's decision
  and the peer's launch for it are reused while the server keeps that decision (30 minutes, in
  memory); a replay after a restart can start the thread a second time. A follow-up queued during
  the launch goes to the thread wherever it started (`placedDraftThreadRef`). The header's `ThreadPlacementChip` shows where and why with
  every candidate; `placementWaitBannerItem` shows the wait with Start anyway and Cancel (the
  run's stop), and the sidebar row reads "Waiting for room" instead of "Setting up". Both read
  `placementWaitOf`, which covers a placed thread before it prepares and a run waiting for memory.
  Settings → Load balancing edits each machine's weight and agent limit.
- Mobile shows the reason in the thread header, the wait in `PlacementWaitCard` and "Waiting for
  room" on the thread's row. A new task's
  machine picker offers Auto by the web composer's rules (`new-task-placement.ts`): on until the
  user picks a machine or a branch, labelled from `placement.preview`. The outbox launches it with
  `placement: "auto"` (`QueuedThreadCreation.placement`), and its resend after a lost reply reuses
  the server's decision as web's outbox does. When the answer names another machine, the creation
  outcome records it and the thread route follows (`PlacedThreadRedirect`); a machine the phone has
  no connection to opens read-only through the link (`LinkedThread`).

## Limits

- A delegated task placed on a peer starts there without a placement record, since remote
  delegation forwards through `/mcp`, which cannot carry the stamp. When no machine has room it
  goes where placement prefers and waits there at its turn start, like any start.
- A steer that restarts a running turn starts its new attempt without admission: its old agent
  stops first, so it adds none, except when it switches away from a provider whose one process
  serves several threads (Codex) to a session not yet open. Holding the restart until room would
  need its own wait before the interrupt; a start held between the interrupt and the new prompt
  is the state patches/release-lease.md calls unrecoverable.
- A turn the user typed that waits for memory when the server stops is held for Resume after the
  restart, as any unstarted message of the user is, unless the release lease stopped it. A waiting
  notification wake, such as a watch's last one, is not sent again, as under the release lease.
  A release never restarts a host while a start waits, since the idle check counts it as busy;
  a crash or a forced restart can.
- A delegated task placed on a peer works in that machine's checkout, without the parent's
  uncommitted edits, as an explicit remote delegation does. A `worktree` task there gets a worktree
  of the parent's commit, which the peer fetches by id from its primary remote (Git, or `jj git
  fetch` for a jj repository); a commit no branch of the remote holds, as last fetched here, keeps
  the task here. A deleted branch can still pass that check, and the launch there then fails. One
  that names a `driverKind` stays here, since remote delegation runs a provider instance and does
  not check its driver kind.
- A scheduled task bound to a thread (continue or fresh session) runs where its thread is.
- The sender copies env files found among the first 200 git-ignored entries of the project, in
  sorted order, so in a project with many ignored files a nested env file can be missed. An env
  file inside a folder that is ignored as a whole (such as a git-ignored `config/`) is not copied.
- A worktree thread on a clone has no env files, like any new worktree: they sit in the clone's
  checkout, and worktree creation checks out tracked files only.
- A clone that borrows a mirror's objects breaks if the mirror prunes them; infra keeps the
  mirrors with `gc.auto=0`.
- Ignored files go with a removed clone, as storage cleanup's default does for worktrees: build
  output, and env files the next clone copies again. A settled thread on a removed clone keeps its
  transcript, but its diffs and checkpoints lived in the clone; it can continue once placement
  clones the repository there again.
- The cloning host needs read access to the forge; the worlds mirror only lends objects.

## Removal

Remove the pressure signal when upstream scores machines by memory pressure or agent headroom, and
the placement setting when upstream stores placement on each environment. Remove the placement
service when upstream places new threads across connected environments on the server.

## Verification

How long turns wait before they start, over the last week on one host. It counts every wait of a
minute or more after the previous turn ended, not only those for memory. On 23 Dec, before turns
moved on their own, tower had 120, p50 3.6 and p90 250 minutes. Those include the 19 to 21 Dec lock
that a turn's own size ended (above).

```sql
WITH runs AS (
  SELECT requested_at, json_extract(payload_json, '$.startedAt') AS started_at,
    LAG(json_extract(payload_json, '$.completedAt'))
      OVER (PARTITION BY thread_id ORDER BY ordinal) AS previous_end
  FROM orchestration_v2_projection_runs
), waits AS (
  SELECT (julianday(started_at) - julianday(MAX(requested_at, COALESCE(previous_end, '')))) * 1440
    AS minutes
  FROM runs
  WHERE started_at IS NOT NULL
    AND requested_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')
), ranked AS (
  SELECT minutes, ROW_NUMBER() OVER (ORDER BY minutes) AS n, COUNT(*) OVER () AS total
  FROM waits WHERE minutes >= 1
)
SELECT total, MAX(CASE WHEN n <= total * 0.5 + 0.5 THEN minutes END) AS p50,
  MAX(CASE WHEN n <= total * 0.9 + 0.5 THEN minutes END) AS p90
FROM ranked;
```

`Placement.test.ts` (bouncing, the wait when nothing has room, attachments sent along, which
host drains first), `HostPressure.test.ts`, `familyPeaks.test.ts`, shared `placement.test.ts`, the
waiting case in `ThreadLaunchService.test.ts`, the drain, admission and hidden clone cases in
`LocalPlacement.test.ts`, the `idle --drain` case in `cli/settings.test.ts`, mobile
`new-task-placement.test.ts`, the Auto task cases in mobile
`threadOutboxDelivery.permissions.test.ts` and `threadOutboxDelivery.test.ts`,
`PlacementClones.test.ts`, the daemon case in `worldCatalog.test.ts`, and worldfs
`TestStatsNamesTheCache`. "Fork: Placement Waits Across Restarts" in
`apps/server/stories/RestartAndRecovery.story.ts` covers a waiting run surviving a restart.
Admission: the typed-first, wait, Start anyway, burst, idle session, waiting user and own family
cases in `LocalPlacement.test.ts`, the `agentMemoryNote` cases in shared `placement.test.ts`, the
admitted starts in `EffectOutbox.test.ts`, and `placementWait.test.ts`. The report to a waiting
task's parent: the "waits for room" cases in `runtimeLayer.test.ts` and `RemoteDelegation.test.ts`.
Delegated tasks: "where a delegated task runs" in `OrchestratorMcpService.test.ts`, the worktree
case in `RemoteDelegation.test.ts`, the commit bases in `ThreadLaunchService.test.ts` and
`JjWorkspaces.test.ts`, and the eval cases `tt-host-bound-delegate-names-here` and
`tt-worktree-delegates-go-anywhere`.

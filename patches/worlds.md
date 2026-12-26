# Worlds

## Fork requirement

BuildlinX and Schnau work spans hundreds of repositories, and agents need all of them at one
path, as today's `~/Buildlinx` umbrella gives them, on any machine and without two threads sharing
a checkout ([#191](https://git.schnau.dev/schnau/t3code/issues/191), decisions 1, 2, 7, 8 and 9).
The worldfs daemon ([worldfs](worldfs.md)) serves the repositories and checks them out per thread;
agent-exec runs each thread in its own namespace. This patch is T3's side: world projects, a thread
world per thread, Claude's checkout hook, the thread's world state, and teardown. Upstream has no
notion of any of it.

## Behavior

- **Settings.** `worlds` maps a world's cache name to `{title, path, repo, mounts, librarianUrl}`.
  Nothing is hardcoded: fleet generates the worlds for each Linux host from its world catalog, and
  `librarianUrl` points the [Librarian](librarian.md) at the world's index. The daemon's socket is
  `WORLDFS_SOCKET` or agent-exec's default, the same rule agent-exec follows, so T3 and agent-exec
  reach one daemon.
- **World projects.** On a Linux host with the launcher, the server keeps one project per
  configured world at `<baseDir>/worlds/<world>`, created with `world` set
  (`world/ThreadWorlds.ts`, `layerBackground`). The project row stores it (migration 114), and
  clients read `project.world`. Folder discovery skips a world project
  (`discoverProjectFolders` in `workspace/WorkspaceFolders.ts`): its root holds thread worlds,
  each a clone of the world repo that upstream would otherwise list as a repository of the project.
- **Thread worlds.** Every launch in a project with `world` set becomes a new `workspace` launch
  (`ThreadLaunchService.launch`), whatever strategy it asked for, so two threads never share a
  world. `create_threads`, which shares the parent's checkout, refuses in a world. `ManagedWorkspaces`
  picks the `world` backend by path, so a world later removed from settings fails clearly instead
  of running on the host. The thread world is `<project root>/<key>`, with the daemon key
  `t3-<sha256(thread id)[:20]>`, so a retried preparation and a resume land on the same
  registration. `agent-exec world` registers it (`world/ThreadWorldLauncher.ts`; the interface is
  #191 comment 5686). From then on the thread world is an agent-exec registration with
  `workspace.visibleRoot` = the world's path, so the existing separate-project routing runs every
  process inside it and shows agents the canonical path.
- **World repo (4d).** A world's `repo` is cloned as each thread world's root, so its
  `AGENTS.md`, `agent-notes/` and `world.json` (the layout) sit at the top of the world and travel
  between machines. Its `.gitignore` keeps everything else out, so git never walks the repos below. Launches bind
  its `.git` read-only: T3 runs git there on the host with the host's keys, so the thread must not
  plant hooks, config or filters.
  At the end of every turn (`CheckpointCaptureService`, after the jj seal) T3 runs `agent-exec
  world-notes` in the background, one at a time per thread world: commit, merge the remote's with
  git's union driver for notes, check every file the push would send, push that exact commit. A refused or failed push keeps
  the commits; the thread's world state lists the world repo with its changes, unpushed commits and
  the last error, and teardown waits for them. Notes need no T3 UI of their own.
- **Mounts (4d).** Each of a world's `mounts` is bound read-only at the same path in every launch,
  such as BuildlinX's store of material that must never enter git (infra's
  `modules/features/worlds/store.nix`).
- **Resume.** Opening a provider session re-runs `agent-exec world` when the thread world has no
  registration, so a thread whose world was torn down gets a fresh one at the same path.
- **Claude's hook.** Claude sessions in a world get a PreToolUse hook for Bash
  (`world/worldHook.ts`). It runs as an SDK callback in T3's server, which is in the host mount
  namespace, so it calls the daemon's `checkout` as the host with the thread's key. It checks out
  the session's cwd and every `cd`/`pushd` target inside the world before the shell starts, up to
  the first `||`, pipe, `&` or subshell, after which the directory depends on what ran. It
  turns `cap`, `missing-objects`, `failed` and `unknown-repo` into a readable deny. A daemon that
  is down or doesn't know the thread lets the command run; the daemon's check-out on `cd` covers
  it. Codex has no hook and relies on that.
- **State.** `status` from the daemon becomes `world` on the VCS local status
  (`VcsStatusBroadcaster`) and on `t3_worktree_status`. A refusal whose caller is this server's
  pid is labelled as Claude's Bash hook.
- **Touched repos.** Whenever a local status read finds a thread world's checked-out repos
  changed (every turn's end refreshes it), `WorldRepoSync` records them on the thread as
  `worldRepos` through a server-only field of `thread.metadata.update`, which keeps the thread's
  `updatedAt`. Lists show them without asking the daemon, and keep them after teardown: a status
  with no repos, or from a daemon that didn't answer, records nothing.
- **Checkpoints of checkouts.** A thread world's checked-out repos are repository scopes of its
  thread, as a task folder's repos are, so turn diffs, the per-repo sections and rewinds cover
  them. `WorldThreadHooks.checkouts` lists them from the daemon's `status` for
  `CheckpointService.repositoryScopesIfReadable`, each at `<root>/<dir>` and named by its world
  path, such as `/home/haukeschnau/Schnau/git.schnau.dev/schnau/hopwatch`, which is the same on
  every Linux host. They stay out of `WorkspaceFolders.forThread`, because a new folder there
  restarts Claude's process on the next turn. T3 asks the daemon for a `brief` status here: the
  full one reads every branch of each repo's mirror and takes seconds.
  - Their checkpoints are Git refs although worldfs colocates jj: `CheckpointStore` uses the Git
    driver inside worlds. An idle close deletes the checkout and its `.jj`, and a new jj repo
    can't resolve the commits the old one recorded. Refs in the mirror outlive the checkout. Turn
    diffs read them through `<baseDir>/worlds/.mirrors/<world>/<repo>`, a folder whose `.git`
    names the mirror (`checkpointCwd`, in `CheckpointDiffQuery`), also while the checkout is
    open, so an idle close between a diff's two reads loses nothing.
  - A repo checked out during a run had no folder when the run began, so it has no baseline.
    At the turn's end, before the capture, `turnEnded` writes one at the commit worldfs checked
    out (`version`) for each repo whose `checkedOutAt` comes after the run was requested. After an
    idle close, `version` is the HEAD the checkout closed at.
  - jj's turn hooks reach the checkouts too. The thread world's root is the world repo, which
    has no jj, so `world/worldTurnHooks.ts` wraps `VcsTurnHooks`: a turn's start and seal there
    also start and seal each checkout. Every checkout keeps one jj change per turn, with the
    `T3-Thread` and `T3-Turn` trailers, as a jj project does. A repo checked out during a run gets
    the seal but no start, so that turn leaves the agent's own jj commits there untagged.
    After a rewind restores the checkouts with Git, `rewound` abandons the thread's jj changes
    from the undone turns in each (`jj abandon --restore-descendants`, keeping the restored
    files), so the next turn's seal holds only that turn's files. A change a remote has stays.
  - Before a rewind, `prepareRewind` checks out again each repo that a later run changed and
    worldfs has closed since. It calls the daemon's `checkout` as the host with the thread's key.
    A refused checkout refuses the rewind with the daemon's reason.
  - Teardown asks the daemon which repos the thread world touched before `agent-exec retire`,
    since the daemon forgets them then. Once retire succeeds, it deletes its threads' checkpoint
    refs from those repos' mirrors, found through the world's catalog. A refused retire keeps
    them: the thread world stays and can still rewind.
- **Pull requests of checkouts.** A world project tracks no folders, so upstream finds no
  repository to link a thread's pull requests from or to read them through. When a thread's own
  events refresh its links, `ThreadPullRequestService` asks `WorldThreadHooks.checkoutBranches`
  for each open checkout's branches: the bookmarks on the nearest change between the trunk and
  `@` that has any, or Git's branch without jj. It links an open pull request of each, once, as
  it does a tracked repository's. A read of a repository no project has exactly goes, for a world
  project, through `repositoryFolder`: the world's mirror anchor of that repository, which every
  thread's checkout of it shares, also once the checkout is closed (`worldRoute` in
  `PullRequestService`). It comes before another project's checkout on the same host. The
  detail's `workspaceRoot` stays the world project's root (`actionRoot`), so a checkout started
  from it never lands in the mirror. `PullRequestRef` names a project, not a thread, so a read
  can't pick one thread's checkout.
- **Teardown (decision 2).** Every 10 minutes the sweep looks at each thread world. It runs
  `agent-exec retire --remove-checkout` only when its threads are settled, archived or deleted and
  quiet for 6 hours (past a provider session's longest pin), the daemon answers and reports no
  repo `lostOnTeardown`, and no file lies outside the repos (`world/worldTeardown.ts`). It reads the
  threads again and retires under the workspace lease turn startup takes, so no thread resumes in
  between. agent-exec asks the daemon again and keeps everything on a refusal. Explicit deletion
  goes through `ManagedWorkspaces.removeWorktree`, which retires the same way. An unregistered
  thread world goes only by removing empty directories, so any file keeps it.
- **Private state.** Teardown keeps the thread world's home layer for a thread that resumes. Each
  sweep reads every thread's `worktreePath`, deleted ones included. A root gone from disk that
  agent-exec still keeps state for (`rootsWithPrivateState`), whose threads that aren't deleted are
  settled or archived and were quiet for three days (`SETTLED_STATE_KEPT_MS`, the wait after which
  the shelf packs a world), or which only deleted threads name, loses its state: `rootsToForget` and
  `stateExpired` in `world/worldTeardown.ts`. Each root goes to `agent-exec forget-state` on its
  own, under the removal reservation turn startup waits for, after every thread is read again, since
  a side chat names its parent's root without a turn. A thread that resumes later starts a fresh
  provider session from T3's summary handoff, and a file it wrote to its home that nobody kept on
  the host is gone; `forget-state` waits for a `home-keep` already copying one. Until 2026-12-11 the
  state stayed while any settled thread named the root, and those home layers, mostly `/tmp` and
  `~/.cache`, held 30 GB across four hosts. Roots are matched by path, not settings.
  Only thread worlds are covered. A separate project keeps its state on purpose, so re-adding
  its root resumes it, and an isolated workspace whose retire failed still has the registration
  that keeps it.
- **Capsules ([#301](https://git.schnau.dev/schnau/t3code/issues/301)).** `agent-exec
  capsule-export` stops a thread world and packs its world repo clone, home layer and `/tmp` next
  to worldfs's export of its checkouts, and `capsule-import` unpacks that at the same root, here
  or on another host. Once the thread runs from the capsule, `retire --remove-checkout --moved`
  removes the old copy, home layer included.
- **Sandbox (Hauke's decision of 2026-12-01, t3code#191).** A thread world is an overlay on the
  host, not a clean room, and no security boundary: the host's `/etc`, home, `/srv/agent-share`,
  processes and user service manager, with only the colliding parts the thread's own: its world
  checkouts, `/tmp`, a network namespace, and a home layer for writes. The home layer is unionfs
  over the live home (`native/agent-exec/home_layer.py` says why not overlayfs); the old private
  home is its upper, so resumed threads keep their sessions. pasta forwards every port the thread
  listens on to the thread's own host address in 127.64.0.0/10 (`network.address` in the
  registration, `address` in the status), so threads can serve one port at once; agent-service
  adds its forward with pesto. Everything a thread runs sits in its slice
  `app-t3code-agents-t<key>.slice`: the provider scope (`AgentScope.wrap`'s `slice`, named with the server's
  key so a restarted server stops what a killed one left), each command's scope
  (the user manager's socket is bound into the thread's runtime directory), its dev servers, and
  the home union, pasta and namespace holder. Placement sizes a new agent by the 75th percentile
  of the threads' slice peaks (`threadPeakBytes`).
- **Home changes.** What a thread world's agent writes in `~` stays in the thread's own layer
  until someone keeps it. The status lists those files with the thread slice's usage and the
  loopback address where the host reaches its servers. `world.keepHomeFile` (`terminal:operate`,
  `world/WorldHomeFiles.ts`) and `t3_worktree_keep_home_file` copy one into the host's home and
  refresh the thread's status. The tool refuses a caller in a world, so no sandboxed agent
  moves its own writes, or a child thread's, past the layer.
- **No world, no host.** A provider session whose cwd is a world's project root, as for a thread
  whose world could not be created, is refused instead of running on the host.

## Clients

Hauke picks between two worlds and nothing else (fu-c318c751), so the thread lists are organized
around them:

- **One project per world.** Each machine keeps its own world project; project grouping keys
  them by `world`, so they are one project on every client.
- **Filing.** Every project belongs to a world or to none (`fileProjectsIntoWorlds` in
  client-runtime `state/worlds.ts`): a world project to its world, and an older per-repo or
  umbrella project to the world whose `path` holds it (the innermost, when world paths nest),
  else to the world whose catalog holds its repository's namespace (`git.buildlinx.io/buildlinx`,
  `github.com/haukeschnau`). The `path` is the one the project's own server declares; only a
  server that declares no worlds, such as dev-hauke before its update, uses another's. Each server reads its worlds' namespaces from the
  worldfs catalogs (`world/worldCatalog.ts`) and sends them in its config, so filing doesn't
  depend on which threads a client has loaded; a namespace two worlds hold files nothing, and a
  catalog change reaches clients when they reconnect. Scratch threads and everything else are
  outside worlds. Older projects keep running next to the worlds until Hauke switches.
- **Lenses.** A world scope key (`worldScopeKey`) stands for every project filed under a world.
  Web's sidebar shows the worlds as a segmented control under search, each with its needs-you
  count; pressing one scopes the inbox, search, drafts and new threads like a chosen project
  would. Mobile shows the worlds as pills (iOS) or filter
  entries (Android) that set the same key as the list's project filter. A repository's
  clones can sit in different worlds, so a lens admits a whole repository group and then keeps
  only the clones filed under it; route reveal sees the same narrowed projects. Opening a thread
  outside the lens turns the lens into its projects plus the thread's own, as upstream adds the
  project to a project filter, so no lens stays pressed. While a lens is pressed, web hides
  upstream's button that names the project filter and clears it, since the lens does both.
- **New threads.** Web has this only on `redesign`, whose new-thread screen `main` lacks; on `main`
  its New button and shortcut open a world only under that world's lens. The new-thread screen's heading names every world with an open project, and one
  press moves the draft there with its text. A draft in a single project or in none shows that as
  one more selected choice. New and its shortcut open that screen without a project picker, in the
  list's world filter, else the project the list is filtered to, else the last world: the one of
  the newest thread the user started in a world project (`creationSource` web or mobile, since
  placement creates a user's thread on another machine as `createdBy: agent`). It is read from the
  synced thread shells, so every client agrees, and neither viewing another project's thread nor the
  list's machine filter changes it. The shortcut on an open draft moves it to the next world; the
  button never does. A triage draft is offered no world, since it links files on the machine that
  prepared it. A `•••` menu holds the rest: no project, all projects, the machine and, where the world's mode is `task`,
  joining a running Task World. A world's draft shows its machine and Task World on the screen only
  when they aren't the default. client-runtime `state/worlds.ts` owns these rules (`newThreadWorlds`,
  `resolveNewThreadTarget`, `nextNewThreadWorld`, `namesNewThreadMachine`), and placement picks the
  machine after them. Without a world project every client works as upstream does. Shares, prompt
  links, thread groups and New thread on a branch keep their own targets, and mobile's **Use last
  project** turned off still opens the picker.
- **Rows.** A world thread's card names the repos it checked out instead of its project, with a
  dot on one that holds work no remote has; every thread card filed under a world gets the
  world's color down its edge, dashed (fainter on mobile) for an older project, while settled
  rows stay plain on both clients. The web card names the
  machine only when it isn't the server the client is connected to.
- Web: `ThreadWorldPanel` in the thread details card; the Version Control row hides for world
  projects and thread worlds, whose roots are no repository.
- Mobile: the thread header's git menu becomes a World menu for a thread world.
- Both show the thread's usage, server address and home changes, with Keep on host on added
  and changed files for a connection that may run terminals.
- Both offer no workspace choice for a world project (`managedWorkspacesForProject` returns null,
  and the composers' `canChooseWorkspace` is false).

## Upstream touch points

- contracts: `world.ts` (fork-only), `world` on project shells, `project.created` and VCS local
  status, `worlds` in settings and the patch, `world` on `WorktreeMcpStatusResult`,
  `worldRepos` on threads and `thread.metadata.update`, `world.keepHomeFile` in `rpc.ts`'s
  `ForkWsRpcGroup` and `clientRpcPermissions.ts`.
- server: `orchestration-v2/ThreadLaunchService.ts` (one normalization),
  `orchestration-v2/CheckpointCaptureService.ts` (one `turnEnded` after the jj seal),
  `orchestration-v2/CheckpointService.ts` (checkouts in `repositoryScopesIfReadable`, and the
  scope name and ref prefix exported), `checkpointing/CheckpointStore.ts` (the Git driver inside
  worlds), `checkpointing/CheckpointDiffQuery.ts` (`checkpointCwd`),
  `orchestration-v2/ThreadPullRequestService.ts` (checkout branches next to tracked repositories),
  `pullRequest/PullRequestService.ts` (`worldRoute`, and an `extra` list for
  `readWorkspaceProjects`), `orchestration-v2/CheckpointRollbackService.ts` (`prepareRewind`, and a world thread's
  repositories restored), `ProviderSessionManager.ts`
  (one `ensure` before the workspace check), `Adapters/ClaudeAdapter.ts` (the PreToolUse
  matcher), `vcs/VcsStatusBroadcaster.ts`, `ProjectStore.ts`, `ProjectCommands.ts`,
  `ProjectService.ts`, `workspace/WorkspaceFolders.ts` and `workspace/TaskFolders.ts` (the
  project's `world` reaches discovery), `mcp/WorktreeMcpService.ts`, `server.ts`, and a `deleted` option on
  `orchestration-v2/ProjectionStore.ts`'s `getThreadWorktreePaths` (deleted threads' roots),
  `mcp/toolkits/worktree/*`, `observability/RpcInstrumentation.ts` and the MCP budget in
  `provider/agentContextBudget.json`.
- server `orchestration-v2/WorldRepoSync.ts` (fork-only) and its line in `runtimeLayer.ts`;
  `ThreadManagementService.ts` strips the server-only field from client commands; `ws.ts` sends
  `worldNamespaces` in the server config (contracts `server.ts`) and serves `world.keepHomeFile`.
- web `ThreadDetailsPanel.tsx`, `ChatView.tsx`, `Sidebar.tsx` (the scope expansion, the lens
  row, a row's world props, the New button), `shortcuts/chatRouteCommands.ts` (`chat.new`),
  `chat/DraftHeroHeadline.tsx` (the heading's worlds; its moves went to `useDraftProjectMoves.ts`),
  `BranchToolbar.tsx` (`NewThreadControls` at the strip's start, the machine menu's items split
  out), `lib/moveDraftToProject.ts` (`moveOpenDraftToProject`),
  `sidebar/SidebarThreadRow.tsx` (first line, stripe, machine); mobile `ThreadGitControls.tsx`,
  `new-task-flow-provider.tsx`, `NewTaskDraftScreen.tsx` (hero,
  controls, the New command), `HomeScreen.tsx`, `HomeRouteScreen.tsx`,
  `ThreadNavigationSidebar.tsx`, `thread-list-items.tsx`, `AdaptiveWorkspaceLayout.tsx` (New),
  `homeThreadList.ts` and every caller of `resolveHomeProjectFilterScope`; mobile-nitro
  `NewChatScreen.tsx`, `state/newChat.ts` (`beginNewThread`, `moveNewChatToProject`),
  `state/newThreadProject.ts`, `state/threadOutbox.ts` and `state/composerDrafts.ts` (the joined
  Task World), `HardwareKeyboardCommandProvider.tsx`, `rootNavigation.ts` and `routes.ts`;
  client-runtime `state/workspaces.ts`, `state/models.ts`,
  `state/projectGrouping.ts` (one key), `state/vcs.ts` (the keep command), and the keep tool's
  rows in `t3ToolSummary.ts`, `work-log/presentation.ts`, `work-log/t3ToolSentences.ts` and
  shared `t3McpToolPresentation*.ts`.

## What this does not replace yet

The BuildlinX and Schnau worlds run next to `~/Buildlinx` and the other umbrella projects until
Hauke switches (decision 5), and nothing has moved to worlds yet. [worldfs](worldfs.md) lists
what goes once the switch is done.

## Removal

Remove this with [worldfs](worldfs.md): when upstream ships lazy multi-repository workspaces, or
when fleet worlds are retired.

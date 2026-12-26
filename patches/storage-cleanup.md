# Storage cleanup of managed workspaces and settled threads

Upstream's storage cleanup (`apps/server/src/storageCleanup.ts`) removes Git worktrees in the
worktree folders and the folders of No project threads. The fork's managed workspaces
(`workspaces.md`) live in `<baseDir>/workspaces`, which upstream never looks at, and upstream counts
a deleted thread without a branch only when its folder is a No project scratch folder. On srv-2
that left about 100 jj workspaces of 3 to 9 GB each, most of them for settled threads.

## Behavior

- A jj workspace in `<baseDir>/workspaces/<project>/<name>` follows the worktree rules of its
  project: inactive days, settled days, deletion, merge and unchanged. Merge means every pull
  request linked to its threads is closed and at least one merged, from T3's own pull request
  snapshots, since a jj workspace has no branch to look up. Unchanged means no non-empty change in
  `trunk()..@` once its thread is settled or archived.
- Before removal, and again under the workspace lease, cleanup snapshots the working copy with a
  plain `jj status`. It keeps the workspace when jj could not snapshot, when jj left files out of
  `@` (over `snapshot.max-new-file-size`, or outside `snapshot.auto-track`), or when a non-empty
  change reachable from `@` is on no remote bookmark or remote tag. The upstream checks still
  apply: running or queued work, live terminals and provider sessions anywhere in the workspace,
  a project checkout inside it, nested Git repositories, and other threads working in another
  folder of the same workspace. Remote bookmarks are read as of the last fetch; cleanup never
  fetches.
- **Any local files** also keeps a workspace with ignored files other than `node_modules`. jj can
  not list ignored files, so a workspace without a colocated Git repository stays under that rule.
  The other two keep rules behave alike for jj, since the snapshot turns untracked files into
  changes of `@`.
- Removal runs `jj workspace forget` and deletes the folder. When a live thread may still resume
  there, cleanup first writes the workspace's name and the commits of `@` (its parents while `@` is
  empty) to `<stateDir>/removed-jj-workspaces/`. Turn start's missing-worktree restore recreates
  the workspace from that record with `jj workspace add` and runs the project's setup, as it does
  for a removed Git worktree. The recreated workspace's jj name carries a hash of its path, since
  the old name may belong to another project's workspace by then, and concurrent restores of
  other paths must not pick the same one. A restore that jj did not register keeps its record.
  Records whose workspace no remaining thread names are dropped at each sweep. While any thread
  names a folder inside a workspace, new workspaces never take that workspace's path.
- Colocated workspaces also stay while Git holds a staged edit or a paused rebase, merge,
  cherry-pick or revert, and an agent-exec fork stays while its repository has a Git stash.
- An agent-exec fork (an isolated workspace with its own jj repository) is removed only once its
  thread is deleted, with `agent-exec retire --remove-checkout`, and only when no non-empty change
  in its whole repository is missing from a remote bookmark or tag. Nothing recreates a fork for a
  thread that resumes.
- Isolated workspaces of plain directories have no history that shows what a remote holds, so
  cleanup keeps them and says so.
- A deleted No project thread's folder is removed under **Delete worktrees with deleted threads**,
  with the same checks as an inactive one: under the default keep rule only a folder holding
  nothing but `node_modules` goes.

## Removal when a thread settles

Upstream removes a settled thread's worktree only after a set number of days, whatever its commits,
since `git worktree remove` keeps the branch. Agents in this fork make many jj workspaces, and each
stale copy carries an AGENTS.md that misleads the next agent to open it. So the `worktreeOnSettle`
rule removes a thread's workspace as soon as it settles once nothing would be lost. Upstream keeps
every cleanup rule off by default; this one is on, and contracts' `settings.test.ts` says so. A
sweep the rule does not cover skips a workspace when no other rule is on, rather than reporting it
kept.

- A `thread.settled` event queues the thread. About a minute later, after the settle-script grace,
  cleanup checks that thread's workspace alone under this rule only; the retention rules wait for
  the next sweep, so a settlement never removes anything this rule would keep. A provider
  session stopping and each hourly sweep check the queued threads again, so a workspace kept only
  until something stops goes once it has. The queue lives in memory; after a restart, those threads
  wait for **Delete now** or the other rules.
- It removes only workspaces T3 created: jj workspaces under `<baseDir>/workspaces` and Git
  worktrees in the managed worktree folders. A jj workspace goes when the inspection above finds no
  change missing from a remote. A Git worktree goes when its commit is on a remote-tracking ref or
  in the default branch (the project's branch when there is no remote), and never with uncommitted
  changes, even under **Edited tracked files**.
  Scratch folders and task folders have no history that says what landed, so the rule leaves them
  to the others. Every other keep rule still applies: running work, live sessions and terminals,
  shared workspaces and project checkouts inside them. A subagent or side chat in the same
  workspace that has not settled keeps it until it settles too.
- The decision is a `system_notice` on the thread's latest run, one per run
  (`runSignalTurnItem(runId, "workspace-cleanup")`), so a later decision replaces it. Kept or failed
  is a warning; removed is info. A keep that waits on something that ends by itself, such as an open
  session, says "for now", and the thread is checked again when that ends. Writing a notice updates
  the thread, which restarts the settle grace, so each "for now" notice also schedules a check after
  the grace. A keep that waits only for that grace writes no notice, so notices never feed it.
- Upstream deletes reinstallable folders (`node_modules`, tagged caches) from a due worktree it keeps
  for local changes. A worktree that only this rule made due keeps them, since its thread settled
  moments ago; the retention rules free them later.
- Automatic sweeps apply the rule only to queued threads. **Delete now** applies it to every settled
  thread and notes each removal in its thread, but not each keep, which would write into every old
  thread. That keeps the first deploy of the rule from sweeping away the workspaces of every thread
  settled before it, and leaves that to someone who previewed it.

## Preview

`server.runStorageCleanup` with `dryRun: true`, the web **Preview** button next to **Delete now**,
and `t3 storage cleanup --dry-run` run the same pass as **Delete now** but stop before each
removal, of a workspace or an expired capture or log, and report it as `removed` in a report marked
`dryRun`. They skip what changes anything else: checkpoint refs, leftover Git metadata, branch
reconciliation, the removed-workspace records, and the latest-report broadcast. jj still snapshots
each working copy, as any jj command does, and Git still fetches the default branch, so a preview
needs the same `settings:write` scope as **Delete now**. A preview reports task folders as kept,
since their checkouts are only inspected while they are removed, and names the reinstallable folders
it would delete from a kept worktree. A worktree whose removal stopped halfway shows as kept, since
only a real run restores it first. `t3 storage cleanup` without the
flag runs **Delete now**.

## Upstream hooks

- `storageCleanup.ts`: the settle rule (`WorktreePass`, `pendingSettlements`, `finishSettlements`,
  `noteSettleOutcome`), the preview (`preview`, `removedInPreview`, and `cleanFiles`'s `dryRun`),
  and the worker's request kinds.
- contracts `settings.ts` (`worktreeOnSettle`, `StorageCleanupReport.dryRun`), `rpc.ts` (the
  `dryRun` payload), `environment.ts` (the `worktreeOnSettle` capability), `environmentHttp.ts` and
  `status/http.ts` (`POST /api/server/storage-cleanup`), fork-owned `cli/storage.ts`, and web
  `StorageSettings.tsx` (the rule's switch and **Preview**). shared `projectSettings.ts` and
  `serverSettings.ts` carry the rule through project overrides.
- `storageCleanup.ts`: upstream's deleted-thread filter also admits a thread without a branch
  whose folder is a managed workspace; `managedWorkspaceRoot`, for any thread whose folder is in
  `<baseDir>/workspaces`, branch or not, and the managed-workspace block
  before the task-folder block; `measureWorktree`'s `"jj"` mode, which treats the workspace's own `.git` and `.jj` as part
  of it; `ignoredFilesReason`, split out of `localChangesReason`; the layer provides
  `ProcessRunner` for jj and agent-exec.
- `workspace/restoreMissingWorktree.ts`: `recreateJjWorkspace` before anything else, since a jj
  workspace thread names a branch once its bookmark is pushed. `WorktreeRecreateError.branch` is optional for it. The spawner is read
  with `Effect.serviceOption`, so the layer keeps upstream's requirements.
- Fork-owned: `workspace/JjWorkspaces.ts` (`inspectJjWorkspace`, `jjWorkspaceName`, `revisions` on
  `createJjWorkspace`, whose failure cleanup forgets only a workspace registered at its
  destination), `workspace/removedJjWorkspaces.ts`, and `ManagedWorkspaces.referencedPaths`, which
  reserves the workspace of every folder a thread names.

## Not carried over

- Workspaces no thread names are not reported as orphans, unlike folders in the worktree folders.
- Placement clones (`fleet-placement.md`) are not cleaned up yet.
- Checkouts agents make by hand with `jj workspace add` or `git worktree add` are not T3's, so no
  rule removes them.

## Removal

Drop the workspace parts with `workspaces.md`, once upstream creates and cleans up jj workspaces.
Drop the deleted No project folder change once upstream's deletion cleanup covers those folders.

## Verification

`storageCleanup.test.ts` "managed workspaces" (with "when a thread settles") and "settle rule for
Git worktrees", and `workspace/restoreMissingWorktree.test.ts`.

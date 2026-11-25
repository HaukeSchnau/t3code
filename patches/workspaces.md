# Workspaces

Upstream creates new workspaces as Git worktrees, and as task folders for plain folders that
track Git folders. This fork also creates them for jj repositories, as jj workspaces on the host.
Upstream would run `git worktree add` inside a colocated jj repository. Isolated workspaces that
earlier versions created keep their agent-exec registrations
([separate project environments](separate-project-environments.md)), so their threads resume
inside them and deletion retires them.

Git projects and plain folders follow upstream on every host and client: upstream's run-context
and env-mode selectors (including the previous worktree), the "Select a base branch" guard, and
upstream's worktree and task-folder creation for new threads, MCP launches and handoffs. A plain
folder with nothing to check out gets upstream's answer: the composer offers no new worktree
there, and `checkWorktreeBase` refuses a `worktree` launch as not a Git repository.

## Model

A workspace is a directory bound to threads through `worktreePath`, exactly like an upstream
worktree. Several threads share one through `existing_worktree`. There is no workspace table and
no migration. The kind and the jj workspace name are read back from the directory, and an
isolated workspace from its agent-exec registration, when they are needed. Migration 35's
`projection_thread_workspace_roots` stays only so new names never reuse a path an old workspace
held.

The server picks the backend from the project and the launch (`workspace/ManagedWorkspaces.ts`):

1. Upstream's path (`git`) when the nearest repository marker is `.git` or there is none, on
   every host. A plain directory gets upstream's task folder when upstream's planner (`TaskFolders.plan`)
   returns a plan for it, which it does when the folder tracks Git folders or has a
   `worktreeLayout` command. Without a plan, a `workspace` launch, which only older clients send
   for plain folders, fails in preparation with the reason upstream gives a `worktree` launch.
   The launch's `repositories` choice goes to the planner, which fails the launch when it refuses
   that choice. `ManagedWorkspaces.launchBackendFor` makes this decision for launches, their
   preflight and `t3_worktree_handoff`, so they apply the same rules. It returns the plan it read,
   and each phase works from that one plan. The preflight and the background preparation are
   separate phases with separate plans, so if the last tracked repository disappears between
   them, the preflight can pass a task folder that preparation then fails to create. Neither
   phase ever mixes two plans. A jj project's tracked folders do not change its backend.
2. A jj workspace (`jj workspace add`, shared store) when the marker is `.jj`. Colocated
   repositories count as jj and get colocated workspaces (`--colocate`), so jj creates the Git
   worktree; T3 never runs `git worktree` there. A separate project's new workspaces are host
   workspaces too; only its own threads run in its registration.

Deleting an isolated workspace runs `agent-exec retire --remove-checkout`, which also removes the
workspace's private home and state.

Managed workspaces live under `<baseDir>/workspaces/<project>/<name>`, the same layout as before
the v2 merge, so threads imported from v1 keep working and their workspaces appear in the pickers.
The name comes once from a generated title (five seconds at most), else the launch title, else
`task-<id>`. Only a live collision adds a suffix, counting existing directories, paths any thread
still names, and jj workspace names. Names never follow later title changes.

Settlement and archiving hide a workspace in the pickers and never merge files. Settling removes
the workspace once a remote has its work (`storage-cleanup.md`). Explicit deletion through `vcs.removeWorktree` refuses while an unarchived, unsettled thread or a
running thread uses the directory. Storage cleanup removes jj workspaces under the worktree rules
once a remote has their work, and recreates one for a thread that resumes (`storage-cleanup.md`). Cancelling a launch during
preparation removes the workspace it just created, matching upstream's "Work locally" retry.

Setup scripts run in the workspace terminal as upstream does. Inside an isolated workspace,
`T3CODE_PROJECT_ROOT` and `T3CODE_WORKTREE_PATH` name the workspace's visible root, because the
source checkout is not mounted there.

Upstream's `checkpoint.rollback` with `restoreFiles: false` accepts `missing` and `error`
checkpoints, so "Edit from here" rewinds the conversation in folders without Git. Upstream's web client now offers
that rewind and decides when "Revert files too" applies (`findRevertCheckpoint`,
`rewindFileRestore`). Upstream offers file restore only in a worktree; the revert dialog in
`chat/ChatOverlayHosts.tsx` also offers it in a jj working copy (`jjWorkingCopy`), which jj
workspaces get through thread-scoped file restore in the jj driver (see `jujutsu.md`).

## Contract

- `OrchestrationV2ThreadLaunchWorkspaceStrategy` and the `workspaceStrategy` union of
  `OrchestrationV2ThreadLaunchInput`, which upstream builds separately, gain `{ type: "workspace",
  baseRef?, startFromOrigin? }` (`packages/contracts/src/workspace.ts`). Decoding drops the `isolated` and
  `profile` that older clients and saved launches may carry, and mobile ignores them in queued
  messages, so such a launch gets a plain workspace, or in a plain folder without a task folder
  the same refusal as any `workspace` launch there. The server also routes a plain `worktree` launch on a jj project to a jj workspace, so upstream clients and agents never
  create Git worktrees there. A `workspace` launch on a Git project becomes
  upstream's `worktree` launch from the given or current branch. On a plain folder that gets a
  task folder it starts from `HEAD`, so each repository starts from its own default branch.
- `ExecutionEnvironmentCapabilities.managedWorkspaces` tells clients to offer managed workspaces.
  Its `isolated` is always false; clients built before isolation went away require the field. The
  capability is per server; clients apply
  it per project through `managedWorkspacesForProject` (client-runtime `state/workspaces.ts`),
  which offers them only once the status confirms a jj checkout (`kind: "jj"`). Until then, and
  for Git projects and plain folders, clients use upstream's flow and its base-branch guard.
- Scheduled task forms on web and mobile have no managed workspace choice. They show a saved
  `workspace` strategy as a new worktree and save it back unchanged unless the user changes the
  workspace fields. A changed base keeps the strategy's type. The mapping is fork-owned client-runtime `scheduledTaskWorkspace.ts`.

## Upstream hooks

- `orchestration-v2/ThreadLaunchService.ts`: the internal strategy type includes `workspace`, and
  `PreparationInput` carries the launch `title` for the workspace name (a retried preparation uses
  the thread's title). `prepareInBackground` resolves the strategy, tracks a `workspace` like a
  worktree, creates the managed workspace in its own block, and discards it when a cancelled or
  failed preparation abandons it. `schedulePreparation` races a `workspace` preparation against
  run cancellation, as it does for worktrees, and holds the thread's workspace for both.
  `checkWorktreeBase` asks `launchBackendFor` before upstream's Git checks, so a `worktree` request
  that gets a managed workspace is not refused as "not a Git repository". Upstream's
  `resolveClientWorkspaceStrategy` runs a client's `worktree` request in a folder without Git at
  the project root when the folder has no task folder plan; it asks `launchBackendFor` too, so a
  jj project or thread world keeps the request and gets its managed workspace.
  Upstream's `scheduledTasks/ScheduledTaskService.ts` resolves a `worktree` task in a folder
  without Git through it on save and when the task fires, so a task in a jj project keeps its
  strategy without fork code there.
- shared `orchestrationV2ThreadError.ts`: `preparesWorktree` treats an unfinished `workspace`
  preparation like a worktree's. The orchestrator's queue holds and the side-chat guard on server,
  web and mobile use it, so neither queued messages nor side chats start in the project checkout.
  Restart recovery uses it to leave a cut preparation interrupted, which offers Retry.
  Test: "Fork: Side Chats and Workspace Setup" in `apps/server/stories/ThreadFork.story.ts`.
- `ws.ts`: `vcs.removeWorktree` goes through `ManagedWorkspaces.removeWorktree`.
- `server.ts`: provides the layer. `environment/ServerEnvironment.ts`: advertises the capability.
- `project/ProjectSetupScriptRunner.ts`: visible setup paths.
- `mcp/WorktreeMcpService.ts`: `t3_worktree_handoff` delegates to `mcp/ManagedWorkspaceHandoff.ts`
  when `launchBackendFor` picks a managed backend, with the run that upstream resumes when the
  handoff names no `continuationPrompt`. `t3_thread_launch` takes the new strategy through the schema. The
  `workspace` sentences in `mcp/toolkits/project/tools.ts` and `mcp/toolkits/worktree/tools.ts`
  describe it to agents.
- `packages/provider-core/src/server/orchestrationInstructions.ts`: one sentence in the
  `t3_thread_launch` bullet points agents in jj repositories at `{"type":"workspace"}`.
- `jj/JjTurnHooks.ts`: a fork gets its own jj workspace unless its source is an isolated one.
- client-runtime `operations/commands.ts`: `bootstrap.prepareWorkspace`. Its conversation-only
  revert check is upstream's since #18379. `state/workspaces.ts` is fork-owned.
- web `ChatView.tsx` computes the per-project capability once and passes it to `BranchToolbar`
  and `useComposerSend`; mobile `new-task-flow-provider.tsx` exposes it as
  `flow.managedWorkspaces`. In the composer, `ManagedWorkspaceSelector` takes the place of
  upstream's workspace menu. Once a thread starts, the composer shows its workspace only in the
  details card, so `BranchToolbar`'s panel keeps the workspace row (`namesWorkspace`) for a thread
  in a workspace folder without Git.
- web `BranchToolbar.tsx`, `ChatView.tsx`, `ChatView.logic.ts` (`planComposerTurn` returns
  `shouldCreateWorktree`), `chat/useComposerSend.ts` (the `prepareWorkspace` bootstrap),
  `settings/scheduledTasksSettings.logic.ts`, `settings/ScheduledTasksSettings.tsx`; fork-owned `ManagedWorkspaceSelector.tsx` and
  `lib/managedWorkspaces.ts`.
- mobile `Stack.tsx` (the `NewTaskWorkspace` root route), `layout/workspace-overlay-routes.ts`,
  `NewTaskDraftScreen.tsx`, `new-task-flow-provider.tsx`,
  `NewTaskContextPickerScreens.tsx` (exports `PickerSurface` and `ToggleRow`),
  `lib/projectThreadStartTurn.ts`, `state/thread-outbox-model.ts`, `state/threadOutboxDelivery.ts`,
  `settings/scheduledTaskDraft.ts`, `settings/SettingsScheduledTasksRouteScreen.tsx`; fork-owned `NewTaskWorkspacePickerRouteScreen.tsx` and
  `managed-workspaces.ts`.
- The `ThreadLaunchService` test fixture provides a `ManagedWorkspaces` stub that routes like a Git
  project; the `WorktreeMcpService` harness provides a mock layer.

## Not carried over

- The CLI flags `--workspace-profile` and `--workspace ID`. Upstream's `t3 thread start` has only
  `--worktree`, which the server turns into a managed workspace where it would for an agent.
- jj workspaces no thread ever used are not listed in the pickers.
- New isolated workspaces (`isolated: true`, Familiar and Minimal profiles) and copies of plain
  directories. `delegate_task`'s `isolation: "worktree"` names a Git checkout, not a clean room.
- Multi-model sends always request Git worktrees, as upstream. On jj projects the server routes
  them into managed workspaces.
- Upstream's retried preparation reuses a Git worktree the first attempt recorded. A managed
  workspace has no branch, so a retry after its workspace was recorded creates a new one and
  leaves the first in place.

## Removal

Drop this patch when upstream creates workspaces for jj repositories and the last isolated
workspace is retired.

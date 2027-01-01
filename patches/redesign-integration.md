# Redesign integration bookmark

## What it is

`redesign` is a bookmark on origin that runs Maria's in-progress redesign of the web UI with every
fork feature. The redesign is a stack of six open upstream pull requests (pingdotgg/t3code
#28839 to #28845, branches `maria/redesign/1-primitives-shell` to `maria/redesign/6-workspace-panes`).
Layer 6 replaces the right panel with split workspace panes whose tabs hold chats, files,
terminals, pull requests and the browser.

The stack is force-pushed often, so its commits never enter fork `main`. The bookmark is rebuilt
instead. Production deploys it (`defaultBranch` in `.calder/ci.ts` and infra's
`hosts/srv-2/calder.nix`), and fork work lands on it first, then gets backported to `main`
(AGENTS.md "Fork maintenance"). Forgejo's default branch is `redesign`, so fresh clones start
there. A clone made before that switch keeps `main` until it runs
`git remote set-head origin redesign` and `jj config set --repo 'revset-aliases."trunk()"' redesign@origin`;
T3's jj stack view and the base of the pull requests it opens follow `trunk()`.

## Shape

From the bottom:

1. **The merge** (`merge: run Maria's redesign stack ...`): fork `main` and the head of layer 6,
   with conflict resolutions only. Keeping it to resolutions lets jj carry them through a rebase.
2. **The reconcile commit** (`fix(web): reconcile fork main with the redesign stack`): fixes that
   are not conflict resolutions. Upstream main is ahead of the stack's base, so it may delete
   helpers the stack still uses or change tests the stack no longer fits; fork code moves to
   renamed redesign APIs.
3. **One port commit per fork feature**, which moves that feature's UI onto the redesign.
4. **The catalog commit**, the output of `gt generate` in `apps/web`.
5. **Fork work merged into `redesign`**, one squashed commit per pull request. A refresh drops each
   one whose backport `main` already has. What only fits the redesigned UI stays and is listed
   under [Redesign-only work](#redesign-only-work).

Resolution rules on top of [Fork workflow](fork-workflow.md): the redesign's structure, markup and
styling win; upstream main changes the stack lacks are carried into the redesign's code; fork
behavior that a patch doc describes survives. Fork UI lives in fork-owned components mounted from
upstream components with one-line insertions, so the next upstream rewrite costs a few one-line
conflicts. Fork UI follows the redesign's design-system lint (type roles, `surface-*` utilities,
`components/ui` variants). Fork files never go into `lint-ceilings.json`.

## Refreshing

When Maria's head hasn't moved since the last refresh, merge `main@origin` into the bookmark instead
of rebuilding it: `jj new redesign@origin main@origin`. The push is a fast-forward, so open pull
requests stay valid. Resolve against the last `main` commit whose work `redesign` already has as the
merge base; Git's own base predates the backports, so work on both sides collides with itself. Then
do steps 4 and 5, without the tag. Record the resolved tree as a commit (`jj st`, then `jj new`) before
you start a dev server or change a parent: a rewritten parent makes the workspace stale, and the next
jj command there, also one that T3's own server runs, writes jj's conflicted files over yours. The steps below rebuild the stack once her head has moved.

1. Fetch: `jj git fetch --remote origin`, then
   `git fetch upstream 'refs/heads/maria/redesign/*:refs/remotes/upstream/maria/redesign/*'`.
   Note the commit `redesign@origin` points at: the refresh rebuilds that head.
2. Copy the stack onto both new heads, in a workspace of its own:
   `jj duplicate <merge> <commits to keep> --onto main@origin --onto maria/redesign/6-workspace-panes@upstream`
   with `--config ui.conflict-marker-style=git`. Find the merge with
   `jj log -r 'description(glob:"merge: run Maria*") & ::redesign@origin'`, and keep each commit above
   it that `main` lacks. Rebasing the stack itself would also rewrite other workspaces' work built on
   `redesign`. jj carries the earlier resolutions, so only new collisions need work.
3. Resolve new conflicts in the merge first (resolutions only), then in the commits above it.
   When manifests changed, run `pnpm run fork:lockfile` and fold the lockfiles into the merge.
   A dropped backport can take its redesign styling with it. For each file those commits touched,
   compare what production adds to the old `main` with what the new head adds to the new one.
4. Merge conflicted catalogs key by key, never by taking one side, which loses translations. Then
   run `gt generate` in `apps/web` and `apps/mobile`, and fill entries that fell back to English
   from the old head, `main` and Maria's stack. New fork strings carry their English text in every
   locale.
5. Prove it the way a sync does (typecheck, `vp run check:changed`, the web suites, a dev server
   pass on seeded data). Tag the head you rebuilt
   (`git push origin <commit>:refs/tags/redesign-prev/<short commit>`), because redesign-only work
   exists nowhere else. Then move the bookmark and push it. `jj git push` refuses when origin moved
   since the fetch: then fetch, rebase every commit that landed after the rebuilt head onto the
   refreshed one, rerun the proof, and tag and push again.

An open pull request into `redesign` rebases only its own commits after a refresh:
`jj rebase -s <its first commit> -o redesign@origin`. T3's rebase-onto-trunk action would carry the
old merge and Maria's old stack along with them.

The upstream-sync skill refreshes the bookmark weekly, whenever it lacks `main@origin` or Maria's
current head.

## Where fork features sit in the redesign

- Artifact previews: an `artifact` surface tab rendered by `ThreadSurfaceTab.tsx`, titled in
  `layout/surfaceTabLabels.ts`, iconized in `SurfaceTabIcon.tsx`, dragged in `layout/layoutDrag.ts`.
- Thread-details hub limits: `chat/ThreadDetailsHubLimits.tsx`, mounted in `ThreadDetailsUsage.tsx`.
- Workspaces and worlds: `ManagedWorkspaceSelector` and `JjStackControl` in `BranchToolbar.tsx`
  and the details Workspace card; `ThreadWorldPanel` in `ThreadDetailsPanel.tsx`.
- jj commit trailers: `settings/JjCommitTrailerSettings.tsx`, after the merge method row.
- Follow-ups and Pages: still `/follow-ups` and `/pages` route pages, reached from the sidebar
  footer's icon row. Quoting a selection into a follow-up and inline replies are buttons in the
  redesigned selection toolbar (`followUps/QuoteFollowUpAction.tsx`,
  `InlineSelectionReplyButton` in `chat/AssistantInlineReplies.tsx`).
- Needs you: the sidebar shelf, the triage modal (`needsYou/TriagePage.tsx`) in the `app-panel`
  frame.
- Codex: the overload retry line in the redesign's error notice (`chat/ThreadErrorDetail.tsx`);
  optional questions in the request card (`chat/OptionalQuestionControls.tsx`); Pause in
  `StopGenerationSlot`.
- Durable outbox and peer sign-in: delivery and fan-out mount in `AppSidebarLayout.tsx`, because
  the redesign's workspace plane unmounts the chat layout's outlet while a thread is open. The
  outbox entries and network status are redesign tray notices.
- OIDC sign-in: `auth/OidcSignInButton.tsx` in the pairing page's button row.
- Fleet placement: `ThreadPlacementChip` follows the thread tab strip in `chat/ChatHeader.tsx`,
  and a thread waiting for room is a composer banner (`chat/placementWaitBanner.tsx`).
- Capsules: thread tabs, the header's title menu and the command palette get their items from
  `useThreadActionMenu`, and sidebar rows from `Sidebar.tsx`; both ask `state/continueElsewhere.ts`
  whether Continue on another machine opens the capsule dialog or upstream's handoff.
  `ThreadMoveChip` follows `ThreadPlacementChip` in `chat/ChatHeader.tsx`.

## Redesign-only work

Fork work merged into `redesign` with no backport in `main`, because it only fits the redesigned
UI. Each entry names its commit subject and why it can't go to `main`.

- `feat(clients): the Follow-ups tab sorts work by who moves it next` (#281): the web page's
  board, map, flow chart and Graph edges are built on the redesign's `Text`, `Meter`,
  `FloatingToolbar` and surface and type tokens, which `main` lacks. Its server, client-runtime
  and mobile parts went to `main` (#291), where the web page keeps its date-sorted list.
- `fix: redesign's CI passes after the 3 Dec refresh` (#323): Maria's limit tiles replace the
  projected bar, so its components have no caller here, while `main` still draws the bar. Its
  `antigravityUsageLimits.test.ts` fix reached `main` with the upstream sync that brought that test.
- `feat: new threads show both worlds, one tap or ⌘N to switch` (#523): the web part names the worlds
  in the redesign's new-thread screen and menu, while `main` still picks the project in a dropdown.
  The shared rules and both mobile clients went to `main` as its backport.
- `fix(web): switching threads no longer crashes the desktop window while agents work in background tabs`
  (#590): only the redesign keeps background tabs mounted under `content-visibility: hidden`. See
  [Size containers in hidden panes](size-containers-in-hidden-panes.md).

## Upstream changes the redesign replaces

A refresh keeps the redesign's file for these, so the next one need not port them again.

- Filled sidebar status icons and the blue Woke button (#55647): the redesign's sidebar row
  draws its own status icons and a Woke label with Dismiss, so `Icons.tsx` stays Maria's.
- Pull request rows say what each one waits on (#53307): Maria's `pullRequestRowStatus` orders
  the same states.
- A long branch name wraps in the commit dialog (#54801): the redesign's branch Select truncates
  it.
- The image gallery cancels unfinished downloads when it advances or closes (#54228): the
  redesign's thumbnail strip shows full previews of every image, so each one downloads anyway.
  Hauke chose to keep the previews; the gallery test checks thumbnail navigation instead.
- A silent dictation is a quiet "No speech heard" note (#56593): the redesign's one
  `ComposerSpeechButton` serves Settings, the composer and text fields and already shows silence
  quietly, so upstream's `ComposerSpeechControls` and `ComposerSpeechNotice` stay out.
- Compact model rows with a leading provider icon (#35777): the redesign's `ModelListRow` has no
  leading icon; only the picker trigger takes `size="compact"`.
- The worktree check shows the project in its details (upstream's `check-project` stage): the
  redesign's setup row has no details pane, so it shows only "Checking project and base branch"
  and hides Cancel and Work locally until setup starts.
- Thread Details keeps Environment, Workspace and Open in on short cards (#61679): the redesign's card
  has no density levels, so it always shows them and scrolls.
- A stopped turn opens its fold until the next run starts (part of #63910): the redesign's fold names
  how the turn ended. Its other half, that a turn you expanded stays open, is carried over.
- Running tools shimmer without repainting their text (#63760): the redesign's live rows already
  shimmer through an overlay.
- Small changes to markup the redesign rewrote:
  - Larger borderless buttons in the image dialog (#58350): it has its own toolbar.
  - The split command-notice label (#57355): wake rows already put the outcome first.
  - Setup errors under a collapsed worktree card (#60807): failed rows open to them.
  - Account initials on model rows (#57154): rows name the provider. The model picker's sidebar
    does show them.
  - Glass behind the composer and banners (#40813): the redesign has no glass.
  - The tapered voice capsule over the window (#58154): `ComposerSpeechButton` draws the level.
  - Upstream's startup saving for file icons (#59860): the redesign already loads them lazily.
  - "Cancelled" above a message (#63018): it stays a caption below the bubble.
  - Inset focus rings (#57635) and the palette's selection colors (#58336, #61036).
  - Localized uppercase labels on mobile (#63285): labels are in sentence case.
  - The pending handoff row in the timeline's footer.
  - Links on the thread names inside a notice (#62957): `TimelineWakeRow` opens them from its own
    button or list, so `splitThreadNames` is gone.
  - Import rows that wrap on the welcome page: the redesign stacks label and path.
  - The author beside a long checkout command (#66483): the redesign's meta line gives the author
    room first.
  - The bordered Stop button of dictation on mobile (#67700): the redesign's send pill draws its own.
- A click on a filename includes it in a commit (#58558, #61034): the redesign's dialog always shows
  checkboxes, and the filename opens the file.
- The scope sentence above settings pages, with "Showing access for" on Sharing & access (#64329): the
  breadcrumb's `SettingsScopePicker` holds the scope, and on that page it offers environments only.
- The remove button in upstream's shared project list (`renderProjectAction` in
  `SettingsScopeNotice`): it sits on the rows of the redesign's `ProjectChooser` instead.
- Hide terminal (#57530): terminals are tabs, so the button appears only in a popped-out thread.
- Escape in the right panel's file search (#68136): panes don't close on Escape. `FilePreviewDialog`
  has the fix.
- Arrow keys in the right panel's launcher (#68530): `SurfaceLauncher` already moves focus with them
  and skips unavailable rows.
- A title editor reopened while its save runs (#68068): the redesign's can't be closed while it saves.
- The caret measured once per keystroke (`preserveReadingPosition.ts`): the redesign waits for typing
  to settle.
- The Send-sized mic button (rest of #67700): `ComposerSpeechButton` turns secondary while recording.
- `centerDetail` on "Thread moved": the redesign's divider has no such option.
- A completed subagent notice hidden inside an open fold: the redesign always showed it there.
- The terminal brought out from behind a maximized side panel (#68011, the `ChatView.tsx` part): side
  chats get their shell command from `ThreadSurfaceTab.tsx`.
- The `icon-pill` button size, the overlay of `live-tool-shine`, the amber draft row and the read-only
  availability switch in source control: the redesign has none of these elements.
- Codex compaction sizes: Maria's count accepts only a reading from the same turn, so upstream's
  second count from the latest usage stays out of `CodexAdapter.ts`.

## Known gaps

- Follow-ups and Pages open as full route pages, not workspace page tabs like pull requests,
  issues and workflows. A tab needs a page kind in `layout/layoutModel.ts` plus entries in
  `pageNavigation.tsx`, `PageSurface.tsx`, `NewTabLauncher.tsx`, `PaneTabs.tsx` and
  `layoutDrag.ts`, which is too much upstream surface for a rebuilt bookmark.
- Workspace tabs can't be reordered with a finger (upstream's #68565 does it for its panel tabs):
  `layoutDrag.ts` ignores touch.
- Inline replies have no selection toolbar in background timelines, so a selection there can't
  be replied to.

## Removal

When upstream lands the stack (#28845 last), the next upstream sync merges it into `main`. Rebase
the merge onto `main@origin` and upstream main for that sync, so its resolutions become the
sync's, and send the reconcile, port, catalog and redesign-only commits as a normal fork pull
request. Then point production and new work back at `main`: `defaultBranch` in `.calder/ci.ts`
and infra, Forgejo's default branch, each clone's `origin/HEAD` and `trunk()`, and AGENTS.md
"Fork maintenance". Delete the `redesign` bookmark and this document last.

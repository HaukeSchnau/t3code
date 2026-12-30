# Working with threads

Use a separate thread for each task. Choose **New worktree** when a task needs its own Git branch and working directory; threads sharing a checkout share its branch, so T3 Code blocks branch switches while one is running.

## Filter the thread list

On web and desktop, open **Projects** beside Search. If you have multiple environments, expand **All environments** and uncheck the ones you want to hide. This also hides their drafts and search results. Check **All environments** to show everything again.

The app remembers your choices on this device. New environments appear by default. If you hide the last environment that contains your selected project, the filter switches to **All projects**. If you uncheck every environment, the app remembers the project and restores it when you select an environment that contains it.

## Start a thread

- **Worlds**: If you have [worlds](worlds.md), **New thread** opens in the world or project the list is filtered to, or else in the world you last started a thread in, on every device. Press `mod+n` again to move the draft to the next world.
- **Web and desktop**: Without worlds, **New thread** opens the project picker when you have multiple open projects (unless the sidebar is filtered to one project). `Shift`-click to start in the current project. To reuse an existing worktree, choose **New thread in this worktree** from the branch toolbar.
- **Mobile**: Without worlds, **New thread** uses the current, filtered, or last-opened project. Disable **Settings → General → Use last project** to pick every time, also with worlds.
- **Defaults**: New threads inherit your last mode. See [how T3 Code chooses the model](composer.md#custom-models-and-defaults).

### Choose a workspace

The workspace control below the composer (`mod+shift+x`) decides where a new thread works. In Git
projects it switches between the current checkout and a new worktree, which starts from the base
branch you pick. In jj repositories, **Project checkout** uses the project folder and **New
workspace** gives the task a jj workspace of its own. A folder without version control offers a
new worktree only when it tracks Git folders (see [Multi-repo projects](./multi-repo-projects.md));
otherwise its threads work in the folder. On mobile, tap the workspace control to choose.

There, to continue where other threads already work, pick their workspace from the list. Settled
and archived threads keep their workspaces; search or **Show settled** finds them. Settling never
deletes files. When you delete a workspace's last thread, T3 Code asks whether to delete the
workspace too, and refuses while an active or running thread still uses it.

### Start without a project

Threads don't require a project. Pick **No project** (or press `mod+alt+n` on web/desktop) to start a scratch thread in `~/.t3/scratch/<date>-<slug>-<id>`.

- Deleting a scratch thread leaves its folder on disk, unless [storage cleanup](./project-settings.md#storage-cleanup) is set to remove it.
- Git branch, worktree, and diff controls are hidden (and scratch threads are unavailable if your T3 data directory itself is inside a Git repo).
- Choose **Turn into project** from the thread menu to make the folder a project in place. To start a repository, choose **Initialize Git** in [Git actions](./source-control.md#show-git-actions).

### Start in the background and multi-model runs

- **Background start** (web/desktop): Press `Cmd+Enter` (macOS) or `Ctrl+Enter` (Windows/Linux) in a new thread to submit it and immediately open another draft with the same workspace mode and base branch.
- **Send and go to next** (web/desktop): Press the same shortcut in an existing idle thread to send and open the next thread in the list. After the last thread, it opens a new thread. If your send shortcut already requires `Cmd/Ctrl+Enter`, add `Shift`.
- **Same prompt, multiple models** (web/desktop, Git projects): `Shift`-click models in a new thread's model picker to select several. Sending starts a separate thread and worktree for each model.

## See what needs you

Threads that wait on you sit under **Needs you** at the top of the sidebar, above your pins, with
the one waiting longest first. A thread is there while its agent waits for an approval, an answer,
a secret or a sign-in, or while a subagent or a guest's message waits on you. It is also there when
an agent asks you for something while it keeps working or waits for other agents, or shows a
[page that waits for you](html-renders.md#pages-that-wait-for-you). The question shows under the
thread's title, with the number of questions when an agent has stopped for several; hover the row on web and desktop to see why it matters and the choices the agent
offered. A thread can hold several asks, and each waits until you answer or dismiss it, or the agent
withdraws it. Agents raise these themselves: a question an agent only writes into a message does not
put its thread here.

When an agent offered choices, the line at the end of the thread and the triage card show them as
buttons, and picking one sends it as your answer to that ask. On iOS and Android, tap the ask above
the composer to open its card with the choices and a reply box. A reply sent this way, from a
triage card or from a notification names the ask it answers, and answers only that one: another
open ask keeps waiting. A reply you started typing on a triage card stays with the ask that was on
the card when you started, also when a newer ask takes its place, and the card says so. If that ask
had already ended, because you answered it elsewhere or the agent withdrew it, the reply still
goes out, the agent is told it answers the older ask, and the message shows **Older ask**. The same
happens when a page changed what it asks after you saw it: your reply answers what you saw, and the
page's new question keeps waiting.

A question that dies with its run stays in **Needs you**. When the agent's process crashes, its
connection breaks or its turn fails while a question waits, the question takes its place with "The
agent's session ended; answer to resume", and every question with its choices shows on its triage
card and in the thread. Its notification takes the place of the failed run's, so you get one, also
on a snoozed thread or with only failure notifications on. Answer it like any other ask: your reply
carries the question along, so the agent picks up where it stopped. A question you answered, one the
agent dropped, and one you stopped the agent on do not come back. When T3 itself restarts while a
question waits, the question card stays open, and you answer it there. A question whose run died just
as T3 stopped still shows up in **Needs you** once T3 is back.

A run that dies is not left waiting either. When the agent's process crashes or runs out of
memory, its connection drops, or a turn fails before the agent got it, T3 resumes the run once by
itself and tells the agent what happened, so it checks what finished before going on. A run that
fails for another reason, or fails again after that resume, shows in **Needs you** with the failure
in one line and **Continue where you left off**. A run you stopped, and one that hit a usage limit,
are not resumed this way. A failure T3 resumes does not notify you. Turning off **Continue threads
after restarts** also turns this resume off, so those failures land in **Needs you** instead.

Opening a thread does not take it out of **Needs you**. Acting does: answer its question, or choose
**Skip**. The next message the agent gets then tells it not to do what it proposed and not to ask again. You can also write in
the thread. The agent then reads which of its open questions your message answers and closes those;
the others keep waiting.

On web and desktop, **Skip** is on the row when you hover it, in the thread's menu, and on
the line at the end of the thread. On iOS and Android, swipe the row or open its long-press menu. It
ends the one question you see there; when the agent asked more, the next one takes its place.
Settling a thread ends all it asked, but tells the agent nothing. A later turn that ends without a question leaves an earlier one
open.

A question nobody answered for a week moves to **Older**, a folded group at the end of
**Needs you**. It stays open until you answer or skip it, and it no longer counts in the numbers
below. A new question in the thread brings it back up.

A snoozed thread leaves **Needs you** until it wakes, and wakes early when an agent asks something
new.

The browser tab title, the tab's icon, and the dock or taskbar icon of the desktop app show how many
threads need you. The number stays until you act on them; looking at a thread or the app does not
clear it.

Notifications follow the same idea. You hear about a thread when it starts needing you, including
a guest's message, and when a run fails and T3 does not resume it. A finished turn notifies you only when you started it with a message of your own, and
right away. An agent's question notifies you as soon as it asks; if it still waits when the turn
ends, you get no separate finished notification. Turns that a wake, a watcher, another agent or a
scheduled task started end quietly. They leave the thread where it was in the list.
If you settled the thread, any of them brings it back without a sound, so you see what happened
next. A snoozed thread notifies you only of what wakes it.

A thread has one notification, which changes when more happens in it. An hour after an agent started
waiting on you, you get one reminder. From 22:00 to 08:00 nothing makes a sound or shows a system
notification; if something came up in that time and T3 is open when it ends, one notification says what
waits. In-app toasts
still show while you use T3. Change these **Quiet hours** or switch them off under
**Notifications** in Settings, on each device. Each browser shows each
notification once, in one window, also after a reload or with several tabs open. Choose how you are
notified under **Notifications** in Settings.

### Triage what needs you

Triage goes through **Needs you** one thread at a time, the one waiting longest first. Open it with
**Triage** in the section's header, **Triage what needs you** in the command palette, or `mod+shift+y`
in the desktop app (`ctrl+shift+y` in a browser on macOS, `alt+shift+y` in other browsers). On iOS
and Android, tap **Triage** in the header or find it in the command palette. Triage shows the
threads that **Needs you** lists, those in **Older** last: it follows the thread list's project filter, and on iOS and
Android also its environment filter.

Each card shows the thread's project and title, how long it has waited, what it needs from you with
why it matters and the agent's choices, and the agent's last message. A page that waits for you shows on the card and answers its thread as it
does in the thread. A single question shows its options; pick one, or type your own answer when the
question allows it. Approvals, questions with several parts and questions that give you text to
edit open the thread instead.

Type a reply and press `Enter` to send it (`Shift+Enter` for a new line). The other keys are `o` to
open the thread, `s` to snooze it for an hour, `x` for **Skip**, `j` and `k` for the
next and previous card, and `Esc` to close. They do nothing while you type in the reply box or use
the page. In the reply box, `Esc` leaves the box, and pressing `Esc` again closes triage. On iOS
and Android, swipe sideways between cards and use the buttons under each card, and Back from a
thread you opened in triage returns to triage.

When a thread stops needing you while you triage, for example because you answered it on another
device, the next card takes its place. A reply you started stays with its thread until you close
or reload the app, so it is still there if that thread needs you again. A reply you send while
offline waits on your device and goes out when the connection is back. Until a reply you sent
arrives, its card does not send another, even after you close and reopen triage or the app. An
answer to a question holds its card while it is on its way, until you close the app. A page on the
card that tries to send meanwhile is told to try again.

## Move a thread on the same machine

Choose **Move to project…** from an idle thread's menu or the command palette. The thread keeps its conversation and link. The next message runs in the destination project folder. Files stay in the folder where you left them.

If a turn fails because its workspace folder is missing, T3 pauses sending and shows recovery options at the end of the conversation. If you restore the folder yourself, use **Check again** to re-enable sending.

- **Change project folder** opens the folder picker on the thread's machine. Threads that use the project folder pick up the new path. For a thread in a missing worktree, **Choose folder** changes that thread's workspace.
- **Continue without project** moves only this thread to an empty folder managed by T3 Code. Use **Move to project…** when you want to attach it to a project again.

## Sidebar layout and organization

- **Resize or hide** (web/desktop): Drag the sidebar's right edge past its minimum width to hide it; hover the left window edge and click or drag the handle to bring it back.
- **Drop files onto a thread** (web/desktop): Drag files from your computer onto any thread row to open it and attach them to its composer.
- **Pin and reorder**: Pin a thread from its menu or drag threads between **Pinned**, **Active**, and **Settled** (or drag out of **Snoozed** to wake). On mobile, use **Arrange threads** or **Move up / Move down** in the thread menu. Custom order syncs across devices (requires an up-to-date server).
- **Undo** (web/desktop): Unpinning, settling, snoozing, archiving, or discarding a draft shows a 5-second **Undo** toast (`mod+z`).
- **Titles**: See [Automatic titles](#automatic-titles).

### Working section (beta)

Enabled by default (**Settings → General → Working section**, per device). Unpinned threads that are actively running—or waiting on subagents, watched PRs, or monitors—collapse into a **Working** section below Active. They return to the top of Active when they finish or fail, and move to **Needs you** when they need an approval or answer. Threads in a group (beta) stay with their group in Active or Pinned.

On web and desktop, drag a thread in **Active** to change its position. When a thread returns from **Working**, it goes to the top of **Active**. The other threads keep their order.

### Thread groups (beta)

Enable **Settings → Labs → Thread groups** for each machine. The setting belongs to the machine, so web, desktop, and mobile all follow it. A group keeps threads with a shared goal together in the sidebar. Its threads can be in different projects and on different machines.

**Add to group** and **Move to group** hide a group once all its threads are settled. Reopen a thread to list the group again. Typing a listed group's name joins it. Typing a settled group's name creates a separate group.

- **Add threads** (web/desktop): Open a thread's sidebar menu and choose **Add to group…**. When the menu has more organize actions, it is under **Organize**. In the dialog, pick a group, or type a name and click **Create group**. **Remove from group** takes a thread out.
- **Add threads** (mobile): Long press a thread and open **More** (iOS) or **More → Organize** (Android). **Add to group** lists the groups to join and **New group…**, which asks for a name. When there is no group to join, **Add to group…** asks for a name right away. For a thread already in a group, **More → Group** (iOS) lists the other groups, **New group…**, and **Remove from group**; on Android, **Move to group** and **Remove from group** show.
- **Add several threads** (web/desktop): Select the threads and right-click one of them. Choose **Add to group**, then pick a group or **New group…**. When there is no group to join, **Add to group…** opens the same dialog. In both menus, **Add** becomes **Move** when the thread, or any selected thread, is already in a group.
- **Start a thread in a group**: Choose **New thread in group** in the group's **⋯** menu. It opens a draft that joins the group when you send it. When the group's threads are in more than one project or on more than one machine, pick where the thread starts. The draft is separate from the project's normal new-thread draft.
- **Drag** (web/desktop): In **Pinned** and **Active**, drop a thread on a group's heading or between its threads to add it. Drag a thread out of the group to remove it. Drag the heading to move the whole group. In **Active**, groups list above ungrouped threads.
- **Threads an agent starts**: When a thread starts another thread, the new thread joins its group. If the first thread has no group, both join a new group named after it. This also applies to a thread started on a linked machine when both machines have the setting on. A fork joins the group of the thread you forked, and a thread with no group joins a new group with its first fork. Subagents, side chats, delegated tasks, and workflow steps do not join groups, and a thread one of them starts gets no new group. A thread you take out of a group stays out. If you take the first thread out, the next thread it starts joins a new group with it.
- **Ask an agent**: Agents can read each thread's group and add or remove threads, on this machine and on linked machines. Ask one to organize your threads, or schedule a task that keeps them organized. Agents can also choose an icon for a group.
- **What each row shows**: On web and desktop, grouped rows follow your sidebar row settings and show the provider icon without the model name. On mobile, rows show only the details that differ between the group's threads.
- **Collapse a group**: Click or tap its heading. Groups in **Snoozed** and **Settled** start collapsed. On web and desktop, a collapsed group shows its most urgent thread status in place of the count. Mobile shows a status dot. Working and waiting threads take priority over unread results. The thread you have open stays visible. Each device remembers which groups you opened or closed.
- **Act on the group**: Right-click the group's heading or open its **⋯** menu (web/desktop), or long press the heading or tap its **⋯** (mobile). It ungroups the group's threads, or opens **Edit group** to change its name and icon. Pin, settle, reopen, snooze, and wake act on the threads under that heading. **Unpin group** in **Pinned** unpins every pinned thread in the group, also threads in other projects and snoozed threads. Snoozed threads stay snoozed. A group with threads in more than one section has a heading in each. Each thread still has its own menu and hover controls. **Settled** lists a large group one page at a time: a count such as **10+** means more of the group's settled threads are below **Show more**.
- **Order**: A group stays in place while its threads run, ask for input, or finish, also with the **Working** section on. The first thread in the group lists first, and new threads join below the others. Snoozed and settled threads stay in their sections.
- **Snoozed groups**: A thread you add to a group whose open threads on that machine are all snoozed is snoozed with them, until the latest wake time set when it joins. Settled and archived threads do not count, and a thread that waits on you stays awake.

While the setting is off for a machine, its threads list as normal threads on every device, and its agents cannot see or change groups. The threads keep their groups, which show again when you turn the setting on. A group with threads on several machines shows only the threads from machines that have it on.

Mobile cannot drag threads or add several selected threads to a group; use web or desktop for those. Threads on a machine with an older server cannot join a group until you update it. Rename and ungroup do not reach archived threads, or older settled threads this device has not loaded.

### Group threads by project

Enable **Settings → General → Boring sidebar (group by project)** on web, desktop, or mobile (per device) to group active threads into collapsible project folders. Pinned threads stay above; Snoozed and Settled stay below. In this mode, the Working section and active thread reordering are disabled (dragging a thread onto the composer on web/desktop still works). On web and desktop, drop a thread on another project's folder to open **Move to project…** with that project first.

On web and desktop, set **Settings → General → Project order** to **Manual**, then drag a project heading onto another heading to move the folder and its threads. Pinned projects stay above unpinned projects.

## Automatic titles

New threads get a title generated from their first message. When later messages make the goal
clearer or move the thread to a different topic, T3 Code updates that title. Ordinary progress
such as planning, implementation, testing, and review leaves an accurate title alone.

A rename, by you or by an agent, stops automatic updates for that thread. To generate a fresh
title from the conversation and resume automatic updates, open the thread's menu and choose
**Regenerate title**. The action is unavailable while title generation is in progress or when the
connected environment needs a server update. Threads from older T3 Code versions keep their titles
until you regenerate them.

Turn off **Automatic thread titles** in **Settings → Threads → Text generation** to keep
first-message titles without later updates. **Regenerate title** still works.

To change how titles are written, add **Thread title instructions** in **Settings → Threads →
Text generation**, under Advanced, such as a length limit or an identifier to put first. They
apply to new, regenerated, and automatically updated titles. Select a project to give it its own
instructions.

## Settle, snooze, and archive

| Action      | When to use          | Effect                                                                                                                                         |
| ----------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Settle**  | Task is done for now | Moves to **Settled**; stays searchable; any new message reactivates it. Closes idle terminals (and stops actions with `stopOnSettle: true`).   |
| **Snooze**  | Defer until later    | Hides until wake time (thread keeps working in the background). Wakes early on approvals, new questions or asks, errors, or new messages.      |
| **Archive** | Out of the way       | Leaves sidebar and search; lives in **Settings → Archive**. Refuses new messages (including from agents and scheduled tasks) until unarchived. |

> Tip: If a scheduled task targets a thread, settle it instead of archiving—archiving causes scheduled runs to fail.

### Settlement rules and hooks

- **Automatic settlement** runs even while your apps are closed. By default, the server settles a thread after 7 days of inactivity or when [its PR](#link-a-pull-request) merges or closes. Active work, pending questions or approvals, and background work the agent is waiting for block automatic settlement. Configure rules in **Settings → Threads** (per environment or **All environments**), including **Keep threads with a PR**. You can ask an agent to merge a PR and keep the thread open. With the built-in merge tool, that PR stays linked and its merge cannot settle the thread, even after a later wake. The inactivity rule still applies.
- **Per-thread override**: Click the thread's title above the chat → **Auto-settle behavior → Never** to exempt a single thread.
- **Drag-to-settle** (web/desktop): Press and drag down/up from a thread's **Settle**, **Un-settle**, or **Wake** button to act on a contiguous range (`Esc` cancels).
- **Offline settle/snooze**: Queues locally (**Pending** / **Waiting to sync**) and syncs on reconnect; remote changes take precedence if the thread changed in the meantime.
- **Worktree cleanup on settle**: Enable **Run in the thread's worktree when the thread settles** on a project action (or `"runOnSettle": true` in `t3.json`), e.g. `cargo clean`, to reclaim disk space automatically in worktree threads.

![Dragging down from one thread's Settle button selects the threads below it; releasing settles all of them and the Settled count goes up](./images/drag-to-settle.webp)

### Snooze options

Customize presets in **Settings → Threads → Snooze options** (durations like `3 hours` or times like `9:00 PM tomorrow`), or pick **Snooze → Custom…** for an exact date/time or duration. **Snooze → Indefinitely** keeps a thread snoozed until you wake it (it still wakes early on approvals, new questions or asks, errors, or new messages). Choose **Wake thread** to bring a thread back early.

## Link a pull request

The server automatically links open PRs matching an unsettled thread's branch. On web/desktop, right-click any PR link in a thread and choose **Link to thread** or **Unlink from thread** to override it.

Merging or closing a PR can settle the thread if you opened it there, checked it out there, or linked it yourself. This also applies to other PRs in the same stack. While any linked PR is open, merging or closing another PR cannot settle the thread.

An agent can also designate a PR for review when it launches a dedicated thread. That PR can settle the review thread even in a separate worktree. A fork keeps the PR link but loses the review designation. Asking for a review in an existing thread or having the agent link a PR for context doesn’t give it that designation.

## Find and reference work

- **Command palette** (`Cmd/Ctrl+K`): Searches threads across connected environments by title, branch, PR, project, and message contents (use `"exact phrase"` for exact matches). On mobile, use the thread list search (or `Cmd+K` on iPad with a keyboard).
- **Find in a thread** (`Cmd/Ctrl+F`): Covers history that has not loaded yet, folded work, command output, and diffs. `Enter` moves to older matches and `Shift+Enter` to newer ones; while find is open, `Cmd/Ctrl+G` and `Cmd/Ctrl+Shift+G` do the same, and `Cmd/Ctrl+E` finds the text you selected. The chips under the field limit matches to your messages, agent replies, tools, or reasoning. Find searches the first 256 KB of each tool's output, and regular expressions only search the part of the thread already loaded. The match list can hand your query to the sidebar search to look through every thread. On web and desktop, a message match from the palette or the sidebar search also opens find on that message. In the mobile app, tap the search button in the thread header; with a hardware keyboard, `Cmd+F` opens find.
- **Copy reference**: Copies the linked PR URL if one exists, otherwise a thread link that pastes into any composer as a thread chip. Use **Copy link** in the thread menu (or **Copy thread** on mobile) to force a thread link, or **Copy other → Thread ID** for scripts and the `t3` CLI.

## Usage limits, subagents, and thread details

- **Usage limits**: When a provider hits a rate/usage limit (**Limited**), press **Resume** in an empty composer after reset (or send a message). If the provider reports a reset time, choose **Resume at reset** or **Snooze until reset**—or enable defaults in **Settings → Threads** (**Resume after usage limits** / **Snooze until limits reset**). If the provider refuses a scheduled resume without giving a new reset time, T3 Code retries after 2, 5, and 15 minutes. Choose **Cancel auto-resume** or stop the thread to cancel the next retry.
- **Subagents**: Follow delegated work in the conversation or tap the agent count beside the collapsed work duration on mobile. On web and desktop, you can also use **Lineage** or the right panel's **Subagents** tab. With proactive panels enabled, the tab opens automatically when a new subagent starts. After you dismiss it, it stays closed until another subagent starts or you reopen it. Stopping a parent thread also stops its delegated subagents. Subagents started internally by the provider are read-only. Message the parent thread instead.
- **Running dev servers** (web/desktop): The thread details card lists local servers started by the thread's terminals or Claude agent with their ports. Click one to open it in the browser panel, or **Stop** to end it (macOS/Linux only).
- **Customize thread details**: Right-click the thread details card or open **Settings → Appearance → Thread details** to show or hide rows. [Git actions](./source-control.md#show-git-actions) is hidden by default on web and desktop.

## Let an agent wait

An agent can hand its waiting to T3 Code and end its turn. It can watch another
thread until that thread's current run ends, or keep a command running on the
server and hear about each new burst of output and the exit. The environment
keeps watching across restarts and wakes the thread with a notification. An idle
thread starts right away; a busy one picks it up after its current turn. When the
agent gives a watch a deadline, passing it wakes the agent too.

Command watches run without approval, so only full-access threads can start one.
Archiving or deleting a thread stops its watches. Ask the agent to list or cancel
them.

### See what a thread waits on

A thread shows **Waiting** while its agent waits on a watched pull request, a watch,
a subagent, or a command it said it waits on. Hover the thread in the sidebar to see
what it waits on, since when, and when T3 Code next checks in. In the thread, the
line above the composer counts up from when the wait began and shows the next
check-in; **Details** lists each wait with its start and the time the agent expects
it to be done. On iOS and Android, the status above the composer shows the next
check-in, and tapping it lists each wait with its times.

### Check-ins and stalled turns

A waiting thread can't stall silently. If nothing wakes it, T3 Code checks in: it
wakes the agent with what it is still waiting on, so the agent can look for a stuck
build or a missed result. The first check-in comes 30 minutes after the thread went
quiet, or at the time the agent expects the wait to be done. Each later check-in
waits as long as the wait has already run, up to four hours, so a long wait costs
few turns. Threads you settled or stopped, threads that ask you something, and
threads at a usage limit get no check-ins.

A turn that shows no activity for 20 minutes, with nothing still open in it, is
stopped, and force-stopped two minutes later if the agent ignores the stop. The
agent then gets a note to continue, after anything that was already waiting for
the turn to end. Both rules run from stored state, so
they also apply after the server restarts. A restart that stops a monitor the agent
started wakes the thread as well.

## Open a thread beside the one you are in

On web and desktop, subagents, side chats, and [threads on linked machines](./remote-access.md#read-a-linked-machines-threads) open as a tab in the right panel by default so your main thread stays visible.

![The right panel, highlighted, open beside a thread. Its + button opens a new tab: Browser, Terminal, Files, Diff, Pull request, Linked items, Device, or Side chat](./images/right-panel.webp)

- Hold `Cmd`/`Ctrl` while clicking (or middle-click) to open in the main view instead.
- Change the default in **Settings → Chat → Open subagents and side chats in**.
- From a right-panel tab, choose **Open in main view** to promote it.
- On mobile, they open in the inspector where available, or full screen otherwise.

## Pop a thread out into its own window (beta)

In the desktop app, enable **Settings → Labs → Thread pop-out windows**. Then choose **Pop out into window** from the thread's title menu, its right-click menu in the sidebar, or the command palette. You can also bind a key to `thread.popout`. The thread opens in its own window, so you can keep it on another screen while you work in the main window.

- A pop-out shows one thread with its thread details, terminal, and right panel. Files, diffs, pull requests, and commands you open or run there stay in that window. It has no thread list.
- To bring a thread back, choose **Return to main window** from the pop-out's title menu, or **Bring back here** in the main window. Closing the pop-out also returns the thread, and leaves the main window where it is. A running turn and open terminals continue.
- When you follow a link to another thread from a pop-out, its own window comes forward if it has one. Otherwise, the thread opens in the main window. A quote takes you to the quoted text in the window that shows it.
- New threads, Settings, and the command palette open in the main window. The pop-out stays open.
- A browser tab that the desktop app hosts stays in the main window. Its tab in the pop-out offers **Return to main window to view browser**. Side chats and other threads opened as right-panel tabs show again when the thread returns.
- Pop-outs close with the main window.

## Side chats

Ask a quick side question about a thread without polluting its history. A side chat starts with the parent thread's context, folder, model, and permissions while the parent keeps working.

- **Start** (web/desktop): Send `/side <question>` or `/btw <question>`, or choose **Side chat** from the right panel's **+** menu.
- **Ask about a passage** (web/desktop): Select text in an assistant message or an HTML preview in the chat and click **Ask in side chat**. A new side chat opens with the selection quoted in its composer. Nothing is sent until you send it, and the parent thread's draft stays as it is. The action shows once the thread's worktree is set up, and needs a server that supports side chats.
- Side chats stay in their original project. To continue in another project, choose **Fork from this response** under a reply, then move the new thread. On web and desktop, **Context from** links back to the thread that supplied the side chat's context.
- **Find later**: Listed under **Side chats** in thread details (web/desktop) or above the composer (mobile); hidden from the main sidebar.
- **Bring results back**: Click **Add to chat** in the side chat, or `@`-mention its title in the parent composer (not readable by external OpenCode servers).
- **Lifecycle**: Closing an unused side chat deletes it. Deleting or archiving the parent thread deletes or archives its side chats.

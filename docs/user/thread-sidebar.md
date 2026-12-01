# Working with threads

Use a new thread for a separate task. Choose **New worktree** when its code changes
need a separate branch and working directory. Threads in the same checkout share its
branch, so T3 Code refuses a branch switch there while one of them is working.

## Start a thread

On web and desktop, **New thread** opens the project picker when you have more than one
open project in the default or project-grouped sidebar. Archived projects don't count. **Shift-click** to start in
the current project, or use a project's own new-thread action. A new thread carries
your model and mode selections, unless the destination project has its own model default.
Its branch and workspace mode come from your configured defaults. To continue in
an existing worktree, use **New thread in this worktree** from the branch toolbar.
While the sidebar is filtered to one project, the sidebar's **New thread** button
starts the thread in that project instead of asking which project to use.

On mobile, **New thread** starts in the current thread's project, or else in the
project the thread list is filtered to, or else in the last project you opened
or chose on that device. If none is available, the project picker opens. Turn
off **Settings → General → Use last project** to choose a project every time.
When you pick a project that is on more than one machine, the thread starts on
a connected one if any is connected.

When you change a new thread's project, T3 Code stays in the current environment
if that project exists there. Otherwise it selects an environment that has it.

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
workspace too, and refuses while an active or running thread still uses it. On hosts with
separate environments, **New isolated workspace** creates a clean room instead; see
[Separate project environments](./separate-projects.md).

### Start without a project

A thread does not need a project. To start one without a project, click **or
start without a project** under a new thread's heading, pick **No project** from
the project menu in that heading or from **New thread in...** in the command
palette, or press `mod+alt+n`. On mobile, pick **No project** from the project
list. It starts on your current machine; before sending, pick another machine
from the machine menu to move it there. To move a draft into a project, pick the
project in the heading.

Each thread without a project works in its own folder under `~/.t3/scratch` (the
`scratch` folder of your T3 data directory), named after its date, the first words
of its first message, and a short id, like
`2026-09-25-convert-these-pngs-to-webp-a1b2c3d4`. Deleting a thread keeps its
folder, so the files the agent wrote stay until you delete them, unless
[storage cleanup](./project-settings.md#storage-cleanup) is set to remove them. Branch, worktree, and diff controls stay hidden because
these folders are not Git repositories. This is unavailable when the data
directory itself sits inside a Git checkout.

When the work grows into something real, pick **Turn into project** from the
thread's menu. The thread's folder becomes a project where it is, so nothing
moves and the agent keeps working in the same place. Other threads in that folder
move with it. Rename the project in its settings, and use **Initialize Git** to
get branch and diff controls.

### Start in the background

In a desktop browser or the desktop app, press `Cmd+Enter` on macOS or `Ctrl+Enter`
on Windows and Linux to start a new thread and immediately open another draft. The
next draft keeps the workspace mode and base branch you selected. With **New
worktree**, each background submission creates its own worktree.

To send the same prompt to several models on web or desktop, **Shift-click** models
in a new thread's model picker to add or remove them. A regular click returns to a
single model. Choose a base branch and send. Each selection starts a separate thread
and worktree while you stay in the new thread composer. This requires a Git project.

## See what needs you

Threads that wait on you sit under **Needs you** at the top of the sidebar, above your pins, with
the one waiting longest first. A thread is there while its agent waits for an approval, an answer,
a secret or a sign-in, or while a subagent or a guest's message waits on you. It is also there when
an agent ends its turn on a question or a decision it needs from you, or shows a
[page that waits for you](html-renders.md#pages-that-wait-for-you). The question shows under the
thread's title. T3 Code spots these with the model in **Settings → Threads → Text generation
model**, so each finished turn costs one short request to it.

Opening a thread does not take it out of **Needs you**. Acting does: reply in the thread, answer
its question, or choose **No reply needed** when the agent can carry on without you. On web and
desktop, **No reply needed** is on the row when you hover it, in the thread's menu, and on the line
at the end of the thread. On iOS and Android, swipe the row or open its long-press menu. Settling a
thread also ends what it asked. A later turn that ends without a question leaves an earlier one
open.

A snoozed thread leaves **Needs you** until it wakes, and wakes early when an agent asks something
new.

The browser tab title, the tab's icon, and the dock or taskbar icon of the desktop app show how many
threads need you. The number stays until you act on them; looking at a thread or the app does not
clear it.

Notifications follow the same idea. You hear about a thread when it starts needing you, including
a guest's message, and when a run fails. A finished turn notifies you only when you started it with a message of your own, and
right away. If it turns out to end on a question, the question takes the finished notification's
place without a second sound. Turns that a wake, a watcher, another agent or a scheduled task
started end quietly, unless they end on a question. They leave the thread where it was in the list,
and a settled thread stays settled; a question or a failure brings it back, unless you settled it
after the failure. A snoozed thread notifies you only of what wakes it.

An hour after an agent started waiting on you, you get one reminder, and at 7 pm in the server's
time zone one notification says how many threads still need you. Each browser shows each
notification once, in one window, also after a reload or with several tabs open. Choose how you are
notified under **Notifications** in Settings.

### Triage what needs you

Triage goes through **Needs you** one thread at a time, the one waiting longest first. Open it with
**Triage** in the section's header, **Triage what needs you** in the command palette, or `mod+shift+y`
in the desktop app (`ctrl+shift+y` in a browser on macOS, `alt+shift+y` in other browsers). On iOS
and Android, tap **Triage** in the header or find it in the command palette. Triage shows the
threads that **Needs you** lists: it follows the thread list's project filter, and on iOS and
Android also its environment filter.

Each card shows the thread's project and title, how long it has waited, what it needs from you, and
the agent's last message. A page that waits for you shows on the card and answers its thread as it
does in the thread. A single question shows its options; pick one, or type your own answer when the
question allows it. Approvals, questions with several parts and questions that give you text to
edit open the thread instead.

Type a reply and press `Enter` to send it (`Shift+Enter` for a new line). The other keys are `o` to
open the thread, `s` to snooze it for an hour, `x` for **No reply needed**, `j` and `k` for the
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

## Pin and reorder threads

Pin a thread from its menu to keep it above your active work.

On web and desktop, unpinning, settling, snoozing, and archiving a thread each show
a notification with **Undo** for five seconds. Undo restores the thread's previous
state, including its pinned position, and reopens an archived thread you were
viewing. Discarding an unsent draft from the sidebar works the same way: Undo brings
back its text and attachments. `mod+z` triggers the most recent Undo, even from the composer; see
[Keybindings](./keybindings.md#commands-with-special-behavior).

On web and desktop, you can also drag files from your computer onto any thread row:
the thread opens and the files are attached in its composer, ready for
your next message. The same per-message file limits apply as when attaching
files directly; see [Attach files](./composer.md#attach-files).

On web and desktop, pinning or unpinning a thread keeps the sidebar at your current
scroll position instead of following the thread to its new place in the list.

Pinning does not prevent automatic settlement. Settling a thread removes its pin.

On web and desktop, drag a thread between sections to change its state. Drag a thread up into
the pinned section to pin it at the spot you drop it; drag a pinned thread down into the active
list to unpin it. Dragging a thread onto the **Settled** header settles it, and dragging a settled
thread into the active list un-settles it. A snoozed thread can be dragged out of the snoozed
shelf, which wakes it, but threads cannot be dragged into the shelf because snoozing needs a wake
time. Dragging a pinned thread out of the pinned section does not ask for unpin confirmation.
Pinned and active boundary labels appear only while dragging, without moving the rows. The
other rows slide aside to show where the thread will land. When you cross into another section,
the dragged thread shows the action the drop performs, with its icon: **Pin**, **Unpin**,
**Settle**, **Un-settle**, or **Wake**. Its status and hover actions hide during the drag. A pinned
thread keeps its pin only while it stays in the pinned section; once it leaves, the badge takes
over. Reordering within the same section shows no badge. When there are no pins, drag to the top
edge to pin a thread. Section labels stay readable for the whole drag, and the section the
thread is over takes the accent color. Section labels also
identify empty sections and a collapsed settled shelf.

Drag within the pinned or active section to change its order. Other rows slide aside to show the
spot where the thread will land. Drops into either section keep the position you choose. On
mobile, open a thread's menu and choose **Arrange threads**. Drag a handle within or between
**Pinned** and **Active** to reorder, pin, or unpin. Drop onto the **Settled** divider to
settle a thread. The dragged card shows the action before you release it. Expand **Snoozed**
or **Settled** to drag a parked thread back into either live section. Each drop saves; close the sheet to return to the thread list.
**Move up** and **Move down** are also available in the thread menu. The server
saves the order, so it survives a refresh and appears on your other connected devices.

On web and desktop, the list also animates section changes made with thread actions such as
**Pin**, **Settle**, and **Snooze**. These transitions respect your system's reduced-motion
preference. While dragging, rows follow the insertion gap without replaying a second transition
after the drop.

New threads appear above the active threads you have arranged. Settling clears a thread's active
position, so using **Un-settle** returns it to the top. Pinning and snoozing preserve its active
position until you move it again. Thread activity does not change the order. The settled shelf
continues to use settlement time.

If dragging is unavailable for one environment, update the T3 Code server running in that
environment. Pinned and active reordering require server support. Threads from older servers keep
their default order until the server is updated.

Agents connected through T3 Code can use the same server-owned metadata workflow to
rename a thread, regenerate its title, or link and unlink a pull request. These changes
appear on web, desktop, and mobile without requiring the originating browser to remain
open.

### Fold working threads (beta)

Threads that are working or waiting on work they will resume from move into a collapsed
**Working** section below the active list.
That includes subagents, watched pull requests with checks still running, Claude monitors and
`sleep` timers, and background commands or other monitors the agent says it is waiting on. A dev server or other process an agent leaves running does not keep a thread
there. A thread returns to the top of the active list when it finishes or fails, and moves to
**Needs you** when it needs an approval or answer. The Working section lists the thread you last sent work to first. Pinned threads stay in
the pinned section.

This is on by default. Turn it off with **Settings → General → Working section** on web and desktop,
or **Settings → General → Working section** on iOS and Android. Each device keeps its own
choice.

While this is on, the active list is ordered by when each thread last came back to you, so you
cannot drag or move threads within it. Your saved order returns when you turn it off.

### Group threads by project (beta)

Turn on **Settings → Labs → Boring sidebar (group by project)** on web and desktop to put active
threads in a folder for each project. Pinned projects come first. A project with no active
threads has no folder unless it is pinned or you pick it in the project filter. An archived
project's folder comes last and shows only while it has active threads. Click a folder to open or
close it. A closed folder shows how many threads it holds, and a dot when one of them
needs you. Use the pen button on a folder, or right-click it, to start a thread in that project.
Pinned threads stay above the folders, and Snoozed and Settled stay below them. In this mode you
can drag a thread onto the composer to mention it, but not within the sidebar, and the Working
section is off. Each device keeps its own choice.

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

## Settle finished work

Choose **Settle thread** from its menu to move finished work out of the active list
without deleting the conversation. **Un-settle thread** restores it to active work
and prevents automatic settlement until new activity resumes the usual rules.
Manually settling an idle thread dismisses unanswered async questions without
sending an answer or restarting the agent. Settling also closes the thread's
terminals that wait at an idle prompt, and keeps their output. A terminal that
runs a command, such as a dev server, stays open unless its action has **Stop this action
when the thread settles** enabled in Settings > Projects > Actions. You can also set
`"stopOnSettle": true` on a `t3.json` action and import it there. Start the command through
that action so T3 can stop its terminal and child processes. Commands started through an
agent's own shell tools are managed by the provider.

To reclaim disk space from settled work, turn on **Run in the thread's worktree when the
thread settles** for one of the project's actions, or set `"runOnSettle": true` on a
`t3.json` script, for example `cargo clean`. It runs each time a thread in its own
worktree settles, manually or automatically, even if a terminal there still runs a
command such as a dev server. Threads in the project's main checkout skip it. Its terminal
closes when the command succeeds and stays open when it fails.

On web and desktop, press a thread's **Settle** button and drag up or down to
settle every thread in that section between it and the one you release on.
The **Un-settle** and **Wake** buttons work the same way in their sections.
Press `Escape` while dragging to cancel.

By default, environments settle inactive threads after seven days and settle
threads whose pull request merged. A closed pull request can also settle an idle
thread. An empty thread's inactivity counts from when it was created.
Work in progress, pending questions or approvals, and background work the agent
is waiting on prevent automatic settlement. An open pull request does not prevent inactivity
settlement unless you turn on **Keep threads with a PR** in **Settings → Threads**,
but an old closed or merged pull request does not settle work you
resumed after it closed. Your own messages count as resuming, and so does a
message an agent sends with `t3_thread_send` or `t3 thread send`. A turn that finished
background work or a pull request watch starts on its own does not.

To keep one thread out of the settled shelf no matter how long it sits idle, open its menu,
choose **Auto-settle behavior**, and pick **Never**. The current option is checked. Pick
**Follow settings** to return to the rules in **Settings → Threads**. While those rules are off,
a thread on **Follow settings** does not settle automatically either. Manual settle, snooze, and
archive still work while it is set to **Never**.

Change these rules in **Settings → Threads**.
They continue to run when your apps are closed. On web and desktop, choose an environment at the
top to change only its rules, or **All environments** to update connected environments together.
Mixed values show where the selected environments disagree. Mobile applies these
rules to connected environments that support shared settings. Offline environments
and older servers keep their previous values. Changing a rule does not reopen
already settled threads.

### Settle or archive

Settle is for work that is done for now. A settled thread stays in the sidebar's Settled
section and in search, and a message to it, from you, an agent, or a scheduled task, makes it
active again. Archive is for work you want out of the way. An archived thread leaves the
sidebar and search and shows only in **Settings → Archive**, where you can unarchive or
delete it. It refuses new messages, including ones from agents and scheduled tasks, until you
unarchive it. Removing a project deletes its threads either way.

A scheduled task that posts into one thread keeps running after you archive that thread, and
each run fails. Settle the thread instead, or move or pause the task in **Settings → Scheduled
tasks**.

## Link a pull request

The server finds the PR for each unsettled thread's saved branch, even when your
apps are closed. Settled threads keep their saved links. Update the server if
automatic branch links do not appear.

On web and desktop, right-click a pull request link in a thread and choose
**Link to thread** to select a different PR. Use **Unlink from thread** on the
same link to return to the branch PR, if one exists.
The linked pull request participates in automatic settlement.

## Find and reference work

On web and desktop, open the command palette with `Cmd/Ctrl+K` to search threads
across connected environments by title, branch, pull request, or project.
Threads you open often or recently rank higher, and for three weeks the thread
you last picked for a query ranks higher when you type that query again.
Threads whose messages contain all your words appear below, under **In
messages**, and open at the matching message. Message search needs at least
one word of three or more letters, or two for Chinese, Japanese, and Korean.
On web and desktop, a message match from the palette or the sidebar search
also opens find on that message.
On mobile, the thread list search also lists message matches and opens them at
the matching message; on an iPad with a keyboard, `Cmd+K` opens the same
palette.

Press `Cmd/Ctrl+F` to find text in the open thread. Find covers history that
has not loaded yet, folded work, command output, and diffs. Enter moves to older
matches and Shift+Enter to newer ones. While find is open, `Cmd/Ctrl+G` and
`Cmd/Ctrl+Shift+G` do the same. `Cmd/Ctrl+E` finds the text you selected. The
chips under the field limit matches to your messages, agent replies, tools, or
reasoning. Find searches the first 256 KB of each tool's output. Regular
expressions only search the part of the thread already loaded. The match list
can hand your query to the sidebar search to look through every thread.

In the mobile app, tap the search button in the thread header. With a hardware
keyboard, `Cmd+F` opens find.

Use **Settings → Keybindings** to find or customize shortcuts for searching files
and copying a thread reference. A copied reference uses the thread's pull request
link when available, otherwise a link to the thread, which opens it from anywhere
you paste it and pastes into a composer as a thread chip (see
[sharing a thread](./prompt-links.md#share-a-thread)). To copy the thread even
when it has a PR, choose **Copy → Thread** from its context menu, or **Copy
thread** from its long-press menu on mobile.
**Thread ID** copies the bare ID for scripts and the `t3` CLI. See
[keybindings](./keybindings.md) for custom configuration.

## Inspect agent work

**Limited** means the provider stopped on a usage or rate limit. The conversation
keeps the provider's explanation. Retry after the limit resets, or switch to
another provider instance.
Press **Resume** in an empty composer to continue a limited or interrupted turn
manually when the provider supports native continuation, or send a message to continue.
Do this when the provider reports no reset time, because nothing continues the turn on its own.
Queued messages stay saved while the limit blocks the thread. They run after
the continuation finishes. If the queue was held by a restart, resume it then.

When the provider reports a reset time, choose **Resume at reset** to schedule a
continuation. You can cancel it from the thread. Enable **Resume after
usage limits** in **Settings → Threads** to schedule limit stops by default.
The environment must be running when the reset arrives; it resumes overdue
continuations after a restart. Stopping the thread, sending a new message,
archiving, or settling it prevents a pending continuation from starting.

Choose **Snooze until reset** to hide the thread until its allowance returns.
Snooze and auto-resume are independent: snooze alone wakes the thread without
sending a message; enabling both wakes and continues it. **Wake now** cancels
the snooze. Enable **Snooze until limits reset** in thread behavior settings to
snooze limit stops by default. Providers without a reset time offer manual
retry and the normal snooze choices.

On web and desktop, use **Agents** to follow work delegated to subagents. Click
a subagent there or on its conversation card to open it in the right panel,
beside the thread you are in. See
[Open a thread beside the one you are in](#open-a-thread-beside-the-one-you-are-in).
On mobile, open a subagent from its conversation card or **Agents**. On iOS
layouts with an inspector, its thread opens beside the parent. Maximize it to
fill the screen; close the full-screen view to return to the parent and inspector.
Stop on a thread also stops the subagents it delegated to.
Before archiving the parent, wait for its delegated tasks to finish or cancel them.

Subagent threads started by the agent can't take messages; message the parent
thread instead. When such a subagent needs an approval or an answer, the parent
thread asks for it.

Expand a tool call in the conversation to see its full command and output.
Summaries shorten shell wrappers and can still describe the latest call after it
finishes; the call's own result shows its status.

On web and desktop, the thread details card lists the local servers that the
thread's terminals or its Claude agent started, with their ports. Not every one
serves a web page. A server the agent started stays listed after the agent's
turn ends.
Select a server to open it in the browser panel. **Stop** ends the server's job
and keeps the agent, the terminal, and T3 Code running. Stop needs terminal
access to the environment and is not available on Windows.

To choose what the thread details card shows, right-click the card or open
**Settings → Appearance → Thread details**. Hidden rows keep their keyboard
shortcuts, such as Open in editor and project scripts. **Reset to default** brings
back the standard rows.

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

On web and desktop, a subagent, a side chat, and a
[thread on a linked machine](remote-access.md#read-a-linked-machines-threads)
all open the same way. Click one to open it as a tab in the right panel, so the
thread you are in stays in view. Hold ⌘ (Ctrl on Windows and Linux) while you
click, or middle-click, to open it in the main view instead. With the keyboard,
Enter and ⌘/Ctrl + Enter do the same. Right-click for **Open in side panel** and
**Open in main view**.

To make the main view the place a plain click opens them, set **Settings → Chat →
Open subagents and side chats in** to **Main view**. The modifier then opens
the side panel.

From a tab, **Open in main view** at the top of the tab, or in the tab's
right-click menu, moves it to the main view. The bottom of the view depends on
the thread: a side chat or a subagent you delegated has a composer, a subagent
the agent started is read-only, and a thread on a linked machine is read-only
with **Connect to interact**.

Other thread links open in the main view as before.

On mobile these threads open in the inspector on layouts that have one, where
Maximize fills the screen, and full screen everywhere else.

## Side chats

A side chat lets you ask a question about a thread without adding to it. It starts
with what the thread knows, and the thread keeps working while you ask.

On web and desktop, start a message with `/side` or `/btw`, then your question.
You can also choose **Side chat** from the **+** menu in the right panel. The side
chat opens as a tab there, with its own composer. Side chats do not show in the
sidebar. Find one again under **Side chats** in thread details, where it opens
[like a subagent does](#open-a-thread-beside-the-one-you-are-in).

A side chat works in the same folder as the thread and starts with the permissions,
model, and reasoning level shown in the thread's composer, including for its first
reply. Change them for an individual side chat in its composer. Later changes to the
parent do not change existing side chats.

To use what you learned, choose **Add to chat** at the top of the side chat, or type
`@` and a word from its title in the thread's composer. The thread's message gets a
link to the side chat, and the agent reads as much of it as it needs. This works
while the thread is busy, once you have sent a message in the side chat. An agent on
an external OpenCode server cannot read the link, so put the details in your message
instead.

Closing a side chat you never sent a message in deletes it. To delete one you used,
choose **Delete** at the top of the side chat. Deleting a thread also deletes its
side chats. Archiving a thread also archives its side chats and stops their work, and
unarchiving the thread brings them back.

On mobile, a thread lists its side chats above the composer. Tap one to open it and
answer its questions.

## Snooze until later

To change the choices in the snooze menu, open **Settings → Threads → Snooze options**.
Each option is a duration, such as 3 hours, or a time on a day, such as 9:00 PM
tomorrow. A weekday means the next one after today. Menus list the options soonest
first and hide a today option after its time passes. Saved with **All environments**
selected, the options apply to every connected environment, and the mobile app uses them too.

Choose **Snooze → Custom…** from a thread's menu to pick a date and time in your
local time zone, or a duration in minutes, hours, or days. Durations start when
you confirm; one day means 24 hours. On web and desktop, you can also snooze
several selected threads together. Choose **Wake thread** to bring a thread back early.

A snoozed thread keeps working and stays hidden until its wake time, even while
its agent wakes itself for background work. It comes back early for an approval,
a new question or ask, a failed run, or a message or answer you send. You can snooze an existing
question and answer when the thread wakes; the question stays unanswered.

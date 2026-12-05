# Follow-ups

Follow-ups are things worth doing later. Agents write them down when a thread leaves work for
another day, most often when you settle a thread, so the work no longer depends on your memory.
Each follow-up links back to the thread and message it came from.

Open **Follow-ups** from the sidebar or the command palette. On mobile, choose **Follow-ups** in
the workspace navigation.

When an agent mentions a follow-up in a chat, it shows as a chip with the follow-up's current title
and, once it's no longer open, its status. Click or tap it to open the follow-up. A follow-up kept
on an environment you aren't connected to shows as a plain link.

## What needs you, and what's ready

The follow-ups page sorts open follow-ups by who moves them next:

- **Needs you** shows each follow-up only you can move as a card: what it's about in plain words,
  the question with the agent's recommendation, the thread it came from and what it connects to.
  **Do what you recommend** accepts the agent's recommendation and starts a thread on it, and
  **Answer** starts a thread with your own answer as its first message. Urgent questions come
  first, then high ones. Within a priority, questions whose date came lead, earliest date first,
  and the rest follow, oldest first. **Snooze 30 days** moves it under **Later** and brings it
  back here a month later, and **Drop** closes it.
- **Ready to start** lists work an agent can do once you start it. A follow-up with parts shows how
  many are done and lists the open ones; **Start a thread** hands one thread the parent and its
  open parts. Questions stay yours to answer, and parts another thread took stay with it. Work
  that waits on something open says what it waits on, and within a priority the work that unblocks
  the most comes first.
- **Unsorted** holds follow-ups without a lane yet, until a scheduled tidy-up sorts them (see
  [Keep them tidy](#keep-them-tidy)).
- **Later** and **Checks** stay folded: follow-ups you moved to a date, and ones a date or an event
  settles.
- **Ideas** have their own view and are never counted.

On top, the page shows how many follow-ups were written and closed each week and how long the open
ones have waited. When the home has a map of your setup, it shows your machines with their services
and how many follow-ups touch each; choose one to see only those.

## Work with a follow-up

- **Start a thread** opens a new thread seeded with the follow-up and a link to where it came
  from. The follow-up shows that thread, and the agent closes it with its result when the work is
  done.
- **Done** and **Drop** close it. **Later** moves its date.
- A follow-up with a date comes back under **Back now** at the top of the follow-ups page when
  the date arrives, and a question comes back to **Needs you**. Follow-ups don't appear in the
  thread list.

## Write one yourself

- Select a passage in an agent's reply and choose **Follow-up** to keep it, with a link back to
  that message.
- On your phone, tap **+** in **Follow-ups**, or long-press the app icon and choose **New
  follow-up**, then type or dictate. The first line becomes the title.

**Graph** on the follow-ups page shows how follow-ups connect: parts beside their parent, dashed
arrows to what each one waits on, and the threads they came from or were picked up in. Switch
**Threads** off to see only the work.

## Keep them tidy

Agents keep follow-ups tidy themselves: they search before they write, update an existing one
rather than add a duplicate, and may define types with their own fields, such as a risk with a
severity. Every change is listed under the follow-up's history.

For a regular tidy-up, schedule a task in **Settings → Scheduled tasks** whose prompt asks an agent
to merge duplicates, close what turns out to be done, check the plain-language conditions and
write down follow-ups that settled threads left behind. Its thread shows what it did, and each
change appears in the follow-up's history.

When you start a thread that clearly continues an open follow-up, the agent is told about it.

## Lanes and expiry

Agents file each new follow-up in a lane: **you** when only you can move it, **ready** when an
agent can do it once you start it, **check** when a date or an event settles it, and **idea** for
an option nobody owes. They also write a summary for someone who never saw the thread and the one
next step. In lane **you**, the next step is the question for you and the agent's recommendation.

A follow-up in lane **ready** or **idea** is dropped after 30 days without activity. Your own
changes count, and so does an agent running into the same problem again, which also brings back a
follow-up that expired. Follow-ups in lane **you** or **check**, picked-up ones and ones without a
lane never expire, and a follow-up stays open while any of its parts is open.

## Share follow-ups across machines

Each environment keeps its own follow-ups unless the server's `T3CODE_FOLLOW_UP_HOME` names another
environment's id. Environments that name the same home share one store: agents on any of them read
and write it, and the app shows it once. Each of them needs Linked environments switched on and a
link to the home (see [Link another environment](./remote-access.md#link-another-environment)).

The app shows the stores of the environments you have switched on, so an environment mode that
switches between work and personal machines also switches between their follow-ups.

## Map your setup

Set `T3CODE_FOLLOW_UP_MAP` on the home to a JSON file that lists your machines, services,
repositories and outside services as `nodes` (`id`, `label`, `kind`: `host`, `service`, `repo` or
`external`, and an optional `parent`) with `edges` between them (`from`, `to`, `kind`). Agents then
name the parts of your setup a follow-up touches by their ids. The home picks up changes to the
file without a restart.

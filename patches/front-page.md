# A thread's front page

## Why this patch exists

Hauke lets agents run for hours and reads almost none of their messages. Each thread gets one page
that its agent keeps current: where things stand, what the agent needs, and what it decided alone.
They open that page instead of the transcript and answer on it. Upstream has pages (`html_render`)
but none that stands for its thread.

## Requirements

- A thread has at most one front page. `html_render` with a `headline`, one sentence, makes the page
  the front page; another call with a headline publishes that page's next version, so the agent
  keeps no id. `html_render_update` of the front page moves it forward and keeps its headline. It
  is an ordinary page otherwise: versions, saved state, its place in the timeline and the page
  index (patches/html-render-bridge.md, patches/needs-you.md).
- A scheduled run that publishes the front page with `html_render` has reported something, so its
  thread doesn't settle by itself as after a quiet run.
- The thread and its shell carry it (`frontPage`): the page's id, its newest version, the title, the
  headline, when it changed and when someone saw it. The version's index row, ask and front page
  land under the page's lock, before the tool returns, so no client lists a version early. Marking a
  version seen takes that lock too, because a client can hear of the version before the thread names
  it. Calls with a headline run one at a time per thread, so two first ones make one page.
- Seen belongs to the version and to every device, as for any page. A new version is new again.
  Seeing it is no activity: the server records it as a visit, which older apps decode.
- An answered ask keeps what the user picked (`ThreadAsk.answer`: the choices' ids, or that they left
  it to the agent), so every device can show the answer without the message that carried it.
- An objection is a message from the page whose record names the decision (`objectsTo`). It answers no
  ask, also when the page asks. It reaches a working agent in its turn under the same rules as an
  answer (`agentMustGet`), and the thread keeps it (`objections`) until that message is cancelled.
  Each message has its own entry, so a decision stays objected to while any entry names it.
  The page's saved state could not hold it: a page writes its whole map at once, so a page still
  open on another device would erase it, and open pages never hear of a change.
- A fork, a side chat and a subagent start without a front page and without objections. A thread
  that moves to another machine takes both along, since the capsule copies its row and its pages.

## Implementation

- `packages/contracts/src/threadFrontPage.ts`, stored in the thread's payload, because `redesign`
  takes no migrations.
- `apps/server/src/orchestration-v2/ThreadFrontPage.ts`: what a version, a look and an objection
  change. `thread.ask.page-version` carries the headline, so a version commits once;
  `thread.front-page.seen` is dispatched by `HtmlRenderBridge.markSeen`.
- `HtmlRenderReference.renderId` tells clients and the providers' result recovery that an
  `html_render` call published a version. An app from before it shows that version as its own page.

## Removing it

Remove this patch if upstream gives each thread a page of its own that its agent can design and that
takes the user's answers.

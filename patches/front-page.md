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
- T3's live parts are elements that every page can place: `<t3-status>`, `<t3-ask id="askId">`,
  `<t3-change id="PR number or URL">` and `<t3-decided>`. The app builds what they show from its own
  state, language, time zone and connection, and the page's script only draws it. So a part is never
  older than the app, and without a connection it says so instead of passing old state off as
  current. They look the same on every page: a closed shadow root, T3's own colors, nothing
  inherited from the page.
- Choices stay in the app until Send. A tap on an option picks it, and so does a tap on anything the
  agent drew with `data-pick="askId:option label"`. The app keeps the choice by ask and question, so
  the page's next version still shows it, and a question that replaced the old one never inherits
  it. Send goes out as a reply from the ask's own card does, through the outbox, bound to that ask.
  "You decide" is one of the answers. While the message waits, the part shows the answer from the
  outbox itself, so a message that is discarded brings the choice back.
- A page gains no power over the user's answers. `t3.send` could never answer an `ask_and_continue`
  ask, and page script still can't: a message for the parts carries a key that only T3's script in
  the page knows, that script passes on only trusted clicks, and the app writes the answer from its
  own ask and its own choice. An answer or an objection costs one click and counts toward the
  page's message cap, like `t3.send`. A page can still lay its own element over a part; nothing
  inside the frame prevents that.
- A part or an ask, option or pull request the thread doesn't have shows nothing to the user, and
  the publish tells the agent which ones (`htmlRenderPartProblems`). Outside T3, as in
  `html_preview`, a part stands in for itself.
- A page that shows an open ask with `<t3-ask>` raises none of its own, also when the agent passes
  `ask`. Agents pass both, and the same question would wait twice.
- A fork, a side chat and a subagent start without a front page and without objections. A thread
  that moves to another machine takes both along, since the capsule copies its row and its pages.

## Implementation

- `packages/contracts/src/threadFrontPage.ts`, stored in the thread's payload, because `redesign`
  takes no migrations.
- `apps/server/src/orchestration-v2/ThreadFrontPage.ts`: what a version, a look and an objection
  change. `thread.ask.page-version` carries the headline, so a version commits once;
  `thread.front-page.seen` is dispatched by `HtmlRenderBridge.markSeen`.
- Live parts: `packages/shared/src/htmlRender/parts.js` and `partsStyle.js` (in the page),
  `packages/shared/src/htmlRenderParts.ts` (what the app and the page exchange, and the publish
  check), `packages/client-runtime/src/htmlRender/parts.ts` (what each part shows),
  `packages/client-runtime/src/state/askAnswers.ts` (the unsent choices), `host.ts` (the key and the
  click), web `files/HtmlRenderParts.tsx`, mobile `features/threads/htmlRenderParts.ts`.
- `HtmlRenderReference.renderId` tells clients and the providers' result recovery that an
  `html_render` call published a version. An app from before it shows that version as its own page.

## Removing it

Remove this patch if upstream gives each thread a page of its own that its agent can design and that
takes the user's answers.

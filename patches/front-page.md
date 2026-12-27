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
  it to the agent), so every device can show the answer once the thread no longer holds the message
  that carried it. An option's id is a number made from its label. A counter would give a removed
  option's id to the next new one, and turn an answer on its way into an option the user never saw.
  It stays a number because a server from before counts on from the highest id, so a rollback works.
  An option keeps the id it has, so a pick made before the update to label ids still names it.
- A reply names its whole question (`AskReplyContextRecord.question`), and a notification carries it.
  Otherwise an answer closes another question that starts alike.
- A queued message whose words the user edits is their own from then on (`asOwnMessage`): it keeps its
  words, and what it answered or objected to passes on as when it is cancelled. Nothing can tell
  whether new words still pick the old option or still object. The agent closes the ask when the
  words answer it. Edit in a device's outbox makes a message the user's own in the same way.
- An objection is a message from the page whose record names the decision (`objectsTo`). It answers no
  ask, also when the page asks. It reaches a working agent in its turn under the same rules as an
  answer (`agentMustGet`), and the thread keeps it (`objections`) until that message is cancelled.
  Each message has its own entry, so a decision stays objected to while any entry names it. The list
  has no limit: only the user's own press adds to it, and an entry that fell out would free its
  message to be dropped unread and show its decision as never objected to.
  The page's saved state could not hold it: a page writes its whole map at once, so a page still
  open on another device would erase it, and open pages never hear of a change.
- T3's live parts are elements that every page can place: `<t3-status>`, `<t3-ask id="askId">`,
  `<t3-change id="PR number or URL">` and `<t3-decided>`. The app builds what they show from its own
  state, language, time zone and connection, and the page's script only draws it. So a part is never
  older than the app, and without a connection it says so, without taking the user out of a field they
  type in, instead of passing old state off as
  current: the status part for the whole page, or each open question and list of decisions where the
  page has none. They look the same on every page: a closed shadow root, T3's own colors, nothing
  inherited from the page.
- A tap in a page only selects, and T3 sends. A tap on an option, on Object, or on anything the agent
  drew with `data-pick="askId:option label"` selects or takes back, and the text field writes a
  draft. The app keeps the selections by ask and question, so the page's next version still shows
  them, and a question that replaced the old one never inherits them.
- One bar outside the frame (`PageSelectionBar`) lists what will go out in T3's words, the question
  with its answer or the decision objected to. Each row can be taken back, and one Send sends all.
  The bar belongs to the thread: it stands above the composer whatever the thread shows, and at each
  other place that shows a page with live parts (full screen, triage). A new place needs the bar
  too, or must not take picks.
- The answers go out as one message that names each ask, as a reply from an ask's own card does. Each
  objection is a message of its own, because the server reads one per message and binds no ask to
  a message that objects. Both wait in the outbox while offline.
- The message that carries an answer decides what every part and the bar show of it, in its own words:
  while it is in the outbox, then as an accepted reply that the thread has yet to show
  (`pendingAskReplies`, which the outbox tells before it drops the message, on the web in every tab),
  then as the thread's message that the ask names (`answeredBy`). No timer guesses when it arrived.
  Sending moves the selection into the message, once the outbox has saved it. What is selected is
  therefore a draft that no part calls sent, and a message the user edits or discards leaves no copy.
- A refused answer or objection has one place, the outbox, on the web and on the phone, also after a
  relaunch. The bar doesn't list it, and the page shows it as not delivered, in the message's words.
  Two places with a button each sent it twice, out of order, or lost half of a batch. A card above the
  composer, and at each other place that has the bar, shows all it says. Retry sends the same message
  in its old place, and what the user wrote after it waits. Discard ends it. Edit takes it out and
  selects its answers again (`takeBack`), and an answer whose question or options changed since goes
  to the composer in the user's words.
- Every place that offers an ask's options asks `isAnswered` first, so none offers a second answer
  while one is on its way, refused, or already in though the thread's lists still call the ask open.
- What a page can do: while the user is using it, its script can select anything, also what the user
  never tapped, and word a decision as it likes. It can't send an answer or an objection, press
  Send, or change or cover the bar. That leaves the user reading the bar as the check, so the bar
  sends only what has stood there: in a list longer than the bar, its button first leads through the
  rest, a screen at a time, and Send waits visibly for half a second after each change and once the
  list's end comes into sight, so a double tap on the last step sends nothing. A new or changed row
  takes the list back to its start, because it may stand above what is in sight. An ask with
  options takes no written answer, and a written one has a length and no long gaps. `t3.send` is separate: one click in the page sends one message in the user's name, which
  answers the page's own `ask` but never one from `ask_and_continue`.
- T3's script stands right after the doctype, before anything of the page, so no page script runs
  ahead of it.
- A part or an ask, option or pull request the thread doesn't have shows nothing to the user, and
  the publish tells the agent which ones (`htmlRenderPartProblems`). Outside T3, as in
  `html_preview`, a part stands in for itself.
- A page that shows an open ask with `<t3-ask>` raises no new one of its own when the agent passes
  `ask`, and the tool result says so, also when that ends the question the page asked before. Agents pass both, and the same question would wait twice. An
  ask the page already has stays while its versions pass it again.
- A thread with a front page has Page and Chat in its header, and on the phone in the row above the
  composer, because a phone's header has no room for them beside the title. It opens on the page while the page is
  new to the user, else on the chat. That is decided once per opening, so a version published
  meanwhile never takes the chat away. An app that starts from its cache decides again when the
  server has answered, but never takes the page away. A link to a message opens the chat at that
  message, and find opens the chat and leaves it open. Sending from the composer shows the chat once,
  so a send that fails later moves nothing. In the chat, a dot on Page marks a version the user
  hasn't seen.
- Where a thread shows without a header, such as a side pane, it shows the chat, because nothing there
  would lead back from the page.
- The page keeps the reader's place by thread while they look at the chat.
- On the page, a new version loads behind the one on screen and takes its place once its parts are
  drawn, at the same scroll position and with the choices kept. If the reader changed the page's saved
  state meanwhile, it loads once more behind, and then in place, so it never saves over a later
  change. One that can't load leaves the page on screen, which says so and offers Retry.
- What the agent stopped for stands on the page as T3's own card, the one the chat shows, because the
  agent can't update its page until the user acts: approvals, questions, secrets and links.
  `t3-status` then says that the agent has stopped. The bar that names an open ask above the composer
  is left out while the page itself shows that ask.
- On the phone, approvals and questions keep their place at the composer, which stays below the page;
  secrets and links stand above the page. The page ends above everything that lies over it, and a
  field the user types in stays above the bar while the bar grows with the answer.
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
  `packages/client-runtime/src/state/pageSelections.ts` (the selections, the bar's rows and what
  they send and take back), web `files/HtmlRenderParts.tsx`, `chat/PageSelectionBar.tsx` and
  `chat/DurableOutboxStrip.tsx`, mobile `features/threads/htmlRenderParts.ts`,
  `PageSelectionBar.tsx` and `RefusedAnswers.tsx`.
- The view: `packages/client-runtime/src/state/frontPage.ts` (what a thread opens on), web
  `chat/ThreadFrontPage.tsx` and `ChatView.tsx`, mobile `features/threads/ThreadFrontPage.tsx` and
  `useThreadView.ts`, with the switch in `floating-working-control.tsx`.
- `HtmlRenderReference.renderId` tells clients and the providers' result recovery that an
  `html_render` call published a version. An app from before it shows that version as its own page.

## Removing it

Remove this patch if upstream gives each thread a page of its own that its agent can design and that
takes the user's answers.

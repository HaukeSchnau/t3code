# Needs you

## Context

The user starts agents and leaves, and comes back when a thread needs them or is done. Upstream
shows a turn that ended on a question in prose as the same Completed as finished work, keeps a page
that waits for input under Working, and treats opening a thread as handling it. Only the question
tool avoids this: its thread leaves Working and shows Awaiting Input until answered. But it blocks
the turn, and other agents' messages queue behind it, so a coordinator wrote "waiting on you: ..."
into a message instead, which reached nobody.

Until 23 December 2026 a text-generation model read each finished turn and raised an ask when it
guessed that the turn waited on the user. From 5 to 23 December it raised 82 on one host, and the
maintainer dismissed 41. Of the 82 endings, 30 were real and new, 26 repeated an open ask or
reminded of one, 12 were wrong and 14 unclear; 8 long coordinator threads raised 52. Agents now
declare what they need, and nothing reads their messages for questions.

## Required behavior

- An ask is something an agent needs from the user, stored on the thread with a start and an end.
  Visiting the thread never ends it; acting does.
- Asks have two sources. A `turn_end` ask belongs to a run of a top-level thread: its agent declared
  it with `ask_and_continue`, or the run lost a question (`lostQuestion`) or failed (`failedRun`).
  The source keeps the name it had when a model read turn ends, and a declared ask is one without
  either field, because older clients decode the union strictly: they show all of them as ordinary
  questions. A `page` ask is a page asking its reader for input: `html_render` and
  `html_render_update` take an optional `ask`, one line under 120 characters (longer text is cut),
  and an update with `ask: ""` withdraws it. An update without `ask` leaves the page's ask as it is.
  A page has one ask under one id while it waits, and an update can ask a different line in it. **An
  ask whose text changes is a new question under its old id**: `raisedAt` moves to the change, so its
  age, its place in the lists, its alert and its reminder start again, and the thread returns to the
  inbox. The same text again changes nothing, whichever run sends it. A reply answers an ask only with the line the user saw
  (below), so an old "Approve the npm release?" never answers "Rotate the registry token?".
- `ask_and_continue` returns at once: it neither blocks the turn nor holds queued messages. It takes
  the full question (`ask`), a short name for it (`header`), its `background`, and up to five
  `options`, each a label with what happens if the user picks it, one or several of them
  `recommended`. The contract also has `multiSelect`, but the tool leaves it out until a client can
  send several choices. It refuses a question without a header or
  a background, since the user may not have read the thread. It returns the ask's id with every open
  ask of the thread. A thread can
  hold several, and one never replaces another. The same text as an ask that is open returns that
  ask and raises nothing. With an `askId` it changes that open ask, which keeps its run, or withdraws it
  when `ask` is empty. New text makes it a new question, as on a page; new options, background or
  header alone change it in place. Any open ask of the thread can be
  withdrawn, but only a declared one changes: a page's line belongs to its versions, and a lost
  question's and a failure's to their run. An `askId` that is unknown or no longer open fails and
  says what became of the ask. Raising needs a running turn. A thread the user's lists do not show
  (a subagent, a delegated task, a side chat) is refused and told to report to its parent.
- An answer reaches a working agent in its turn. Every client queues a reply that names an ask,
  installed apps too, so the server decides (`runTakingAskAnswer`). An answer may come late but
  never get lost, so in doubt it stays queued: it steers only into a live session whose provider
  reports when the agent read a steer (Claude, Codex), and never into a turn that would cancel tools
  or restart for it, compacts in any form, waits on a request or a `request_secret` card (a steer
  cancels the card), or has declined it already, nor past a message the user queued earlier. Until
  its message arrives, `ask_and_continue` returns the answer in `answeredAsks`, so an agent that
  looks at its asks never takes an answered one for gone.
- An answer that Stop drops before the agent read it opens its ask again, as cancelling it in the
  queue does. The provider's own "dropped" receipt doesn't settle such a steer (`answeredAnAsk` in
  `ProviderEventIngestor.ts`), as for a launch notice, so `requeueUnreadSteers` decides: after Stop
  the ask opens, and after a failure or a restart the answer runs as a turn of its own.
- A question survives its session. A question-tool request (`user_input`) that a provider failure
  closed becomes an ask on a top-level thread once its run ends `failed`, or `cancelled` by a
  restart that came before the failure was written. The failure marks the request
  (`closedByFailure`) in the transaction that closes it: a session released for a runtime error,
  or a provider turn that ended `failed`. Claude's SDK aborts a question's callback both when
  Claude withdraws it and when the query closes (its process died); only a withdrawal closes the
  request there, and the session's end closes the other. So a question the user answered, the
  agent withdrew (also when the run fails later), the user stopped, or a restart kept pending for
  an answer by message (`ProviderRuntimeRecoveryService`, so the question card stays) never
  raises, and neither does one whose run went on to complete. The ask has the first question as
  its line, a single question's options (two to five, not a multi-select, none when a label is
  too long to send whole, since a choice sends its label), "The agent's session
  ended; answer to resume." as its why, and `lostQuestion`: the request, every question with its
  options (`question`), and when the run failed. Past the quote's 4,000 characters only the
  descriptions shorten, all to the longest length that fits, so the reply keeps every question
  and label; when not one character of each fits, the descriptions go. Each question raises once,
  so Skip sticks, and not once the user wrote after the run ended. A reply still queued
  then answers the ask instead, as if the ask had been open when it arrived; cancelling that reply
  opens the ask. Neither read counts a command (`isSlashCommand`: `/compact`,
  `/compact <instructions>`, `/goal`, a provider's own), which answers no ask; the store runs that
  same function over the rows it reads. An archived thread's question still goes to the decider,
  which drops it and records
  the raise, so unarchiving never brings back an old question.
- No message stores a lost question. When the server builds a message's provider input, at a
  turn's start or a steer, it quotes each lost question whose ask that message answers
  (`answeredBy`). A reply sent from the ask reads as its answer, followed by the question its tool
  call never answered, only while its record binds it as the server stamped it: the ask's line,
  open when the reply arrived. A record stamped `replaced`, `missing` or with an ended status never
  reads as the answer. Any other reply gets a reference in front, on a line of its own with a blank
  line before the reply so Markdown that opens the reply (a code fence) stays Markdown, that tells
  the agent the reply may answer the question, then the question in full. So the quote goes
  wherever `answeredBy` goes: to the reply typed while the ask was open, the queued reply a late
  raise binds, and the reply a cancel or an edit into a command hands the ask to; an edited reply
  keeps it, as any message of the user's would. A reply whose turn failed before the agent got it reaches a later turn as missed
  history, which quotes it the same way, unless that turn sends the reply itself. A lost question
  passes only to a reply still queued, since the question travels with it and a starting run may
  have built its input already, so a cancelled reply's lost question opens again rather than go to
  a reply that started. Its ask stays past the resolved asks' limit while the reply that answers it
  waits to run, since delivery reads the question from it. A reply that names another ask leaves
  lost questions open. A quote stored on the reply drifted from the
  ask in every review round (edits, the cancel hand-over, the 200-record limit, commands, the
  shell's bindings), so nothing stores it. The question's end and the run's end
  land in either order, so both trigger the check, and a start raises what a crash kept from being
  raised. On srv-2 all 15 questions lost in the first weeks were `cancelled` live requests in
  `failed` runs.
- Lost questions keep an existing wire shape: an older client reads the ask as its run's
  `turn_end` ask and ignores `lostQuestion` and `closedByFailure`, so it shows an ordinary question.
  Thread
  lists don't carry `lostQuestion`; the triage card (web and mobile) and the web ask line read it
  from the thread's detail and show every question with its choices under the line.
- A message the user writes closes no ask by itself. An ask ends when a reply sent from it arrives
  (its card, the ask line, a notification, its page's `t3.send`), when the user chooses No reply
  needed, when the thread is settled, when the agent closes it as answered or withdraws it, or when
  a newer failure takes a failed run's place. Until 25 December 2026 any message ended every open
  ask, so "what five questions?" lost five decisions and the agent was told they were answered.
- The agent gets the asks that were open when the user wrote, with their ids, after the user's text
  at a turn's start or a steer (`withOpenAsks`), and closes those the message answered with
  `ask_and_continue({ answered: [ids] })`, a page's ask too. A mistake now leaves a question on the
  screen, which one tap ends, where it used to lose a decision without a trace. `answered` closes
  nothing when one of its ids is unknown, and skips asks that ended since.
  Only a message the thread's owner wrote on their own brings the list. A reply sent from an ask, a
  page's send and the answer to a question card say what they answer, so a list of the other asks
  would invite the agent to apply "Yes" to one of them, and a guest decides nothing for the owner. A
  restart that carries earlier steers brings it when any of them is such a message. An ask can quote
  a page or an issue, so its text is escaped: it neither ends the list nor names a command.
- Two asks still end with any message: a failed run's, since the message restarts the run, and a
  lost question's, since the message carries the question to the agent.
  Messages from agents, the server, notifications, delegated results, scheduled prompts,
  continuations (Resume, automatic retries), commands (`isSlashCommand`) and messages with no text,
  attachment or context end not even those, and bring no list, nor does a command with attachments. Clients send `/compact` just ahead of
  a reply to a stale session, so it must leave the asks to that reply.
- Skip means: don't do it and don't ask again. Settling the thread ends its asks too, but declines
  nothing: the user is done with the thread, and may still say yes in it. Skipping wakes no idle agent. The agent hears of it at least once: told twice, a skip costs a line;
  told never, the agent does what the user declined. So the ask carries what is still owed, and nothing
  infers it from the thread's history, which a start reads only in part:
  - `skipToldIn` is there from the skip on, as null. Every prompt of the conversation names the skips
    still owed (`skippedAsksNote`) and leaves its attempt there once the provider took it
    (`thread.ask.skips-named`). A prompt that was dropped, failed or replaced by a restart never
    completes, so the next one names the skip again.
  - `skipHeardIn` takes its place when that very attempt completes (`withHeardSkips`). A rewind of that
    run owes the skip again (`asksAfterRewind`).
  - `outOfContext` marks an ended ask the agent doesn't know: from before a cleared conversation
    (`threadAfterClear`, in the commit that starts the run, so also when that run stops or fails), or
    asked in a run since rewound. Nothing is owed on it. A rewind of the clearing run brings it back. An
    ask still open is never marked, since the user's next message names it to the agent (`openAsksNote`),
    who then has to hear of a skip too.

  A steer names what the turn's prompt didn't and records nothing, since it can go unread; several
  steers in one turn repeat it. A command's prompt and a scheduled run's own session name nothing. An
  ask still owed stays outside the budget of resolved asks. A failed run's ask owes nothing, since T3
  raised it, nor does an ask dismissed before the field existed. An agent that rewords an open ask keeps
  its id, so a menu opened on the old words skips the new ones: that errs on the side of not doing it.
  A rewind the provider did by itself leaves the asks as they are.

- Cancelling the queued reply that answered asks passes them to the user's next reply sent after
  the ask (a reply bound to an ask takes only that ask, and only while its run is still queued, so a run that started, failed or ended keeps what it was told), or opens them again when there is none, because the agent never got the reply.
  Editing the queued reply does the same for each ask it no longer answers: its words are the user's
  own then (`asOwnMessage`), which answer what any message does, and a command answers no ask. An ask
  stays as it is when a newer ask of the same page, or a newer failure, open or ended, took its place;
  a declared ask has no such place, so it always passes on or opens. A bound reply that takes an
  ask this way is stamped again in the same commit, so the agent reads it as the answer.
- A lost question's or a failed run's ask lands only while no user-authored message arrived after
  its run ended, so a late raise never asks what the user already answered. A queued reply cancelled
  before it ran does not count.
- A new ask brings a settled thread back. Open asks block auto-settle. A snoozed thread stays
  hidden with asks it already had, and wakes for an ask raised after it was snoozed.
- A thread made from another thread's state (a subagent, a side chat, a fork) starts with no asks:
  what its source's agents asked waits on the source. Forks once copied them: an open copy kept a
  subagent from auto-settling on an ask its parent had long answered, and a user's fork listed
  its source's open asks as its own, under the same ids. Migration 174 clears those copies: an ask
  on such a thread that was raised before the thread existed and either has the id of an ask its
  source still holds or names a run or page of another thread. Asks a thread raised itself stay,
  and so do asks whose owner can't be told.
- Clients decide what a thread needs with one rule, `threadNeedsYou`: the thread's own approval,
  question or secret/link request first, then a subagent's request, a guest's message, and the
  oldest ask. Run state does not matter, so a working thread whose page asks still needs the user.
  A failed run is a need only through the `turn_end` ask with `failedRun` that the server raises
  when nothing resumes it (patches/run-endings.md).
- An ask is written for someone who has not read the thread. It is one question in the question
  tool's shape: `header`, `text` (the question), `why` (the background), `choices` and
  `multiSelect`. Each choice has an id that a changed ask keeps with its label, so an answer names a
  choice and not its words. `options` repeats the labels for apps from before `choices`: they show
  the question, its background and one button per label. Thread lists carry the labels alone.
  Everything but the text is optional, so page asks and older asks show their line alone. A reply
  quotes the first 120 characters of the text (`threadAskLine`) and, like a push, carries all of it,
  which is what the server compares. An app from before December 27, 2026 sends the quote alone: its
  reply to a longer question reaches the agent and leaves the ask open, because the quote also fits
  another question that starts alike. Apps from
  before `options` and `why` read the shell and thread without them, and drop a reply's `ask`
  context record, showing its reference as an unavailable chip that reads "Answer to: ..." (checked
  by decoding with the base's contracts).
- A reply sent from an ask (its triage card, an option on the thread's ask line, its notification)
  carries an `ask` context record with the ask's id and line, as a page's send carries its render
  id. When the message is dispatched, the server stamps the record with how the ask stood
  (`status`, `missing` when the thread no longer has it); clients' stamps are overwritten. An ask the
  message itself answered (`answeredBy`) is stamped `open`, as it stood when the reply arrived, so
  a stored reply the server delivers again (an unread steer, a steer that came too late) reads the
  same. The
  agent reads that the reply answers that ask, and for an ask that had ended, that it answers an
  older ask and must not be applied to another step. The reply answers only the ask it names:
  other open asks keep waiting, and it does not count as a reply that came after a run, so it stops
  no lost question's or failed run's ask. A reply without the record closes
  only a failed run's or a lost question's ask.
- The record carries the ask's question as the user saw it (a notification reply names the question
  the notification showed). The reply answers the ask only while it is open with that same question;
  an open ask whose question changed since is stamped `replaced`, so the agent is told the reply answers
  the earlier decision it quotes, and the ask keeps waiting (`withAskReplyStatus`,
  `boundAskReplies`).
- A page's send (a message with an `html-render` record) answers at most the page's ask, and only
  with the line its version showed, on every path: the timeline's page, the page opened from an
  ask, a triage card, full screen. The page tool records each version inside the publish, holding
  the page's lock (`HtmlRenderIndex.withPage`): first the page index row, then one
  `thread.ask.page-version` command, which raises, changes, withdraws or keeps the page's ask and
  records on it what the version showed (`ThreadAsk.shown`, the newest 50: the line, or none);
  then the provider recovery record. Every write of a page's index row and ask holds that lock.
  From the index row on, the publish cannot be interrupted and the stored version stays. Readers
  pair a version only with the line its ask recorded for it: the page list lists a page's ask
  only when its newest version recorded the ask's current line (also for its `asks` filter and
  the waiting order). The server names the version paired with a page ask's current line on the
  ask clients receive (`source.attachmentId`: the newest version that showed that line), and every
  client surface that shows or opens a page beside its ask uses only that version: the triage
  card on web and mobile (`needsYouPageFrame`, from the timeline, else titled from the index) and
  the web ask line's Open and Jump to it (`askPageVersion`, `requestHtmlRenderVersion`). Without
  it, the card says to open the thread and the ask line offers no page. The web Pages list opens
  the version it lists: in the timeline's frame when that frame holds it (`htmlRenderVersionRow`),
  else in the page dialog. So a version listed before its ask, or whose ask failed, shows no
  decision; a sync that fails fails the publish with an error the agent sees, and on an
  archived or deleted thread the orchestrator refuses the command. A thread capsule copies the
  rows as they are, and the list pairs them again when read. The tool reads `ask` from its own
  call, whatever the provider wraps it in (OpenCode's code mode calls it from code with the same
  arguments). The page host names the version shown (`versionId`), and the server binds the send
  by it (`withPageAskBinding`): to the ask of the same page that recorded the version, with the
  line it showed, whatever ask the client named. A version that showed none, or that no ask
  recorded (older than the list, shown before the page asked, or published before versions were
  recorded), answers no ask; such an older open ask waits for the agent's next version or another
  answer. Like a bound reply, such a send moves past nothing else the thread waits on
  (`isAskBound`, the latest-reply reads, link cards). A send without `versionId`, from an app
  before this change, answers the page's open ask.
  The record's label states the decision ("Answer to: ..."), so a server from before the record,
  which drops it, still shows the agent what the reply answers. Clients show the record as a chip ("Re:" or "Older ask:"). A reply that answers a lost question it was not sent from gets the same "Re:" chip from the thread's asks, whose detail says the question was still open, as the agent reads it (`withLostQuestionReferences`, `askReplyStanding`).
  A typed reply or an option from an ask on web and mobile goes out through `replyToAsk`, which
  takes the ask (triage card, the web ask line); a card whose ask is gone sends nothing. Web and
  mobile tell the user when the server's stamp says the ask had ended: the outbox reports each
  message it delivered, or one the thread already shows after its acknowledgement was lost, and
  a message bound to an ask or sent from a page goes into `makePendingAskReplies`.
  `AskReplyNotices` at the app root reads `askReplyOutcome` from the accepted message by id (the
  thread holds it from acceptance on, also while its run waits in the queue or after it was
  cancelled), also after its card or triage is gone; it reads eight at a time and keeps the rest
  waiting. A message the outbox dropped is never watched, and a deleted thread ends its watch.
  The store hands each reply out once (`claim`), so a remounted watcher does not tell twice.
  Mobile shows one dialog at a time once no other dialog is on screen (`makeNoticeQueue`,
  `Dialog.whenIdle`), since a new Android dialog replaces the one on screen; one replaced before
  it was read comes back.
  While the environment is offline, a typed reply or option says "Queued as ..." from what the
  client knows. The phone posts "Sent as the answer to an older ask" when the reply endpoint
  returns `olderAsk` (mobile shows it in a dialog, as it has no toast).
- T3's agent instructions tell agents to use `ask_and_continue` for a decision, approval or answer
  when they can go on, or while other agents still report to them, and their question tool when they
  can't. They say that a question or "waiting on you" written into a message reaches nobody, and
  that an open ask is not repeated in later reports.
- Web and mobile lists open with a **Needs you** section above Pinned: every listed thread that
  `threadNeedsYou` reports and that is not archived or snoozed, the one waiting longest first and
  needs without a start time after them. Settled and pinned threads count too. A thread there is
  not repeated in Pinned, the inbox, Working or Settled. Rows are cards with the ask's decision, the
  first question an agent stopped for and how many it asked (`pendingRuntimeRequest.question`), or
  the request kind, under the title (the web row's hover card adds its why and options), and a rule
  closes the section. On web the header collapses like
  the other shelves (open by default). A thread that waits only on questions, all of them a week
  old, sits in a folded **Older** group at the section's end (`needsYouIsOlder`,
  `olderQuestionsAt`). Age closes nothing: the row keeps its question, options and Skip, triage
  deals it after the others, and a new question brings the thread back. A snooze that covered a
  question starts its week again when it ends. Approvals, secret and link cards, a subagent's
  request and a guest's message never fold, because an agent or a person is stopped behind them.
  Older threads leave every count, the watch's list and the morning summary. The section takes no drops; its rows drag out only as chat
  context, like Working. Asks make the row status read Input, like a question, even while the
  thread works, so a web notification for "Input needed" also fires when an ask is raised.
- **Skip** dismisses the ask a view shows, from the web row (hover and context
  menu), the thread header menu, and the mobile row (the swipe action that replaces Settle, and
  the long-press menu). It sits next to Snooze. Upstream's `apps/mobile-nitro` has no such
  button, so its row leaves out a swipe it can't show.
- The thread view shows the thread's oldest open ask when the thread has no request of its own:
  on web as the attention line at the end of the timeline, on mobile in the status pill above the
  composer. On web a `turn_end` ask shows its text; a page ask reads "<page title> is waiting for
  you" with Open (the page's full-screen dialog) and Jump to it when the loaded timeline holds the
  page, and "A page" otherwise. A `turn_end` ask's why is the web line's detail, and its options
  are buttons that send the option as the reply to that ask, once: the options wait until the user
  discards it or the ask ends (`isAnswered`, patches/front-page.md). The mobile pill shows the ask's text
  with a page or question icon, and tapping it opens the thread's Needs you card with the why,
  the options and a reply box, also for a snoozed thread or one the list's filter hides. Both offer Skip for that one ask. On mobile, background work the user can stop keeps
  the pill until it ends, because the pill holds its only Stop.

- Pages: the server indexes every page `html_render` shows (one row per render, keyed by its first
  version's attachment id) with its title, first and latest publish time, newest version and version
  count. Pages shown before the index existed are not backfilled: finding them would scan the turn
  item table, which runs to gigabytes, at startup. `html_render_update` of such a page reads that
  thread's tool calls for it and indexes it with the new version, so a failed update indexes
  nothing, and refuses an id that was never a first version shown in the thread.
- A page is seen once a client showed its newest version, loaded, in view for 1.5 seconds while
  the tab or app is in front with the focus: at least half of the page on screen, or it covers half the
  screen (a page taller than two screens is never half on screen). Opening it full screen sees it
  too. Seen is stored on the server, so
  every device agrees, and only for the version the reader saw on a thread that still exists. A
  new version clears it.
- Clients list pages by thread, waiting pages first so the list's cut never hides one, or across
  threads filtered to pages that ask, unseen pages or all, newest first and paged; each batch starts after the previous batch as it stands now. Each row
  carries the thread's title and the page's open ask. A change stream, per thread or for all
  threads, sends the page count and moves on when a page is published or seen, or a thread with
  pages has its asks, title, settling or deletion change; a list reloads only on changes in its
  scope.
- The web thread header shows **Pages** with the count and how many wait, in a popover grouped as
  waiting, new and seen; a page the loaded timeline holds scrolls into view, an older one opens
  full screen with the bridge it answers through. The closed chip reads the count from the thread's
  change stream and the waiting count from the shell's open asks; the rows load when the popover
  opens. Mobile shows the same entry in the thread screen's status row and opens a sheet. A
  **Pages** view lists every thread's pages: on web at `/pages`, from the sidebar footer and the
  command palette; on mobile as a screen opened from a row at the top of the Follow-ups tab and
  from the command palette, so the app keeps four tabs (a fifth turns on tab customization, and
  the Android tab bar shows no header actions).

- Triage goes through the threads that need you one card at a time: the threads the Needs you
  section lists, in its order. It follows the section's filters and snooze rule: on web the
  sidebar's environment filter and its project filter (`resolveSidebarProjectScope`, shared with
  `Sidebar.tsx`; a chosen project that has not loaded yet scopes to no thread, not to all); on mobile the list's environment and project
  filters, read from the list's own layout (`buildThreadListItems`) under the scope the lists
  resolve (upstream's `resolveHomeProjectFilterScope`, which reads a legacy per-environment scratch
  key as "No project"). A search hides the section on both, so no search applies. A card shows the project, the thread's title, how long it waited,
  the need's text with the ask's why and its options (each sends itself as the reply to the ask;
  a typed reply is bound to the ask that was on the card when the draft started, also once a
  newer ask or a question of the agent took the card, which the draft then never answers, and the
  card says "Your reply answers an earlier ask"; an answer typed for a question goes only to that
  question and stops sending once it ends; `needsYouDraftTarget`, `needsYouReplyTarget`). A page's
  send from a card, also full screen, names the version shown, and the server binds it to the ask
  that version raised, the agent's newest message as Markdown, the page
  inline for a page ask (newest
  version, answering through the page bridge; looked up in the page index by thread and render id
  and mounted under that id when the loaded timeline does not hold it), and a single question's
  options. A reply box sends a
  user message, which ends the thread's asks; for a single question it sends a typed answer when
  the question allows one, built by the thread's own answer builder. Approvals, requests,
  questions with several parts and questions with text to edit (`initialAnswer`) list what they
  wait on and open the thread to answer. Actions: open the thread (pushed on both mobile
  platforms, and Android's thread Back pops to the deck below it), snooze for an hour, No reply
  needed (only with open asks).
- The deck stays on its card while other threads come and go. When the card's thread stops
  needing the user (answered elsewhere, dismissed, snoozed), the first card after it that is still
  there comes next, then the first card that was not before it, else the last. The reply typed on a
  card stays with its thread for the session; a send that lands clears it only while it still
  holds the sent text, also after triage closed; an answer cut off by an interrupt may not have
  arrived, so it keeps its draft, without an error. Replies and the page's sends go through the
  client's command outbox (web's durable outbox, mobile's thread outbox), so one sent offline or
  cut off on the way arrives once. A thread's send stays pending while the outbox has not yet read
  what it saved (`loaded`), while the send is handed over and then while the outbox holds a message
  for the thread (`holdsThread`), so Send and the question's
  options stay disabled until it settles, also across closing and reopening triage and after a
  restart that restored the message. A card whose thread shows another page starts that page at
  its newest version, without the last page's load failure. A reply takes the thread's model and
  modes as they are when it arrives, so one that waited offline never undoes a change made on
  another client meanwhile. A page's `t3.send` on a card shares the per-thread rule, also once the
  page is expanded full screen: while a send is pending it rejects with a message the page can
  show, and the page may try again. An empty deck says "Nothing needs you" with a close button.
- Web and desktop: triage is the `/triage` route, shown as an app modal over the last view like
  Settings and Usage, so `Esc` and the close button return to it, the view behind stays mounted,
  and the link works. Entry points: the `needsYou.triage` keybinding (`mod+shift+y` in desktop,
  `ctrl+shift+y` in macOS browsers and `alt+shift+y` in other browsers, since Firefox on Linux
  opens Downloads with `ctrl+shift+y`), the command palette ("Triage what needs you") and a Triage
  button in the Needs you header. Keys: plain `Enter` sends (`Shift+Enter` new line; no other
  chord and no IME commit sends), `o` open, `s` snooze, `x` Skip, `j`/`k` next and
  previous, `Esc` closes. Letter keys and `Esc` never act with a modifier, during IME
  composition, while typing in a field (there `Esc` leaves the field, under the same guard), or in
  a layer over the deck (a menu, the page's full screen view); a page's frame keeps its own keys. A
  held `Esc` acts once, so the one that left the field does not close triage.
- Mobile: a Triage screen (route `triage`) with the same cards, a sideways swipe between them (a
  cancelled swipe springs back and stays on the card), and buttons for Send, Open thread, Snooze
  1 h and Skip, opened from Triage in the Needs you header and the command palette.

### Notifications and the count

- An ask's alert on the phone reads its decision, `Options: ...` and its why, and carries the
  ask's id and decision (`askId`, `askText`) so the Reply action answers that ask, also from the
  watch and once the thread no longer keeps the ask (patches/notification-replies.md); so does
  its reminder.
- Notifications mean "your turn". Web, desktop and the iPhone notify when a thread starts needing
  the user (an ask, a question, an approval, a guest's message, a subagent's or side chat's request
  on its parent) and when a run fails, also while an ask is open. A side chat's own run ends
  notify too, as upstream's do. A run's completion
  notifies only when the user started that run: a user-authored message started or steered it,
  or it continues a run the user started (after restarts or usage limits, however many in a row).
  A run that a wake, a watcher, another agent or a scheduled task started, and that ends without
  an ask, is quiet.
- Alerts come from committed events, never from what a thread shows at some later moment. The
  needs-you service reads the orchestration event stream in order from a durable cursor and
  records each alert once, as a subject keyed by what it is about: `run:<id>` when a run the user
  started completes, `run:<id>@<epoch ms it ended>` when any run fails (a run whose workspace
  preparation failed runs again under its id, and each end counts on its own, while repeated
  updates of one end do not), `ask:<id>` when an agent asks, `request:<id>` for each pending
  question, approval, secret card or link card (a subagent's approval and a side chat's request
  on their listed parent), and `guest:<id>` for a guest's message. A link card stops waiting once
  the user writes in the thread again or a later run completes; a reply bound to an ask, and the
  run it starts, do neither (the shell's `latestUnboundUserMessageAt`, null when every reply is
  bound, used by the shell, its SQL, reminders and auto-settle through
  `userWrotePastLinkCardsAt`, which falls back to the authored time only for a shell without it). Every thread event whose
  payload is the thread carries its asks, so an ask also ends with an event that is not its own,
  such as settling. A visit's and a pull request link's events carry no thread. A
  later run, such as a wake queued right behind the user's, a hold, an archive or a reconnect
  cannot erase or repeat one. The first start puts the cursor at the current event and keeps its
  time: what started before it is history, also when a later event repeats it, so a deploy alerts
  nothing from before it. After that, a restart reads the events it missed. Before the cursor
  passes a run's end, the service stamps the thread's `returnedAt` (`thread.return`, a no-op
  when repeated). The cursor moves only once everything a batch of events calls for (subjects,
  return stamps) is recorded. A batch that fails, or a stream that breaks, is read
  again from the cursor, backing off up to a minute, while the minute tick goes on.
- One event never holds up the rest. An event of a type this build does not know, such as a row a
  newer build wrote before a downgrade, and an event whose payload lacks what the service reads of
  it (a visit's payload under a thread event once stopped every alert for a day and a half) are
  skipped with one log line each, naming its type and sequence; the batch goes on and the cursor
  passes them. A thread event is read in parts, each ask and guest message on its own, and any
  other event whole. A part whose reading dies on what it holds, such as an ask whose raise time
  is not a time, which the ledger could never write, is skipped the same way, and the rest of its
  event still counts: every later snapshot of the thread repeats that ask, and a new ask beside it
  still alerts. A part changes the batch only once all of it was read. A read that fails, such as
  a database read, still fails the batch, which is read again. The stream the service reads, from
  the cursor through the newest event and then live, hands back rows this build cannot decode
  instead of failing, a page per batch, also a row whose JSON, or its prompt anchor's, is torn.
- A watch outside the event reading, with its own minute timer and no part in the batches' lock,
  says when alerts are stuck: an event the service has not read for ten minutes (counted from when
  the watch first saw it, so a restart that catches up on old events does not count), ten minutes
  in which the watch's own read of the newest event failed or took over 30 seconds, or reading
  that failed five times in a row. It then sends one APNs alert, "Alerts are stuck", straight to
  every device with notifications on, past the ledger and the publication lock, without a count. A device in its quiet hours gets it after them.
  While the stall lasts, each device gets it again six hours after APNs took its last one. A
  device APNs did not answer gets it again a minute later, then twice as long each time, at most a
  quarter of an hour apart; the others do not. Alarms go out on their own fiber, so the watch keeps
  checking while APNs is slow, and an alarm the watch cleared meanwhile goes to no further device. The server's config carries `needsYouStalled` with when it began,
  in the snapshot and in a new snapshot each time it starts or ends, and web, desktop and mobile
  show each machine whose alerts stopped and since when. It stays while any event waits unread,
  also after partial progress, and clears once nothing does, the watch reads again and reading no
  longer fails. Reading works again once a read from the cursor caught up with the live events,
  also on a server where nothing new happened.
- Current state only decides whether a recorded subject still alerts: when it is recorded, when
  held work ends, and again right before each delivery. A Done, a failure or a reminder older than ten minutes no longer alerts; a need does while it is open. An archived or snoozed thread alerts about nothing, though a child thread's
  request still wakes its parent, and a failure after the snooze began wakes it, also when a later
  run such as a queued wake is the thread's latest. A need that ended no longer alerts: for a
  guest, that message was sent or dismissed, whatever other messages still wait; a secret card
  ends with its run, as in the shell. A
  completion does not alert when its run left an ask open: agents ask while the run goes on, so an
  ask the user answered or dismissed, or the agent withdrew, before the run ended leaves the run its
  Done and its return to the inbox, and one still open at the end takes the Done's place, also once
  it is resolved later (`askReplacedDone` compares the ask's `resolvedAt` with the run's end). A
  page's ask that run set takes it in any state unless the agent withdrew it. The completion records
  that it was
  superseded, for good, so Skip never brings it back, on the phone or on a browser
  catching up. It also does not alert once the user wrote in the thread or settled it, or while
  the thread waits on something else. A failure stays its own alert, except where a lost
  question's ask or a failed run's ask takes the place of the failure it was raised for
  (`lostQuestion.failedAt`, `failedRun.failedAt`): one alert per problem. A failure T3 resumes does
  not alert (patches/run-endings.md). That ask alerts where the failure
  would have: it goes to devices with failure alerts on as well as those with question alerts on,
  and since it is raised after the failure, it wakes any snooze the failure woke. While background work or a
  `t3_watch` watch holds a completion, it waits, also through an outage longer than ten minutes;
  its ten minutes count from the last minute it was seen held, so a long hold still ends in one
  alert, and one whose hold ended unseen, such as during an outage, alerts when it is first seen
  free.
- The ledger (migration 113) keeps the cursor, the subjects and one delivery row per device that
  wants a subject. Its table of runs to read (`needs_you_checks`) is unused and stays, so the release
  before 23 December 2026 still runs on the database. Subject versions,
  which browsers resume from, come from a counter on the cursor row, so pruning old subjects never
  hands a version out again. Each start prunes subjects unchanged for 30 days, but keeps needs
  still open and their reminders, so a long snooze still ends in a reminder and none reminds
  twice. One worker sends deliveries one at a time and checks each right before
  it goes out, once it holds the lock that badge and Live Activity requests share, so no delivery
  acts on state read for another or read before a request ahead of it. A thread
  has one notification, which changes as more happens in it: every alert about it has the same APNs
  collapse id (`thread:<thread id>`) and web notification tag, also from the host a thread moved to.
  It shows the newest alert and says how much more waits in the thread (`othersWaiting`), since an
  ask it no longer shows still waits. Each new alert sounds. An older alert of a thread waits while a
  newer one that still stands has or takes that place on the device (`nextDelivery`), so a burst sends its newest alone and a retry never puts an old alert over a new one. An alert that was
  replaced does not come back when the newer one ends: what it was about stays in Needs you, in the count and
  in the next summary. One the device never got is still owed, and goes out then. An ask that takes a failure's place is quiet on a device whose APNs
  accepted that failure. When a
  need ends (an ask answered or dismissed, a request resolved), its deliveries that have not gone
  out are cancelled. When APNs does not answer or no longer knows the push token, the delivery counts as failed and goes out again a minute later, to the token the device has then: a missed "your turn" costs more than a second buzz, and
  the collapse id folds the copies on the phone. Every APNs request has a fifteen-second deadline,
  after which its HTTP/2 session is closed, so a stalled badge or Live Activity update never holds
  up an alert.
- An ask, a pending question, approval or card, or a guest's message that still waits an hour
  after it started reminds once (`remind:<subject>`), each on its own. A need a snooze covered
  reminds an hour after the snooze ended, also when the user woke the thread early (the shell
  keeps `lastSnoozeWakeAt` after the wake clears the snooze). What comes due in one minute reminds once per thread. The server schedules reminders from
  current state each minute, so a restart after the hour still reminds, up to a day late, and a
  need snoozed for days reminds after its snooze, however long ago it started. It reads the
  thread again before recording one, so a snooze it has not seen in the events yet defers the
  reminder instead of using it up. An ask that opens
  again because the user cancelled the queued message that answered it reminds an hour after it
  opened again, also when the service reads the answer and the cancellation together, with or
  without the raise. An ask whose text changed alerts again, with a sound, and reminds again an hour
  later, also after its week: the ledger sees `raisedAt` past the time it holds, replaces the text,
  drops the old reminder and records the deliveries anew. Needs that were open before the first start do not remind.
- **A need is owed to a device until a notification that counts it was accepted.** Needs are asks,
  requests and guests' messages. An old question that was told says nothing about a new one beside
  it. What was accepted counts as told in memory at once, whatever the disk says, and is saved when
  the disk takes it (`NeedsYouLedger.settle`, `learn` in `LocalAgentAwareness`), so a full disk
  repeats no sound. A Done or a failure is news, not a need: it alerts within its ten minutes or not
  at all.
  - By day each need goes out as its own alert, as above, and is tried again each minute until APNs
    took it, however long that lasts. Its delivery belongs to the device, not to the push token.
  - In a device's quiet hours nothing goes out. A summary follows only when they held something back
    that still waits: a need's alert, or the reminder due an hour after it started (`heldBack`). The
    maintainer chose that on 28 December 2026, after a first morning with four summaries, two of them
    about questions from four days before. No alert of its own follows for what a summary counted,
    and no reminder for what they held back. An alert from the day that APNs had not taken when they
    began is tried again until they end, since no summary counts it. A summary APNs did not take is
    sent a minute later, also hours after the end.
  - The summary is one notification. Its title counts the threads. Its text has a line for each of the
    five newest needs, `<thread>: <what it asks>`, then "and N more". A line is cut by the bytes its
    JSON takes, so five of them always fit into the 4,096 bytes APNs allows; the count is never cut.
  - It counts all that waits on its server, the old too, so all that is kept of it is when the device
    took it. What started before then has been told and brings no other summary. One from the night
    that the server reads only afterwards goes out by itself.
  - What starts after the end alerts on its own. A summary that is late counts it as well, but never
    goes out because of it.
  - A need that has waited for 7 days takes no part in alerts, reminders and summaries. An approval, a
    card or a guest's message that old stays in Needs you and in the count, since only questions move
    to Older.
- **Every server sends its own summary, for its own threads, to every device registered with it.** The
  servers tell each other nothing about it. A linked environment's needs never alert, remind or
  appear in a summary here; under `sum` they count in the badge, and that is all. Each server's
  summary has its own place on the phone and the watch (`summary:<environment id>`), and its title
  starts with the machine's name, unless the phone said that it registers with this server alone
  (`onlyServer`). An app from before that field gets the name. The premise that one server speaks for
  all was tried and dropped: the others had to hand their needs over and trust that they arrive. In
  the 30 days before 27 December 2026 the night left something on 28 mornings, on one machine 12
  times, on two 10 times and on three or four 6 times, never more than 9 things on one machine.
- Quiet hours are 22:00 to 08:00 on a device's own clock, on or off, on by default. The phone sends
  the switch with its time zone when it registers (`quietHours` in
  the registration's preferences). It remembers what each server accepted, and sends it again
  when they connect while that differs, also to a server that took it before it
  knew of quiet hours and says it does now (the `quietHours` capability). A server that sleeps while the phone travels
  keeps the old zone until they connect. A browser keeps the switch in its client
  settings and asks for its time zone each time. An app from before them gets them on the
  server's clock, and a browser from before them gets no subjects during them on the server's
  clock, since it would sound. Approvals, failures, Dones and reminders are silent too, though a
  focused tab still shows its toasts. An alert sent before they start expires at APNs when they do;
  a phone that was off from before then until morning learns of it from the count. "Alerts are stuck" is asked again each minute and goes
  out once they end, if alerts are still stuck. All of it reads the wall clock, so a clock change
  needs no rule of its own.
- The device's night (`NightRecord`) is all that is kept for this: its switch and zone and since when it keeps
  them, when the night before a change of them ended, and when it last took each server's summary.
  Switching quiet hours off, or landing in a zone where it is day, ends
  the night at that moment. Hours only end nights that began to count after they were set, so a new
  phone, the first start of this version, or switching them on at noon sums up nothing. The server
  keeps it beside the registration, a browser in `localStorage`, both in the same shape and by the
  same rules (`packages/shared/src/nightSummary.ts`).
- The summary covers the server's own threads that count, from the same read. For one thread it opens
  that thread, else it opens Needs you without the list's filters, since it counted without them.
- Web and desktop present the same subjects. Each environment streams the subjects it published or
  resolved in the last ten minutes (`needsYou.subscribe`); a failed read of them is retried,
  never sent as none. A browser presents each subject at most
  once: it keeps the last version it saw per environment and claims each subject, by environment
  and id (two servers could name one alike), for two days in `localStorage` under a Web
  Lock. A claim holds for the text it presented, so a question that changed presents again. Only a
  tab that can present a subject claims it, through the channel it then uses: a toast in a
  focused tab, a system notification in a background one, a sound otherwise, and for reminders and
  the summary a system notification whenever those are on. With upstream's "Only when a thread needs
  you" on, a finished turn makes no sound and no system notification; toasts are their own setting.
  On macOS a system notification stays on screen when the window gains focus and closes once its
  thread opens, since withdrawing one before Notification Center delivered it leaves an empty
  banner. The Windows desktop app shows native notifications from its main process
  (`desktopBridge.threadNotifications`), which survive a page reload and return under the same tag;
  the page then closes those whose thread is gone, archived or filtered out, whose need ended, or
  whose finished turn was read. A returned one no longer says what it was about, so any need that ends
  in its thread closes it. The morning summary keeps its own tag, so a click on a returned one still
  opens all it named; a click that starts the app opens the first thread only. One it cannot deliver
  falls back to a browser notification.
  When the browser refuses a system
  notification it allows, a focused tab uses its other channels. It claims the subject once it
  presented it, so one whose system notification the browser refused stays for another tab. A tab that
  cannot present it tries again when it gains focus. A subject whose thread the tab has not loaded
  yet waits for it, and so does an ask the tab's thread does not show open: the shell can show the
  answer before the stream resolves the ask, or the ask after its subject. The version the browser
  saves stays before what waits, so a reload presents it. A tab saves a version only under the claims lock, once it presented, passed over or
  set waiting every subject up to it, also when several snapshots queue behind another tab's
  claims. It reads what waits under that lock too, and never presents a version that a newer one
  of the same subject, such as its resolution, replaced, also when a later snapshot no longer
  lists the subject. A waiting subject that a snapshot no longer lists, such as an ask answered
  and cancelled in one go, presents nothing. Before presenting, a tab checks its own view of the thread (archived, snoozed,
  hidden by a tag filter; a failure after the snooze began still presents), and the sidebar's project
  and environment filters: an environment hidden in the sidebar presents nothing, and the
  morning summary leaves it out, though the count still covers it. A run that ended on tool calls the provider blocked
  (`latestRunPermissionDenied`) presents as "Input needed" instead of a finished turn until the
  thread is opened, also when only needs notify; the server sends it as a completion that
  no background work or monitor holds back.
  A superseded completion
  is never presented: a browser catching up presents only its open ask, with a sound, or nothing
  when the ask ended. A browser that never watched an environment treats what it finds there as
  history. The browser makes its own morning summary, one for all the
  environments it shows, since it reads their lists itself. It counts as accepted once a tab showed
  it. A server that connects later with a need from the night brings it back once, with a sound. It ignores a `digest` from an older server. A tap opens what it counted, also when all but one
  were answered since.
- A server built before `needsYou.subscribe` reports the same orchestration protocol and answers
  that method as unknown. A tab then alerts about that environment from its threads as it shows
  them, as browsers did before for needs and failures: once when a thread starts needing the user
  (by thread and need, so the same need alerts again only after the thread needed nothing) and
  once per failed run. There are no reminders and no completion alerts, and what the
  tab finds first is history. An environment that answers the stream never uses this, and the
  choice holds until the page reloads.
- The inbox orders by `returnedAt`, which the server keeps on the thread: a run the user started
  ending, a run failing (`thread.return`, dispatched by the needs-you service when it sees the
  run end) or an ask being raised advances it, besides the user's own messages and unsettling.
  Quiet runs leave it alone. Any message still unsettles a settled thread when it is dispatched,
  so background work brings a settled thread back without notifying; a failure also does, unless
  the user settled the thread after it. Coming back counts as resuming the thread, so a pull
  request that finished before it does not settle it again, though upstream's auto-settle counts
  only user and agent messages. Idle compaction or a restart continuation that lands after a
  settle is skipped, since it would bring the thread back. Settling a thread with a queued
  completion wake cancels only the results that wake carried, as removing the wake from the
  queue does; upstream disposes the whole cohort so a sibling's late result can't unsettle the
  thread, but here that result should reach the parent and bring it back. Threads without `returnedAt` (older servers, history from before
  it) keep the previous rule.
- The count of threads in Needs you is state, not unread notifications. Web shows it in the tab
  title ("(2) T3 Code") and the favicon badge, desktop on the dock or taskbar icon (focusing the
  window no longer clears it). A server's count is its own threads, with its subagents' and side
  chats' requests on their parents. The phone registers the same way with every switched-on
  paired server, and each push-capable one alerts for its own threads. Whether a server's pushes
  set the app icon count and drive the Live Activity is that server's own setting, never the
  phone's choice: `T3CODE_APP_ICON_BADGE` (project parameter `appIconBadge`) is `sum` on the one
  server that stays on, `none` on the others, and unset counts the server's own threads. The fleet
  runs srv-2 as `sum` (deploy/alchemy.run.ts) and every other host as `none` (fleet's T3 module),
  because tower sleeps when idle and the count must not depend on it. A `sum` server counts the
  threads that need the user on every linked environment with its own, each thread once. Every 30
  seconds it reads each one's own thread ids (`PEER_LINK_NEEDS_YOU_ROUTE`) over its link. It keeps
  what one that does not answer last said, also across its own restarts, where it counts that
  before the first read. It drops one whose link expired or was revoked, or that is no longer
  linked. A thread keeps its id when it moves, and the host it left stops listing it, so it counts
  once. Accepted edge: a host that falls asleep within one 30-second read of a thread leaving keeps
  that id in its last answer, so after the user answers the thread where it went, the count stays
  one too high until that host wakes. Each read, the descriptor check before it included, closes its connection,
  because tower stays awake while a connection to its port 443 is open. When a linked server
  switches to `none`, the `sum` server sends its count again, so a number the other server set
  before does not stay on the icon. That resend waits for a badge or Live Activity push under way,
  which would otherwise write back the count it started with. That count is the one number on the app icon (APNs `badge` on
  that server's alerts, badge-only pushes coalesced for three seconds with `apns-expiration: 0` so
  they never replace a stored alert, retried per token when a token is new or the last push
  failed), the widget and the Live Activity (`attentionCount`, also when no row is left). A `none`
  server's alerts leave `badge` out, it sends no badge-only pushes, and it takes the Live Activity
  token without keeping it and answers that it does not deliver it, so the phone asks again until
  a server that drives the card took it. It drops a token it kept before it was set to `none` when
  it starts, and checks its setting before every Live Activity push. The count on the icon trails a change on
  another server by up to the 30-second read, since that server's alert carries no count. While
  open, the app sets the icon itself from its own lists: the threads that need the user across its
  paired environments, each once, leaving out a row whose thread moved to another host, with the
  same edge when its list of a host is from before the move. It waits
  until one environment's server answered, so a list that has not loaded never shows as 0, and
  clears the icon once no server is paired. Each time the app comes to the foreground it writes its
  count again, because a push may have changed the icon while it was in the background, also when
  a write was still under way as it came back. The watch's list waits by the same rule: a parent
  waiting on a subagent's approval, a guest's message, snoozed threads left out. A thread's detail
  on the watch does too, so a parent waiting on a child's request offers no reply that would only
  reach the parent.
- The phone keeps no state about which server sets the count. It records which registration each
  server took, so it skips one that took the same registration and asks again one that has no
  APNs key yet. A server that was asleep gets the registration when it connects, also while
  another server's registration is under way. Registrations run one at a time, a preference
  changed in Settings too, and every later one sends that preference, also before Settings saved
  it. Switching an environment off or removing it asks only that server to forget the phone. The
  Live Activity token goes to every server too; a `none` server's answer never counts as taken,
  any other's does, and the phone asks every 15 seconds until one took it, for a card started for
  a sent message as for one primed from a snapshot. The widget and a Live Activity the app starts read their snapshot from a
  server whose config says it sets the count first, then one whose config has not loaded, so
  their count is the icon's. A server from before this change sets its own
  count on every push until it updates; every fleet host updates from the same release.
- A thread that moved to another host (`move.state: "moved"`) alerts, reminds and counts nothing on
  the host it left; its asks stay in its payload there. The host it arrived at takes its needs from
  before the arrival as raised at the arrival, so one older than that host's first start or the
  alert window still goes out. It goes out without a sound, in the place of the alert the other
  host sent (the same collapse id). Later needs alert as usual. A thread that comes back to a host
  it was on before brings needs that host recorded then: each goes out once more for that arrival,
  the same way. The subject keeps its id and moves its time to the arrival, which is how the ledger
  knows that arrival was sent. A quiet delivery is recorded with `attempted_at` already set, where
  an ordinary one has none, so it stays quiet if the thread starts another move before it goes
  out. A retry after a failed attempt is quiet while the thread still shows that arrival. A return
  sets `attempted_at` again, and an attempt opens and settles its delivery only while
  `attempted_at` is what it was when the attempt was picked, so an APNs answer or a pick from
  before the return settles nothing. Both use existing columns because `redesign` takes no
  migrations: its migration ids follow `main`'s, and an id only `redesign` has stops a server at
  startup after the next refresh from `main`.
- A thread with open asks reads as waiting for input in agent awareness, so the Live Activity, the
  widget and the watch list it, whatever its run does. These rows only display; they never alert.

## Implementation

Fork-owned files:

- `packages/contracts/src/threadAsks.ts`: the ask entry, its source and status, its choices, the
  120-character line that replies quote, and the shell's open-ask summary.
- `apps/server/src/orchestration-v2/ThreadAskDecider.ts`: raise, change, guard, withdraw,
  dismiss, answer on reply, reopen on a cancelled reply, dismiss on settle; a raise also stamps
  `returnedAt`. Pure, like
  `GuestShareDecider.ts`. Keeps every open ask, every lost question whose reply waits to run, and
  the newest resolved ones, 20 in all; only a raise, withdraw or dismiss prunes, since an answer
  adds no ask.
- `apps/server/src/mcp/toolkits/message/`: `ask_and_continue`, with `send_to_user`'s access and
  visibility. It calls `ThreadManagementService.declareAsk`, which checks the thread, its turn, the
  `askId` and that a question stands on its own, and words each refusal for the agent.
- `apps/server/src/orchestration-v2/LostQuestionAsks.ts`: the reactor that raises a lost
  question's ask from the orchestrator's event stream (`run.updated` and
  `runtime-request.updated`), started in `server.ts` next to `DelegatedTaskQuestionReactor`. On
  start it raises each failure-closed question without a raise receipt
  (`ProjectionStore.getFailureClosedQuestions`), then streams from the sequence it read at.
- `apps/server/src/orchestration-v2/userTurn.ts`: `isUserTurn`, shared by the title refresh and
  asks, and `isUserReply`, a user turn with text, an attachment or context.
- `apps/web/src/state/htmlRenderOpenRequest.ts`: lets the ask line open a page's full-screen
  dialog, which the page's frame owns with the bridge the page answers through.
- `packages/shared/src/nightSummary.ts`: what a device is owed after its night, need by need, and the
  summary's text, for server and browser.
- `packages/contracts/src/quietHours.ts` and `packages/shared/src/quietHours.ts`: the setting and
  its wall-clock rules. `packages/shared/src/needsYouAge.ts`: when a question becomes "Older".
- `apps/server/src/agentAwareness/NeedsYouNotifications.ts`: the event consumer that records
  subjects and resolutions; the count; the minute tick (held completions,
  reminders, the summaries); the delivery worker; the subjects stream for clients.
- `apps/server/src/agentAwareness/needsYouRules.ts`: when a subject alerts (`subjectVerdict`),
  which listed thread a child's request waits on, reminder times, the summary, and what a thread
  needs for the count (`needsYouThreads`, mirroring the clients' `threadNeedsYou` with child
  requests on their parents and snoozes from `ThreadSettlementService.isSnoozed`), which is also
  the watch list's rule.
- `apps/server/src/agentAwareness/NeedsYouLedger.ts` and
  `apps/server/src/persistence/Migrations/113_NeedsYouLedger.ts`: the cursor, subjects
  and deliveries per device. Migration 112 is needs-you PR 2's; the migrator refuses
  to skip an id, so 112 must ship first.
- `packages/contracts/src/needsYou.ts`: the subject clients receive and `needsYou.subscribe`, and
  `NeedsYouStalled`.
- Web `components/sidebar/SidebarNeedsYouStalledWarning.tsx` and mobile
  `features/needs-you/NeedsYouStalledPill.tsx`: the stuck-alerts notice, one per server.
- `apps/server/src/orchestration-v2/threadReturn.ts`: who started a run (`readRunEnd`) and when its
  end returns a thread.
- `apps/mobile/src/features/agent-awareness/appIconBadge.ts`: the app icon count while the app runs.
- Tests: `ThreadAskDecider.test.ts`, `ThreadAsk.test.ts`, `NeedsYouNotifications.test.ts`.
- `packages/contracts/src/htmlRenderPages.ts`: the page row, list input and result, seen input,
  change tick.
- `apps/server/src/htmlRender/HtmlRenderIndex.ts`: the index (record, index an older page, seen,
  list, change stream) and the reactor that passes on thread events lists show; migration 112
  (`persistence/Migrations/112_HtmlRenders.ts`); `HtmlRenderIndex.test.ts`.
- Web: `components/chat/ThreadPagesControl.tsx`, `components/chat/HtmlRenderPageDialog.tsx`,
  `components/pages/` (`PagesPage.tsx`, `PageListRow.tsx`), `routes/_chat.pages.tsx`.
- Mobile: `features/pages/` (the Pages screen, the thread's Pages sheet, the page row, the
  thread pages query and route, the seen hooks, and `pagePresentation.ts`).
- `packages/client-runtime/src/state/needsYouTriage.ts` (exported as `state/needs-you-triage`): the
  deck's threads, its position (`reconcileNeedsYouDeck`, `stepNeedsYouDeck`), the session's
  drafts (`makeNeedsYouDraftStore`), `needsYouCard`, what a card offers (the newest assistant
  message, the page's versions, a single question, the reply mode, what an Open-thread card waits
  on), `needsYouPageFrame` (timeline or page index) and `needsYouAnswers` (through
  `buildPendingUserInputAnswers`). Test: `needsYouTriage.test.ts`.
- Web: `components/needsYou/` (`TriagePage.tsx`, `TriageCard.tsx`, `NeedsYouTriageButton.tsx`,
  `triageKeys.ts` with `triageKeys.browser.test.ts`), `routes/_chat.triage.tsx`.
- Mobile: `features/needs-you/` (`TriageScreen.tsx`, `triageDeck.ts` with `triageDeck.test.ts`,
  `triageSession.ts` with the session's store and the outbox sends of replies and pages).

Upstream-owned hooks:

- `apps/server/src/orchestration-v2/ThreadForkService.ts` (forks and side chats) and
  `packages/provider-core/src/server/subagentProjection.ts` (`makeSubagentChildThread`, every
  provider's subagents) leave `asks` out of what a new thread inherits.
- `apps/server/src/persistence/Migrations/174_ForkedThreadStaleAsks.ts`, registered in
  `Migrations.ts`, clears the copies forks took before.
- `apps/server/src/persistence/Migrations/175_ThreadOpenAskIndex.ts`: a partial index on threads
  with an open ask. Its only query went with the model that read turn ends; dropping it needs a
  migration on `main`.
- `packages/contracts/src/orchestrationV2.ts`: `asks` and `returnedAt` on
  `OrchestrationV2AppThread`, stored in the thread's `payload_json` with no migration; `openAsks`
  on the thread shell, present only when there are some, and `returnedAt`;
  `latestRunStartedByUser` and `lastSnoozeWakeAt` on the shell; `pendingGuestMessageAt` on the shell, so a guest's message
  sorts by when it waits; `card` on the pending request summary so clients can tell a secret or
  link card from a question; client command `thread.ask.dismiss`; internal commands
  `thread.ask.raise`, `thread.ask.answer`, `thread.ask.skips-named`, `thread.ask.withdraw` and `thread.return`; event `thread.asks-updated`,
  carrying the thread like `thread.guest-share-updated`. `baseSchemas.ts` adds `ThreadAskId`.
- `apps/server/src/orchestration-v2/Orchestrator.ts`: dispatches the ask commands, answers the
  asks a message names in `dispatchMessage` in the same commit as the message, reopens them in `queued-run.cancel`, dismisses them in `thread.settle`, refuses
  `thread.auto-settle` while asks are open, accepts ask commands that change nothing, stamps
  `returnedAt` in `thread.return`, and skips idle compaction and restart continuations for a thread
  settled since their service checked it. `thread.settle` cancels a queued completion wake like
  `queued-run.cancel` does (`dispatchQueuedRunCancel` lost its `disposes: "cohort"` mode). No test
  covers this since upstream deleted `DelegatedCompletionDelivery.test.ts` (#53201): real commands
  can't hold a completion wake beside a running sibling, so a Story can't reach the state.
  `streamDomainEventsAfter` (also on `ThreadManagementService`) streams from a
  sequence, so the needs-you service resumes from its cursor. It is `EventSink.streamOrUnreadable`:
  subscribed before it reads the newest sequence, like `stream`, with a replay through
  `EventStoreV2.readOrUnreadable` that hands back a row it cannot decode as `UnreadableAgentEvent`
  (its sequence and type) instead of failing, then `CaughtUp` before the live events.
- `apps/server/src/persistence/OrchestrationEventStore.ts`: `readAgentEventsOrUnreadable`, the
  read behind that replay, a page per batch. The prompt restore in every agent row read checks
  `json_valid` first, so torn JSON fails that row's decode, not the page's query.
- `packages/contracts/src/server.ts`: `needsYouStalled` on `ServerConfig`. `ws.ts` puts it in the
  config snapshot and `withLateConfigDiscovery` sends a new snapshot when it changes, as for late
  editor discovery, so clients need no new event type. The fork exports `withLateConfigDiscovery`
  for the test of that resend in `ws.test.ts`.
- Web `sidebar/SidebarChrome.tsx` shows the notice in the sidebar footer; mobile
  `features/home/ThreadUndoNotice.tsx` shows it in the bottom notice slot, above the machine load
  pill, and adds its height to the clearance the slot reports to the thread lists.
- `apps/server/src/orchestration-v2/ProjectionStore.ts`: the event in the projection switches and
  the updatedAt list, `openAsks` and `pendingGuestMessageAt` in both shell paths,
  `latestRunStartedByUser` (`runStartedByUser`, repeated in SQL as `isUserStartedShellRun`, which
  follow continuations back to the run they continue, however many, and treat a chain that loops
  as the user's), `returnedAt` and
  `lastSnoozeWakeAt` in both shell paths, `openAsks` in the awareness snapshot and settlement
  candidates, `card` on secret and link cards, and `getLatestUserReply` (the newest
  `isAskAnswer` message in SQL, without cancelled queued sends), which the guard reads instead of
  every run and message of the thread. Under the command lock the guard reads
  only messages after the run ended.
- `apps/server/src/orchestration-v2/ThreadSettlementService.ts`: open asks block auto-settle; a
  newer ask ends a snooze; `unsettledAt` joins the anchor a finished pull request must be newer
  than to settle the thread (`pullRequestSettles`).
- `AgentAwarenessRelay.ts`, `GuestShareService.ts`, `apps/server/testkit/OrchestratorScenario.ts`, client-runtime
  `orchestrationV2Projection.ts`: the new event and command in their switches. The relay's event
  filter publishes `thread.asks-updated`.
- Agent awareness: `packages/shared/src/agentAwareness.ts` (open asks read as
  `waiting_for_input`, a quiet run's completion projects to nothing),
  `LocalAgentAwarenessPublisher.ts` (rows only, published as they change),
  `LocalAgentAwareness.ts` (`alertTargets` and `deliverAlert` for one device,
  `setNeedsYouCount` with coalesced and retried badge pushes,
  `attentionCount` on the aggregate, also without rows, `lastBadge` per stored device, the `alarm`
  kind every device with notifications on takes, sent by `deliverAlarm` without the publication
  lock or a count; a send writes back only what it learned, a badge APNs took or a token APNs
  called gone, onto the device as stored then; rows no
  longer alert; a Live Activity end APNs refused for now is sent again with the next publication), `ApnsProvider.ts` (`badge`, `silent`, the collapse id hashed from a collapse key, `sendBadge` with
  `apns-expiration: 0`, and `sendApnsRequest`, which closes a request's HTTP/2 session at its
  deadline), `packages/contracts/src/relay.ts` (optional `attentionCount` on the
  aggregate, which older apps ignore), `threadControl/ThreadControl.ts` (the watch's waits by
  `needsYouThreads`), and
  `ws.ts`, `auth/RpcAuthorization.ts` and `observability/RpcInstrumentation.ts`
  (`needsYou.subscribe` with the read scope). The T3 Connect relay path (off in this fork) keeps upstream's
  five-second completion confirmation; its relay decides alerts from state transitions, so
  removing the confirmation could not collapse its alerts.
- Web: `state/needsYou.ts` (the subjects of each environment), `ThreadNotificationCoordinator.logic.ts`
  (new subjects by version, the presentation channel, claims and cursors in `localStorage`, and
  for older servers `needsYouSource` and `shellAlerts`),
  `ThreadNotificationCoordinator.tsx` (presents the environments' subjects instead of deriving
  alerts from thread status changes, a notification or toast replacing only the one it takes the
  place of, the count for the favicon and dock badge, `needsYouCountAtom`),
  `threadNotifications.ts` (`threadNotificationTag` takes any subject), `appInit.tsx` (the tab
  title). The upstream grace for a background wake's completion is gone: the server decides. Desktop:
  `ipc/methods/notificationBadge.ts` no longer clears the badge on focus; the preload's
  `onNotificationBadgeClear` stays in the bridge, unused.
- client-runtime: `latestRunStartedByUser` and `returnedAt` on `EnvironmentThreadShell`, and in
  `state/threadInbox.ts` `threadsNeedingYou`, `inboxReturnTime` (by `returnedAt` when the server
  sends it; otherwise `isQuietRun` and the return tracker skipping quiet runs).
- Mobile: `AgentActivity.tsx`, `AgentActivityWidget.tsx` and `agentActivityWidgetTimeline.ts` read
  `attentionCount`; `App.tsx` installs the app icon badge (`appIconBadge.ts`), which counts the
  navigation lists' threads with `threadsNeedingYou`, each id once, without rows that moved
  away, and writes again on foreground. `registerDeviceWithEnvironments` in `remoteRegistration.ts` registers with every
  switched-on environment through the per-environment transport of
  `AccountlessAgentAwarenessProvider.tsx`, which retries once an environment connects; a retry
  during a registration runs once more after it. Every pass takes one lock
  (`registrationPassLock`), and `registrationPreferencesOverride` keeps what Settings changed,
  because Settings saves it only after the registration succeeded. The stored registration record
  (`persistence/mobile-storage.ts`) keeps which registration each server took. Record changes take
  one lock, so forgetting several servers at once drops each entry. A record from when the phone
  registered with one server reads as none, so the phone registers with every server again.
  Server: `appIconBadgeSetting.ts` reads `T3CODE_APP_ICON_BADGE`; `LocalAgentAwareness.ts` takes
  each side's thread ids and counts their union under `sum`, leaves `badge` out of a `none`
  server's alerts and badge-only pushes, and ignores, drops and never pushes to its Live Activity
  tokens; `LinkedNeedsYou.ts` serves the own thread ids to a link's session (`admitLinkSession`,
  split out of `peer/linkThreadHttp.ts`), reads the linked environments' with `PeerLinks.resolve`'s
  `keepAlive: false` and redirects left unfollowed, records the link renewal a read brings, and
  asks for the count again (`resendCount`, under the publication lock) when a linked server
  switches to `none`;
  `ServerEnvironment.ts` reports the setting. Contracts: `AppIconBadge` and the `appIconBadge`
  capability in `environment.ts`, `PEER_LINK_NEEDS_YOU_ROUTE` in `peerLink.ts`. `project.nix`
  declares `appIconBadge`, `flake.nix` exports it to the release, and `deploy/alchemy.run.ts` sets
  srv-2 to `sum`. Moves: `isOpen` and `arrivedWith` in `needsYouRules.ts`, the arrival time, the
  quiet arrival and the second arrival (`rearrive` in `NeedsYouLedger.record`) in
  `NeedsYouNotifications.ts`; `NeedsYouLedger.ts` marks a quiet delivery by its `attempted_at` and
  scopes `openDelivery` and `settle` to the `attempted_at` an attempt was picked with.
- Tool surfaces: the row and summary copy in `packages/shared/src/t3McpToolPresentation.ts` and
  client-runtime `t3ToolSummary.ts` and `work-log/t3ToolSentences.ts`, and the tools Claude may call
  in a read-only sandbox (`ClaudeAdapter.ts`).
- `packages/provider-core/src/server/orchestrationInstructions.ts`: the line on asking, and
  `apps/server/src/provider/agentContextBudget.json` for its and the tool's measured size.
- `apps/server/src/server.ts`: provides the page index once for `/mcp` and the WebSocket handlers.
- `apps/server/src/htmlRender/HtmlRender.ts`: `publish` writes the index for a page and each later
  version (a failed index write is logged; the page still shows). `mcp/toolkits/html/` adds `ask`
  to both tools and raises or withdraws the page ask after publishing, with the calling thread's
  active run, and checks with the index that an update names a page.
  `apps/server/src/provider/agentContextBudget.json` holds the larger tool list.
- RPCs `htmlRender.markSeen` (operate scope, client-guarded), `htmlRender.listPages` and
  `htmlRender.subscribePageChanges` (read scope): `WS_METHODS` and `ForkWsRpcGroup` in
  `packages/contracts/src/rpc.ts`, `clientRpcPermissions.ts`, `auth/RpcAuthorization.ts`,
  `observability/RpcInstrumentation.ts`, the fork handler layer in `ws.ts`, and
  `client-runtime/src/rpc/client.ts` (the stream tag). Migration 112 in `Migrations.ts`.
- `packages/client-runtime/src/state/htmlRender.ts`: the `pages` query (refreshed by its scope's
  change stream), the thread page count, `markSeen`, the once-per-version seen marker, the in-view
  rule both clients use, and the waiting/new/seen grouping.
- Web: `chat/HtmlRenderFrame.tsx` (marks seen on visibility and full screen; its state and bridge
  hook is shared with the page dialog), `chat/ChatHeader.tsx` and `ChatView.tsx` (the Pages chip),
  `sidebar/SidebarChrome.tsx`, `sidebar/mainAppLocation.ts`, `CommandPalette.tsx`,
  `state/htmlRender.ts`, `routeTree.gen.ts`.
- Mobile: `state/htmlRender.ts` (the seen marker), `features/threads/ThreadFeed.tsx` and
  `HtmlRenderWebView.tsx` (a page row in view for 1.5 seconds is seen),
  `features/files/AttachmentFileScreen.tsx` (opening a page full screen sees it),
  `features/threads/floating-working-control.tsx` and `ThreadDetailScreen.tsx` (the Pages segment
  above the composer), `Stack.tsx` and `features/layout/workspace-overlay-routes.ts` (the `Pages`
  and `ThreadPages` routes), `features/follow-ups/FollowUpsScreen.tsx` (the Pages row),
  `features/keyboard/CommandPalette.tsx`, `components/ui/AppSymbol.android.tsx` (`doc.richtext`).
- Actionable asks: `options` and `why` on `ThreadAsk`, `ThreadOpenAsk` and `thread.ask.raise`
  (`threadAsks.ts`, `orchestrationV2.ts`); `ask` on client-runtime `ThreadNeed` and on
  `needsYouCard`, and `askStillOpen`; `askPushBody` and `subjectOpenAsk` in `needsYouRules.ts` and
  `askId` and `askText` through `NeedsYouPush`, `LocalAgentAwareness.ts` and `ApnsProvider.ts`.
- Replies bound to their ask: `AskReplyContextRecord` (kind `ask`) in `composerContext.ts`;
  `askReplyMessage` and the agent's text for it in `packages/shared/src/composerContextReferences.ts`;
  `withAskReplyStatus`, `boundAskIds` and the bound branch of `threadAfterUserReply` in
  `ThreadAskDecider.ts`, applied in `Orchestrator.ts` where `message.dispatch` enters; bound
  replies left out of `getLatestUserReply`; `askId`, `askText` and `olderAsk` on
  `ThreadReplyInput` and `ThreadReplyResult` (`agentAwareness.ts`) and in `ThreadControl.reply`,
  which sends a reply with `askId` to its ask even while a newer question waits, and reports
  `olderAsk` from the status stamped on the committed message, also on a retry; web `needsYou/askReply.ts` (the triage
  card's and the ask line's sends), `AskReplyChip` in `chat/UserMessageContextChips.tsx`, `ask` in
  `contextPresentationRegistry.ts`, the ask in the row's hover card (`SidebarThreadRow.tsx`);
  `draftAsks` in client-runtime `needsYouTriage.ts` (the ask a draft was started for); mobile
  `TriageScreen.tsx` (the send and the older-ask dialog; `triageSession.ts` stays free of UI
  imports because the page route bridge loads it), and the chip
  (`composerChipPresentation.ts`, `enrichedLinkPresentation.ts`, `ComposerContextSheet.tsx`,
  which explains an older ask, since mobile has no tooltip); `AgentReplyHandler.swift` and
  `WatchBridge.swift` (`askId` and `askText` in, `olderAsk` out), and the watch's `PhoneLink.swift`
  and `T3WatchApp.swift`. The mobile pill shows the decision alone and opens the `Triage` route on
  the thread's card (`needsYouDeckAt`); `floatingStatusTakesTouches` in
  `floating-working-status.ts` lets a status with an `onPress` take the tap.
- Lost questions: `lostQuestion` on `ThreadAsk` and on `thread.ask.raise` (`threadAsks.ts`,
  `orchestrationV2.ts`) and `closedByFailure` on the runtime request. The marks:
  `ProviderSessionManager`'s release for a runtime error and `ProviderEventIngestor`'s dismissal of
  a failed turn's questions. Claude's question callback (`ClaudeAdapter.ts`) skips its
  withdrawal when the query has closed, read through the SDK's untyped `Query.isClosed()`; the
  query runner logs `orchestration-v2.claude-query-is-closed-missing` once when the SDK lacks it.
  `ThreadAskDecider.ts` has the raise rule, passes a cancelled reply's lost question only to a reply
  still queued, keeps its
  ask while its reply waits to run (`trimAsks`, fed by `dispatchThreadAsk`), and quotes missed
  replies for the retry hand-off (`quoteMissedReplies`); `isAskAnswer` keeps commands from
  answering asks, and `Orchestrator.ts`'s `handOverAsks` runs for a cancel and for an edit, and `requeueUnreadSteers` writes the same events (`cancelledReplyEvents`) for a steer Stop
  dropped. A steer the turn ended before reading goes out again under one receipt
  (`steerFollowUpCommandId` in `EffectOutbox.ts`) from unread-steer recovery and from the steer
  effect's fallback in `EffectWorker.ts`, keyed to the run the steer went into, so its quote reaches
  the agent once; upstream keys the fallback to the effect and to the message's current run. Quoting is in
  `packages/shared/src/composerContextReferences.ts`: `lostQuestionsAnsweredBy`,
  `withLostQuestionReferences` and `askReplyProviderText`, which `ProviderTurnStartService.ts` and
  `ProviderTurnControlService.ts` (a steer) apply, and the web timeline
  (`resolveUserMessageContext`) and mobile `ThreadFeed.tsx` show. Alerts: `askReplacedFailure`,
  `standsForFailure` and `failedRunSubjectId` in `needsYouRules.ts`, the supersede of failures in
  `NeedsYouLedger.ts`, and `standsForFailure` on the push in `LocalAgentAwareness.ts`. The answer views read `lostQuestionDetail` (client-runtime
  `threadInbox.ts`) through `needsYouCard` and the web ask line (`ThreadActivityBanners.tsx`).
- The release's question closures go through `EventSink`'s write-time question guard with the
  released session, so an answer that commits after the release read the question as pending
  stays, with its node and card.
- `threadAsks.ts` adds `runId` to the page source and `ThreadAskDecider.ts` moves it with the text,
  so a page that asks and the Done of the turn that showed it do not alert twice.
- `packages/client-runtime`: `openAsks` on `EnvironmentThreadShell` (`state/models.ts`),
  `threadNeedsYou`, `threadNeedLabel`, `sortThreadsByNeed` and the inbox tracker's `actionable`
  (`state/threadInbox.ts`), snooze wakes for newer asks (`state/threadSettled.ts`),
  `dismissThreadAsks` (`operations/commands.ts`), and the `dismissAsks` command with an optimistic
  update (`state/threadCommands.ts`, `state/threadShellUpdates.ts`).
- Web sidebar: the `needs-you` section and `needs-you-header` marker in `Sidebar.logic.ts` (drop
  targets, drop verbs, and `resolveSidebarThreadStatus`, which reads `threadNeedsYou`; upstream's
  `resolveThreadListStatus` in client-runtime `state/threadStatus.ts` does not),
  `Sidebar.drag.ts` (the section in the drag projection), `Sidebar.tsx` (list items, header, No
  reply needed handler, and the partition: upstream's shared `partitionThreadList` in client-runtime
  `state/threadList.ts` has no Needs you section, so `partitionSidebarThreads` takes those threads
  out first), `sidebar/SidebarListMarkers.tsx` (the header),
  `sidebar/SidebarThreadRow.tsx` (the need line and hover button), `threadActionMenu.logic.ts`,
  `hooks/useThreadActionMenu.ts`, `hooks/useThreadActions.ts` and `contextMenuFallback.ts` (the menu
  item and its icon).
- Web thread view: `askNowItem` in `chat/ThreadActivityBanners.tsx`, `chat/useThreadLifecycle.tsx`
  (the attention line after a subagent's request), `chat/useTimelineFollow.ts` (`revealHtmlRender`),
  `chat/HtmlRenderFrame.tsx` (registers to open full screen), `ChatView.tsx` (passes the timeline
  in).
- Mobile list: upstream keeps the native list's layout in client-runtime `state/threadListLayout.ts`,
  shared with `apps/mobile-nitro`. The fork adds the section there behind `needsYouSection` (members,
  order, need labels, header and rule rows, move sections, the `dismiss-asks` swipe), and to
  `state/threadOrderHold.ts`. `apps/mobile` passes it everywhere it lays out or plans moves
  (`features/threads/useThreadList.ts`, `ThreadArrangementSheet.tsx`, `state/thread-order.ts`,
  `features/needs-you/triageDeck.ts`); Nitro leaves it off and its `HomeScreen.tsx` skips the two row types.
- Mobile: `features/threads/threadList.ts` (the row status: asks read as Input, a run waiting for a
  machine as `room`), `features/threads/thread-list-items.tsx` (header, need line, swipe and menu),
  `features/home/useThreadListActions.ts`, `HomeScreen.tsx`, `HomeRouteScreen.tsx`,
  `features/threads/ThreadNavigationSidebar.tsx`, and the `ask` status in
  `features/threads/ThreadDetailScreen.tsx`, `floating-working-status.ts` and
  `floating-working-control.tsx`. `components/ui/AppSymbol.android.tsx` maps `checkmark.bubble`.
- Docs: `docs/user/thread-sidebar.md` (See what needs you), `docs/user/text-generation.md` and
  `docs/user/mobile-notifications.md`.
- Triage: `needsYou.triage` in `STATIC_KEYBINDING_COMMANDS` (`packages/contracts/src/keybindings.ts`)
  and its defaults in `packages/shared/src/keybindings.ts` (through `clientSpecificKeybindings`); the
  handler in `AppSidebarLayout.tsx` (app shell commands); its label in
  `settings/KeybindingsSettings.logic.ts`; `resolveSidebarProjectScope` in `sidebarProjectGrouping.ts`
  (the sidebar's project filter, moved out of `Sidebar.tsx` so triage shares it; a chosen project
  that has not loaded yet adds no thread and sets `loading`, so a route reveal in
  `sidebar/routeReveal.ts` does not widen, and so clear, a scope still loading);
  `isImeCompositionKey` in `composer-logic.ts` (the composer's IME check, shared); an
  `escapeCloses` guard on `AppRouteModal.tsx`; `/triage` in
  `isAppModalPage` (`sidebar/mainAppLocation.ts`); the palette entry in `CommandPalette.tsx`;
  `routeTree.gen.ts`; an `action` slot on `SidebarSectionHeader` (`sidebar/SidebarListMarkers.tsx`)
  that `Sidebar.tsx` fills with the Triage button; `oldestOpenAsk` in client-runtime
  `threadInbox.ts`. Mobile: the `Triage` route in `Stack.tsx`, the palette entry in
  `features/keyboard/CommandPalette.tsx`, the header action in
  `features/threads/thread-list-items.tsx`, and a `triage` flag on `ThreadHtmlRender`
  (`features/threads/HtmlRenderWebView.tsx`) that sends a card's page through triage and carries
  over to its full-screen route (`triage` on `AttachmentFileScreen.tsx`'s params, read by
  `htmlRenderRouteBridge` in `features/pages/threadPages.ts`). Web replies queue through
  `enqueueComposerSend` with `inheritThreadSettings` (patches/durable-client-command-outbox.md). The
  page host gives a refused send back to the page (patches/html-render-bridge.md). Docs:
  `docs/user/thread-sidebar.md` (Triage what needs you) and `docs/user/keybindings.md`.

## Removal

Retire this patch when upstream tracks what agents ask the user as durable state that only acting
ends, gives agents a way to ask without blocking their turn, and lists those threads apart from
finished ones.
Retire the page index and lists when upstream keeps an index of html renders with seen state; drop
migration 112's table only with a migration that removes it. This patch's notification rules go
when upstream notifies by who started a run and counts what needs the user on every surface. The
web's alerts from shells go once no server built before `needsYou.subscribe` is in use. Retire
triage with the rest; it only reads the Needs you set and the existing reply, answer, snooze and
dismiss paths.

## Verification

- `ThreadAskDecider.test.ts` covers an agent's asks side by side, once per text and only while the
  run goes on, one changed and never once it ended, a changed text raised anew and the same text not, page text and run updates, unsettle and
  `returnedAt`, withdraw, dismiss one and all, trimming, answering, reopening (declared asks always,
  a page's not under a newer one) and settle.
- `ThreadAsk.test.ts` covers answering on a user's message (context-only too), a question card
  answer and not an agent's or an empty message, reopening on a cancelled queued reply, a lost
  question landing past a cancelled queued reply or a Codex retry, the guard's reply read starting at
  the run's end, dismiss, settle, auto-settle refusing open asks, and unsettle through the
  orchestrator, with every shell path agreeing.
- `mcp/toolkits/core.test.ts` runs `ask_and_continue` against the real orchestrator: two open asks,
  the same text raising once, a change, a withdrawal, an `askId` that was withdrawn, dismissed or
  never existed, and a subagent refused.
- `ThreadSettlementService.test.ts`, client-runtime `threadInbox.test.ts` and
  `threadSnoozed.test.ts` cover settlement, snooze, the inbox and `threadNeedsYou`.
- `ThreadForkService.test.ts` (a fork and a side chat) and provider-core
  `subagentProjection.test.ts` (a subagent) start without their source's asks;
  `174_ForkedThreadStaleAsks.test.ts` clears copies, also a nested subagent's and those whose
  source already trimmed them, and keeps a thread's own asks, asks of unknown owner, and a thread
  whose source is gone or holds malformed asks.
- `evals/mcp-tool-use` `questions` cases check which way agents ask: a coordinator with delegates
  running and an agent that can carry on (`ask_and_continue`), one with nothing left to do (the
  question tool), a status report with nothing to ask and an ask that is already open (neither). Its
  secrets and follow-up cases also cover the instruction line. The four new cases have not been run
  on a model yet.
- Replies and actionable asks: `ProjectionStore.test.ts` (bound replies left out of the latest
  reply, a link card waiting past a bound reply and its run),
  `ThreadAsk.test.ts` (the queued bound reply that takes a cancelled reply's ask, restamped),
  `ThreadAskDecider.test.ts` (`withAskReplyStatus`, bound replies answering only their ask, also
  after a cancelled reply, a page that changes its decision), `ThreadControl.test.ts` (a
  notification reply to a dismissed ask, bound and reported; one sent to its ask past a newer
  question; one bound to an ask the thread no longer keeps, reported on a retry), client-runtime
  `needsYouTriage.test.ts` (a draft keeps its ask or its question; the deck opens on a tapped
  thread; the server's stamp read from the accepted message), mobile
  `htmlRenderRouteBridge.test.ts` (a full-screen page names its version), web
  `askReply.test.ts` (offline only says queued), shared
  `composerContextReferences.test.ts` (the label that names the decision), contracts
  `threadAsks.test.ts` (old
  asks without options, the choices a thread list leaves out) and `composerContext.test.ts` (the `ask` record).
- Lost questions: `LostQuestionAsks.test.ts` ends a question and its run as each path leaves them
  (a session that died, a turn that failed, either order, a restart that cancelled the run first;
  a Stop, a Stop that then failed, a run that completed, a withdrawal before an unrelated failure,
  a failed turn whose run completed, an answer, a restart keeping it pending) and checks which
  raise, a restart raising what a crash lost once, an archived thread's question staying away after
  unarchiving and a restart, a reply after the failure, a queued one answering the ask until it is
  cancelled (raised live or by a restart, and a restart before the cancel), that queued reply
  a `/compact` running ahead of the queued reply or queued after it leaving the reply to answer, as
  `/compact <instructions>`, `/goal` and a provider's command queued after it do, the ask's text,
  options, why and `lostQuestion` for one and several questions, a long description shortening
  while every question and label stays whole, descriptions going when not one character of each
  fits, no choices when a label is too long, a typed reply answering the lost question alone while it stays
  as the user wrote it, a `/compact` sent ahead of the reply staying a command, a reply to a pruned
  ask leaving the question open, and an answer to one of two lost questions leaving the other open.
  What the agent gets runs through the effect worker into a capturing adapter: the reply a late
  raise binds, or one typed while the ask was open, comes with the question and the reply after it
  without; so do the reply a cancel hands the question to, a reply sent from the ask (as its
  answer, and not once an edit made its words the user's own), an edited
  reply, the next reply when the answering one is edited into a command (with
  none, the ask opens), and replies with 200 context records. `ThreadAskDecider.test.ts` covers the
  raise rule, a cancelled reply passing a lost question
  only to a reply still queued (not a starting one), and never to a command, the lost question kept
  past the limit while its reply waits, and `quoteMissedReplies`; `LostQuestionAsks.test.ts` also
  covers a reply reordered ahead that built its turn, a missed reply's quote in the next turn, and
  20 newer settled asks; `EffectWorker.test.ts` the steer fallback's shared receipt; the "Fork: Lost Questions" story in
  `apps/server/stories/SteeringAndStop.story.ts` a steered reply carrying its lost question;
  `ProjectionStore.test.ts` that the latest reply passes over exactly what `isSlashCommand` reads as a command, past a run of
  commands longer than one read; `ThreadAsk.test.ts` a lost question landing past a command sent
  after its run; shared `composerContextReferences.test.ts` the agent's text either way, a record
  stamped `replaced`, `missing` or ended, or naming another line, never read as the answer, a reply
  whose own reference an edit removed, the reference on its own line, `lostQuestionsAnsweredBy` and
  `askReplyStanding`; web `MessagesTimeline.browser.test.tsx` the chip on the reply that answers
  and a reply's opening code fence under it. The marks:
  `ProviderSessionManager.test.ts` (a runtime-error release marks, a shutdown does not, and an
  answer that lands while a failed release writes stays), `ProviderEventIngestor.test.ts` (a failed
  turn marks the questions it dismisses), `ClaudeAdapter.test.ts` (a question stays open when the
  query closes under it) and `ClaudeAgentSdkQueryRunner.test.ts` (with the real SDK and a fake CLI,
  a withdrawn question's callback sees the query open and one whose CLI exits sees it closed; one
  warning for an SDK without `isClosed`). Alerts:
  `NeedsYouNotifications.test.ts` (the ask replaces its run's Failed quietly; it alerts on a snoozed
  thread and on a failures-only device when the Failed never got out), `LocalAgentAwareness.test.ts`
  (`standsForFailure` passes a question-alerts-off device). Answer views: client-runtime
  `needsYouTriage.test.ts`. Old clients: the shell and thread payloads of a lost question decode
  with the contracts of `redesign` before #394 and of #394's head (round 1 proof). Real client
  (web, round 2): a Claude Haiku question whose process was killed with SIGKILL on a dev server
  showed in Needs you with its why and options, and its "Tonight at 22:00" option resumed the agent
  with the question quoted.
- client-runtime `threadInbox.test.ts` covers the Needs you order. Web `Sidebar.logic.test.ts`
  covers drop targets and plans with the section (no drops in, none out, no row in the pinned or
  inbox order) and asks reading as Input; `Sidebar.drag.test.ts` covers the section staying in
  place during a drag. Mobile `threadList.test.ts` covers the section's members, order and
  exclusion from Pinned, Working, Settled and Snoozed.
- `mcp/toolkits/core.test.ts` covers `ask` raising, updating, truncating and withdrawing page asks,
  refusing an update of a later version's id, and the index writes for each version.
  `HtmlRenderIndex.test.ts` covers list order, paging, the thread filter, seen (per thread, cleared
  by a new version, not on a deleted thread), the asks filter from the thread's open asks, deleted
  threads, indexing a page shown before the index, and which thread changes reach which change
  stream. Web `PagesPage.browser.test.tsx` covers Load more after a new page and a removed one.
  client-runtime `htmlRender.test.ts` covers the in-view rule. `RpcAuthorization.test.ts` and
  client-runtime `stories/CommandPermissions.story.ts` cover the RPC scopes. `evals/mcp-tool-use` cases
  `page-collecting-choice-sets-ask` and `control-chart-page-no-ask` check that agents set `ask`
  for a page that collects a choice and not for a chart.
- client-runtime `needsYouTriage.test.ts` covers the deck's members and order under the list's
  filter and snooze rule, staying on a card while others come and go, moving on when the card's
  thread leaves (to the next surviving card before a new one, and when the next card left with it),
  a send clearing only the sent text and one send per thread at a time (while the outbox holds a
  message for the thread, also one restored after a restart and read only once triage opened, and
  a page's send refused meanwhile),
  an interrupted answer keeping its draft without a report, stepping, which cards answer in place (not editor prompts),
  answers built like the thread's question card, a page mounted from the page index under its
  render id, a card without an ask taking no typed reply, the stamp read from the accepted
  message, and each accepted reply to an ask or page send watched once, eight at a time. Web `triageKeys.browser.test.ts` covers the key guards (fields, editors, menus, the
  page's full screen view, modifiers, IME input including keyCode 229, held keys, Esc from the reply
  box, Shift+Esc and a held Esc, Enter chords); `keybindings.test.ts` covers the triage chord per
  client. Mobile `triageDeck.test.ts` covers the deck under a legacy "No project" filter and a
  card's next page starting at its newest version,
  `threadPages.test.ts` a page expanded from a card refused behind the card's queued reply, and
  `android-workspace-navigation.test.ts` Back from a thread opened in triage. Web
  `durableCommandOutboxDelivery.test.ts` covers a triage reply delivered with the thread's settings
  and a delivered reply bound to an ask watched for its stamp (mobile `threadOutboxDelivery.test.ts`
  the same), `durableCommandOutbox.test.ts` one the thread shows after a lost acknowledgement,
  client-runtime `host.test.ts` a page's send naming its version, and mobile
  `noticeQueue.test.ts` and `Dialog.android.test.tsx` notices shown one at a time, after the
  dialog on screen. Server `ThreadAsk.test.ts` sends a page's reply as each client path does, with
  no ask named and with a wrong one; `ThreadAskDecider.test.ts` covers what each version records
  (a changed line, a withdrawal, a new ask, the bound), a version that showed no line while a
  later one asks, a withdrawn version's send while the next asks, a page asked before versions
  were recorded, another page's version and a client without `versionId`; `ThreadAsk.test.ts` a
  page version refused on an archived thread; `mcp/toolkits/core.test.ts` each version listed
  before its ask, two updates of one page committing in turn under its lock, each version's `ask`
  as the call passed it, and a failed ask returning an error; `HtmlRender.test.ts` a version kept
  whole when the publish is interrupted after it was listed, and kept when its ask fails;
  `HtmlRenderIndex.test.ts` a page's ask listed only beside the version that recorded its line;
  client-runtime `needsYouTriage.test.ts` a triage card showing an indexed version only beside its
  paired decision; and `ThreadControl.test.ts` a notification reply quoting a line the page
  changed since.
  `HtmlRenderIndex.test.ts` covers the list's lookup by render id.
- Notifications: `NeedsYouNotifications.test.ts` drives the service with committed events over a
  real ledger, across restarts (an ask that ended mid-run leaving the run its Done and one open at
  its end taking it for good, two asks of one run alerting on their own; a user's run alerting,
  failing and returning its thread with a wake queued behind it,
  the wake quiet; each delivery checked right before it goes out; a held completion staying
  replaced by its ask after Skip; a completion held past the window alerting once a
  watch closes without an event; every pending request alerting on its own, a subagent's approval
  on its parent; a failed delivery not retried once the need ended, also a guest's message sent
  before the service read it while another waits; start retried until the
  cursor is seeded; nothing for the past on a deploy; a restart between recording and sending,
  and one before the cursor moved; reminders after a restart, a snooze and a wake; a silent night with one summary at its end, across a restart at 07:59; the summary owed through an APNs outage, a server down until 11:00, a new push token and quiet hours switched off early; a need named once around 08:00; a need owed by day past ten minutes; a replaced alert that stays away once the newer one ends, and one never sent that then goes out; a week-old question that hides no new one beside it; a question that changed after its reminder and after eight days alerting and reminding again; a full disk that repeats no alert and holds none back; a second ask in the thread's one place;
  the count before alerts and never waiting on APNs; archive and unarchive; a failed batch, stream
  or return stamp read again from the cursor; a page ask covering its run's Done; a run that ends
  again under its id; a reopened ask reminding, also when its answer and cancellation, or its
  raise with them, come in one batch; a long snooze reminding past the pruning, and a need that reminded never again; a
  reminder a snooze defers before the service read it; a secret card whose run ended; an event
  it cannot read skipped with one log line, in catch-up and live batches, also an ask raised at no
  readable time, and only that ask while the thread's next ask alerts; the alarm for an event left
  unread ten minutes, again after six hours, and cleared, for a batch that failed five times, for
  reads failing while the watch cannot read either and for a watch read that hangs, kept through
  partial progress without a second push, sent again only to the device APNs did not answer,
  backing off, and to a device again six hours after APNs took its last one, cleared while an
  alarm waits on APNs, sent to no further device once cleared, and cleared on a server where
  nothing new happens once reading works again; a hold
  across an outage, also one that ended during it; a failed read of the subjects retried;
  settling ending an ask; versions across pruning),
  `ThreadAsk.test.ts` (`thread.return`, quiet runs
  on settled threads, a late failure on a thread settled after it),
  `ThreadNotificationCoordinator.logic.test.ts` (new subjects by version, the cursor kept before
  waiting subjects, the presentation channel, claims per environment that expire, the stream or the shells
  for an older server, alerts from shells by thread and need), `ThreadNotificationCoordinator.badge.browser.test.ts`
  (the badge, finished turns quiet under "only when needed", macOS banners kept through focus, each subject once per browser across reconnects, tabs and reloads, history for a
  first-time browser, the quiet replacement, catching up past a superseded Done, a subject waiting
  for its thread, also across snapshots queued behind another tab's claims, an ask waiting until
  the tab's thread shows it open, a failure on a snoozed
  thread, resolved subjects, also when the resolution, the thread's load and a snapshot without
  the subject queue behind the claims, a waiting subject a snapshot leaves out, archive and
  unarchive, an environment hidden in the sidebar, a run that ended on blocked tool calls, native
  Windows notifications (a click, a page reload, a failed delivery), a night without a sound, its summary owed until the browser showed it, changed by a late server, shown once while storage is full and opened past the list's filter, a thread's notification kept when an
  earlier alert ends, a reminder and an alert the browser refused left to a tab
  that can present them, or shown as a toast in a focused one), `LocalAgentAwareness.test.ts`
  (rows never alert, a push token that changed while a Live Activity registered, a refused end sent
  again, one alert per device and what became of it, an alert decided only once it
  holds the lock, coalesced and retried badges, the count without rows, a `none` server sending no
  count, an unconfigured server sending its own, a `sum` server counting each thread once, a phone's quiet
  hours holding every alert and each server summing up its own threads, by name unless it is the
  phone's only one, in a payload APNs takes; the
  count sent again, also while a Live Activity update was under way, a `none` server dropping and
  ignoring Live Activity tokens),
  `LinkedNeedsYou.test.ts` (each thread once while a server that holds a moved thread sleeps, the
  last threads counted on a restart before any read, a renewal recorded and an ended link dropped,
  no keep-alive and no redirects, the count sent again when a server switches to `none`),
  `PeerLinks.test.ts` (a descriptor check that closes its connection),
  `NeedsYouNotifications.test.ts` (a moved thread quiet and uncounted where it left, its earlier
  ask silent where it arrived, also on a host that started after the ask, once it starts another
  move and on a retry after APNs failed, and again once when it moves back, still silent once it
  starts another move, an APNs answer or a pick from before a return settling nothing),
  `ApnsProvider.test.ts` (payloads, headers, collapse ids, the deadline closing a stalled
  request), `LocalAgentAwareness.test.ts` (the alarm reaching a device with every kind switched
  off, opening no thread, while an alert holds the lock; the badge an alert saved while an alarm
  waited for APNs kept), `OrchestrationEventStore.test.ts` (unreadable rows, also torn JSON in a
  row or its prompt anchor, handed back in order, a page per batch), `EventSink.test.ts` (the
  stream from a sequence past a row it cannot decode, caught up, then live), `ws.test.ts` (a config snapshot when alerts get stuck and when they recover), mobile
  `notificationNavigation.test.ts` (an alert about the server opens no thread) and
  `NeedsYouStalledPill.test.tsx` (each stuck server with its own start), `ThreadControl.test.ts` (the watch's waits, also in a parent's detail), shared `agentAwareness.test.ts` (asks
  wait, quiet completions vanish), `ProjectionStore.test.ts` (who started the latest run through
  chains of continuations, also seventeen restarts long, there and in `readRunEnd`, `returnedAt` and `lastSnoozeWakeAt`, in both shell paths),
  client-runtime `threadInbox.test.ts` (inbox time by `returnedAt` and for quiet runs, the count),
  desktop `notificationBadge.test.ts`, mobile `registrationEnvironmentSelection.test.ts`,
  `remoteRegistration.test.ts` (every server registered the same way, one without APNs asked again, a server that connects during another's
  registration, forgetting two servers at once, the Live Activity token to every server, the
  snapshot from a server that sets the count) and `appIconBadge.test.ts` (each thread once across
  environments, nothing until a server answered, 0 once none is paired, the count written again
  on foreground, also when a write was under way).
- Real clients (web and the iOS app): the Needs you section, Skip (then called No reply needed) from the row, menu,
  swipe and ask line, a reply ending an ask, and the ask line, captured on a dev server with asks a
  model read from Claude Haiku's turn ends and a question from Claude's question tool. Page asks
  arrive with
  `html_render` in a later change; their line, Open and Jump to it were checked with a page ask
  written into a dev database. Notifications were checked on a dev server with real Claude Haiku
  turns and APNs off: a quiet agent-started run; and on
  the iOS app, the icon count clearing when the last environment is removed.

## Follow-ups

- A retry of the run can ask the same question again: replaying the request uses the same command
  id, and a fresh pending request takes precedence in Needs you, so the lost ask stays beside it.
  If a retry can identify the request it replaces, close that lost ask then; equal question text is
  not enough evidence. fu-a31bc0e6 (a session holder that outlives restarts) removes the cause.
- Claude's question callback tells a withdrawal from a closed query only through the SDK's untyped
  `Query.isClosed()`. Without it a question its process took down reads as withdrawn and raises no
  ask; the runner then warns once, and the real-SDK test fails. Remove the read once the SDK types
  it or gives the abort a reason.

- APNs: reuse one HTTP/2 session per origin instead of a connection per push. Declined for now;
  the server sends tens of pushes a day.
- The T3 Connect relay path keeps upstream's five-second completion confirmation, which confirms
  from thread state, not from committed events; the relay is off in this fork, and its alerts come
  from state
  transitions, so they cannot be collapsed. Revisit if the relay is turned on.
- Needs that were open before the first start with the ledger never remind, since no subject
  records them. Declined in review (S50): a one-time edge of the first deploy.

- A request in a task delegated from another environment alerts from that environment, under the
  task's own thread; the parent in the other environment does not show it.
- On a server built before the needs-you stream, the web's shell fallback keys a subagent's request
  by its parent alone, since the shell carries only the request's kind. A second delegated
  approval under the same parent within two days stays quiet on such a server. Declined in review
  (CodeRabbit 5535): carrying the child request's id into the shell for a rollout-only path.
- The Live Activity's and the widget's rows show the `sum` server's own threads; only their count
  covers every server. So a card the app started for work on another host shows srv-2's rows, and
  srv-2 ends it when it has none: at once if it counts a thread when the phone registers the card,
  else with its next update, as the one server that drove the card did before. Rows from every
  server need the `sum` server to read the linked servers' agent activity too.
- While open, the app counts the threads of the environments it pairs; the `sum` server counts the
  environments it links to. The two match when every host is both paired and linked, as in the
  fleet.
- A host that falls asleep within one 30-second read of a thread leaving it keeps that thread in
  the `sum` server's last read and in the app's cached list, so an answered moved ask counts one
  too many until the host wakes. Accepted in review (S33): its fix, retiring a moved thread by its
  latest arrival, dropped live needs when a host slept or clocks drifted (S37, S38).
- An arrived need's alert whose first APNs attempt failed goes out with a sound on its retry if its
  thread started another move meanwhile, since the failed attempt replaced the `attempted_at` that
  marked it quiet. Accepted in review (S39): `quiet` and a delivery generation as their own columns
  need a migration, which only `main` can add; the backport to `main` can add them.
- The icon trails another server's change by up to 30 seconds, and that server's alert carries no
  count. Servers telling the `sum` server when their count changes would remove the lag, but each
  would need to know which server sums, and tower would hold a connection open.
- The server's `lastBadge` is the last count APNs accepted, not the one the phone shows: APNs can
  reorder pushes or drop an expired badge-only push. The app sets its own count whenever it is
  open, which corrects it. Declined in review (CodeRabbit 5520).
- With sound as the only channel, a tab whose audio the browser has not unlocked yet can claim an
  alert it then cannot play, and a tab that could play it skips it. Declined in review (CodeRabbit
  5499): choosing the channel would need audio readiness and a retry once audio unlocks.

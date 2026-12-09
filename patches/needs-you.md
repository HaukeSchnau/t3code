# Needs you

## Context

The user starts agents and leaves, and comes back when a thread needs them or is done. Upstream
shows a turn that ended on a question in prose as the same Completed as finished work, keeps a page
that waits for input under Working, and treats opening a thread as handling it. Only the question
tool avoids this: its thread leaves Working and shows Awaiting Input until answered. On the fork
maintainer's hosts, agents asked in prose more often than with the question tool, and 27% of those
prose asks waited over two hours or never got a reply.

## Required behavior

- An ask is something an agent needs from the user, stored on the thread with a start and an end.
  Visiting the thread never ends it; acting does.
- Two sources raise asks: a `turn_end` ask when a top-level thread's turn ends waiting on the
  user, and a `page` ask when a page asks its reader for input: `html_render` and `html_render_update`
  take an optional `ask`, one line under 120 characters (longer text is cut), and an update with
  `ask: ""` withdraws it. An update without `ask` leaves the page's ask as it is. An update that
  asks the same line keeps the ask and its first raise time; one that asks a different line
  replaces it with a new ask under a new id, so a reply or push bound to the old ask still answers
  the old decision. A question its run lost is a `turn_end` ask of that run that also carries
  `lostQuestion`.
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
  so No reply needed sticks, and not once the user wrote after the run ended. A reply still queued
  then answers the ask instead, as if the ask had been open when it arrived; cancelling that reply
  opens the ask. Neither read counts a command (`isSlashCommand`: `/compact`,
  `/compact <instructions>`, `/goal`, a provider's own), which answers no ask; the store runs that
  same function over the rows it reads. The detector's known gap below does not apply to lost
  questions. An archived thread's question still goes to the decider, which drops it and records
  the raise, so unarchiving never brings back an old question. A lost question's ask neither
  replaces the detector's turn-end asks nor is replaced by them.
- No message stores a lost question. When the server builds a message's provider input, at a
  turn's start or a steer, it quotes each lost question whose ask that message answers
  (`answeredBy`). A reply sent from the ask reads as its answer, followed by the question its tool
  call never answered. Any other reply gets a reference in front, on a line of its own with a blank
  line before the reply so Markdown that opens the reply (a code fence) stays Markdown, that tells
  the agent the reply may answer the question, then the question in full. So the quote goes
  wherever `answeredBy` goes: to the reply typed while the ask was open, the queued reply a late
  raise binds, and the reply a cancel or an edit into a command hands the ask to; an edited reply
  keeps it. A reply whose turn failed before the agent got it reaches a later turn as missed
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
- Lost questions keep an existing wire shape: an older client reads the ask as its run's turn-end
  ask and ignores `lostQuestion` and `closedByFailure`, so it shows an ordinary question. Thread
  lists don't carry `lostQuestion`; the triage card (web and mobile) and the web ask line read it
  from the thread's detail and show every question with its choices under the line.
- An ask ends when the user sends a user-authored message to the thread (any client, a
  notification reply, a page's `t3.send`), when the user chooses No reply needed for one ask or all
  of them, when the thread is settled, when the agent withdraws a page ask or asks a different
  line on the same page, or when a newer `turn_end` ask replaces the open one. A later turn that ends without an ask does not end it.
  Messages from agents, the server, notifications, delegated results, scheduled prompts,
  continuations (Resume, automatic retries), commands (`isSlashCommand`) and
  messages with no text, attachment or context do not end asks. Clients send `/compact` just ahead
  of a reply to a stale session, so it must leave the asks to that reply.
- Cancelling the queued reply that answered asks passes them to the user's next reply sent after
  the ask (a reply bound to an ask takes only that ask, and only while its run is still queued, so a run that started, failed or ended keeps what it was told), or opens them again when there is none, because the agent never got the reply.
  Editing the queued reply into a command does the same, since a command answers no ask. An ask
  stays as it is when a newer ask, open or ended, took the same place. A bound reply that takes an
  ask this way is stamped again in the same commit, so the agent reads it as the answer.
- A `turn_end` ask lands only while no user-authored message arrived after its run ended, so a
  slow detector cannot raise what the user already answered. A queued reply cancelled before it ran
  does not count. Queued runs can finish out of order, so arrival and completion times decide, not
  run order: an ask never lands under any recorded ask (open or ended) of a run that ended later,
  and it replaces the open ask of a run that ended earlier. Known gap: a reply queued behind
  another run makes the detector skip the run that ended before the reply, and cancelling that
  reply later does not bring the ask back.
- A new ask brings a settled thread back. Open asks block auto-settle. A snoozed thread stays
  hidden with asks it already had, and wakes for an ask raised after it was snoozed.
- A thread made from another thread's state (a subagent, a side chat, a fork) starts with no asks:
  what its source's agents asked waits on the source. Forks once copied them: an open copy kept a
  subagent from auto-settling on an ask its parent had long answered, and a user's fork listed
  its source's open asks as its own, under the same ids. Migration `ForkedThreadStaleAsks` clears
  those copies: an ask on such a thread that was raised before the thread existed and either has
  the id of an ask its source still holds or names a run or page of another thread. Asks a thread
  raised itself stay, and so do asks whose owner can't be told. It lives on `main` (id 174) and
  reaches `redesign` with the next refresh from `main`, because migration ids follow `main`'s
  sequence and a `redesign`-only id would collide with `main`'s 167 to 173.
- Clients decide what a thread needs with one rule, `threadNeedsYou`: the thread's own approval,
  question or secret/link request first, then a subagent's request, a guest's message, and the
  oldest ask. Run state does not matter, so a working thread whose page asks still needs the user.
  Failed runs are not needs.
- A `turn_end` ask is written for someone who has not read the thread: its text is the decision
  in one line, and it carries the choices the agent offered (`options`, two to five short replies
  in the user's words) and one line of why (`why`). Both are optional, so asks from before them,
  and page asks, show their line alone. Apps from before them read the shell and thread without
  the two fields, and drop a reply's `ask` context record, showing its reference as an unavailable
  chip that reads "Answer to: ..." (checked by decoding with the base's contracts).
- The detector prefers a missed need to a false one (the maintainer's call after the first ten
  days: 6 of 18 turn-end asks were false). Its prompt counts as no ask: a need another agent,
  thread or service owes; a question another thread asks the user itself; "I'll ask you at 09:15";
  the agent's own next steps and facts with nothing for the user to do; the user's own question
  repeated back; and anything it is unsure of. A hand-off stated rather than asked ("Whether to
  send those three is your call") counts, and each hand-off counts on its own: a relay or status
  report in the same message does not cancel it.
- One alert per problem: the detector sees the open asks of the thread and of its orchestration
  (its parent, its children and their siblings, listed and not archived) and raises nothing when
  one of them already asks the user for the same thing. An open ask covers the ending only when it
  covers every decision the message hands the user; when it covers one of two, the new ask is the
  other one. A thread's parent is its lineage parent, else the thread whose agent sent its first
  message (a launch). A thread that only messages another is not related. Runs of one
  orchestration (keyed by its top thread) are read one at a time, so two runs that end on the
  same decision raise it once; a run waits for its orchestration before it takes one of the
  three reading slots, so a busy orchestration never holds up the others. When the model says an
  open ask covers the ending and an agent replaced or withdrew that ask while the model read, the
  detector reads again with the asks open then, and checks the cover again after each read (three
  reads at most). The same holds when it was about to raise: a shown ask an agent replaced or
  withdrew may have covered another decision of the ending, so it reads again. One the user
  answered or dismissed meanwhile settled the decision, so it stays in every later read as cover,
  whichever way the model answered, and the ending stays covered. Before it raises, the detector
  reads the related asks once more and reads the ending again when one appeared meanwhile, such as
  a sibling's page asking the same; a page raised in the moment between that read and the raise is
  not caught (page raises do not take the detector's lock). The related
  threads with an open ask are found by a text match on the thread payload, checked as JSON after;
  migration ids follow main, so the partial index for that match lands with main's migration 175
  and reaches redesign with the next refresh from main.
- A reply sent from an ask (its triage card, an option on the thread's ask line, its notification)
  carries an `ask` context record with the ask's id and line, as a page's send carries its render
  id. When the message is dispatched, the server stamps the record with how the ask stood
  (`status`, `missing` when the thread no longer has it); clients' stamps are overwritten. An ask the
  message itself answered (`answeredBy`) is stamped `open`, as it stood when the reply arrived, so
  a stored reply the server delivers again (an unread steer, a steer that came too late) reads the
  same. The
  agent reads that the reply answers that ask, and for an ask that had ended, that it answers an
  older ask and must not be applied to another step. The reply answers only the ask it names:
  other open asks keep waiting, and the detector does not count it as a reply that came after a
  run, so it stops no newer `turn_end` ask. The detector's prompt still shows it as the user's
  latest message (`getUserReplyAt`), so the model can tell when an ending hands it back. A reply without the record answers every open ask, as before.
  The record's label states the decision ("Answer to: ..."), so a server from before the record,
  which drops it, still shows the agent what the reply answers. Clients show the record as a chip ("Re:" or "Older ask:"). A reply that answers a lost question it was not sent from gets the same "Re:" chip from the thread's asks, whose detail says the question was still open, as the agent reads it (`withLostQuestionReferences`, `askReplyStanding`).
  Every reply from an ask on web and mobile goes out through one function, `replyToAsk`, which
  takes the ask (a typed reply, an option, a page's send from a card, the web ask line); a card
  whose ask is gone sends nothing. Web and mobile tell the user when the server's stamp says the
  ask had ended: the outbox reports each message it delivered, a message bound to an ask goes
  into `makePendingAskReplies`, and `AskReplyNotices` at the app root reads `askReplyOutcome` from
  the accepted message by id (the thread holds it from acceptance on, also while its run waits in
  the queue or after it was cancelled), also after its card or triage is gone. A message the
  outbox dropped is never watched, and a deleted thread ends its watch. The store hands each
  reply out once (`claim`), so a remounted watcher does not tell twice, and mobile shows one
  dialog at a time (`makeNoticeQueue`), since a new Android dialog replaces the one on screen.
  While the environment is offline, a typed reply or option says "Queued as ..." from what the
  client knows. The phone posts "Sent as the answer to an older ask" when the reply endpoint
  returns `olderAsk` (mobile shows it in a dialog, as it has no toast).
- The turn-end detector classifies the final assistant message of each completed run of a
  top-level thread with the text-generation model (`textGenerationModelSelection`), at most three
  at once. It skips subagent and delegated threads, runs whose stop was requested, runs that ended
  while a request or card waited on the user (each one counts, also behind a later run's
  approval; a later run's own request does not; a sign-in request never does; as in the shell, a
  secret card counts only while its run is live; a link card the user answered after the run
  ended, such as by linking, still counts), runs without a final message, runs that set or updated a page's ask
  that the agent did not withdraw (the page's ask covers the question even once answered or
  dismissed before the run ends; each page ask records the run that last set it, and keeps its
  first raise time), and runs the user already answered. Failures are logged and
  skipped.
- T3's agent instructions tell agents to ask every decision, approval or answer with their
  question tool, including one that comes up mid-work while they keep going. The turn-end detector
  only reads the final message, so a question in an earlier message would never become a need.
- Web and mobile lists open with a **Needs you** section above Pinned: every listed thread that
  `threadNeedsYou` reports and that is not archived or snoozed, the one waiting longest first and
  needs without a start time after them. Settled and pinned threads count too. A thread there is
  not repeated in Pinned, the inbox, Working or Settled. Rows are cards with the ask's decision, or
  the request kind, under the title (the web row's hover card adds its why and options), and a rule
  closes the section. On web the header collapses like
  the other shelves (open by default). The section takes no drops; its rows drag out only as chat
  context, like Working. Asks make the row status read Input, like a question, even while the
  thread works, so a web notification for "Input needed" also fires when an ask is raised.
- **No reply needed** dismisses every open ask of a thread from the web row (hover and context
  menu), the thread header menu, and the mobile row (the swipe action that replaces Settle, and
  the long-press menu). It sits next to Snooze.
- The thread view shows the thread's oldest open ask when the thread has no request of its own:
  on web as the attention line at the end of the timeline, on mobile in the status pill above the
  composer. On web a `turn_end` ask shows its text; a page ask reads "<page title> is waiting for
  you" with Open (the page's full-screen dialog) and Jump to it when the loaded timeline holds the
  page, and "A page" otherwise. A `turn_end` ask's why is the web line's detail, and its options
  are buttons that send the option as the reply to that ask, once: the options wait while it goes
  out. The mobile pill shows the ask's text
  with a page or question icon, and tapping it opens the thread's Needs you card with the why,
  the options and a reply box, also for a snoozed thread or one the list's filter hides. Both offer No reply needed for that one ask. On mobile, background work the user can stop keeps
  the pill until it ends, because the pill holds its only Stop.

- Pages: the server indexes every page `html_render` shows (one row per render, keyed by its first
  version's attachment id) with its title, first and latest publish time, newest version and version
  count. Pages shown before the index existed are not backfilled: finding them would scan the turn
  item table, which runs to gigabytes, at startup. `html_render_update` of such a page reads that
  thread's tool calls for it and indexes it with the new version, so a failed update indexes
  nothing, and refuses an id that was never a first version shown in the thread.
- A page is seen once a client showed its newest version, loaded, in view for 1.5 seconds while
  the tab or app is in front: at least half of the page on screen, or the page covering half the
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
  sidebar's project filter (`resolveSidebarProjectScope`, shared with `Sidebar.tsx`; a chosen
  project that has not loaded yet scopes to no thread, not to all) and a snooze
  only once the environment's config has loaded; on mobile the list's environment and project
  filters, read from the list's own layout (`buildThreadListV2Items`) under the scope the lists
  resolve (upstream's `resolveHomeProjectFilterScope`, which reads a legacy per-environment scratch
  key as "No project"). A search hides the section on both, so no search applies. A card shows the project, the thread's title, how long it waited,
  the need's text with the ask's why and its options (each sends itself as the reply to the ask;
  a typed reply is bound to the ask that was on the card when the draft started, also once a
  newer ask or a question of the agent took the card, which the draft then never answers, and the
  card says "Your reply answers an earlier ask"; an answer typed for a question goes only to that
  question and stops sending once it ends; `needsYouDraftTarget`, `needsYouReplyTarget`). A page's
  send from a card answers the ask the reader saw with the version it came from
  (`pageFrameAsk`: the version's ask by `pageAskForVersion`, or the index row's ask for a page the
  card loaded from the page index, else the card's ask, which the frame keeps and the card shows
  with the page; also through the full-screen page, which sends nothing without its ask), so a send
  from an older version never answers the ask a newer one raised and no send from a card goes out
  unbound, also while the index and the thread disagree, the agent's newest message as Markdown, the page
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
  chord and no IME commit sends), `o` open, `s` snooze, `x` No reply needed, `j`/`k` next and
  previous, `Esc` closes. Letter keys and `Esc` never act with a modifier, during IME
  composition, while typing in a field (there `Esc` leaves the field, under the same guard), or in
  a layer over the deck (a menu, the page's full screen view); a page's frame keeps its own keys. A
  held `Esc` acts once, so the one that left the field does not close triage.
- Mobile: a Triage screen (route `triage`) with the same cards, a sideways swipe between them (a
  cancelled swipe springs back and stays on the card), and buttons for Send, Open thread, Snooze
  1 h and No reply needed, opened from Triage in the Needs you header and the command palette.

### Notifications and the count

- An ask's alert on the phone reads its decision, `Options: ...` and its why, and carries the
  ask's id and decision (`askId`, `askText`) so the Reply action answers that ask, also from the
  watch and once the thread no longer keeps the ask (patches/notification-replies.md); so does
  its reminder.
- Notifications mean "your turn". Web, desktop and the iPhone notify when a thread starts needing
  the user (an ask, a question, an approval, a guest's message, a subagent's or side chat's request
  on its parent) and when a run fails, also while an ask is open. A run's completion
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
  bound, used by the shell, its SQL, reminders, auto-settle and the detector through
  `userWrotePastLinkCardsAt`, which falls back to the authored time only for a shell without it). Every thread event whose
  payload is the thread carries its asks, so an ask also ends with an event that is not its own,
  such as settling. A visit's and a pull request link's events carry no thread. A
  later run, such as a wake queued right behind the user's, a hold, an archive or a reconnect
  cannot erase or repeat one. The first start puts the cursor at the current event and keeps its
  time: what started before it is history, also when a later event repeats it, so a deploy alerts
  nothing from before it. After that, a restart reads the events it missed. Before the cursor
  passes a run's end, the service stamps the thread's `returnedAt` (`thread.return`, a no-op
  when repeated). The cursor moves only once everything a batch of events calls for (subjects,
  runs to read, return stamps) is recorded. A batch that fails, or a stream that breaks, is read
  again from the cursor, backing off up to a minute, while the minute tick goes on.
- Current state only decides whether a recorded subject still alerts: when it is recorded, when
  held work ends, and again right before each delivery. Something older than ten minutes no
  longer alerts. An archived or snoozed thread alerts about nothing, though a child thread's
  request still wakes its parent, and a failure after the snooze began wakes it, also when a later
  run such as a queued wake is the thread's latest. A need that ended no longer alerts: for a
  guest, that message was sent or dismissed, whatever other messages still wait; a secret card
  ends with its run, as in the shell. A
  completion does not alert once its run has an ask: a turn-end ask in any state, or a page's ask
  that run set unless the agent withdrew it (PR 2's rule). The completion records that it was
  superseded, for good, so No reply needed never brings it back, on the phone or on a browser
  catching up. It also does not alert once the user wrote in the thread or settled it, or while
  the thread waits on something else. A failure stays its own alert, except where a lost
  question's ask takes the place of the failure it was raised for (`lostQuestion.failedAt`), as a
  turn-end ask takes a completion's: one alert per problem. That ask alerts where the failure
  would have: it goes to devices with failure alerts on as well as those with question alerts on,
  and since it is raised after the failure, it wakes any snooze the failure woke. While background work or a
  `t3_watch` watch holds a completion, it waits, also through an outage longer than ten minutes;
  its ten minutes count from the last minute it was seen held, so a long hold still ends in one
  alert, and one whose hold ended unseen, such as during an outage, alerts when it is first seen
  free.
- The ledger (migration 113) keeps the cursor, the subjects, one delivery row per device that
  wants a subject, and the completed runs the turn-end detector has to read. Subject versions,
  which browsers resume from, come from a counter on the cursor row, so pruning old subjects never
  hands a version out again. Each start prunes subjects unchanged for 30 days, but keeps needs
  still open and their reminders, so a long snooze still ends in a reminder and none reminds
  twice. One worker sends deliveries one at a time and checks each right before
  it goes out, once it holds the lock that badge and Live Activity requests share, so no delivery
  acts on state read for another or read before a request ahead of it. An ask that replaces its run's completion takes its place (the same APNs
  collapse id and web notification tag) and is quiet only on a device whose APNs accepted that
  completion; a device still waiting for the completion gets only the ask, with a sound. When a
  need ends (an ask answered or dismissed, a request resolved), its deliveries that have not gone
  out are cancelled. When APNs does not answer, the delivery counts as failed and goes out again a
  minute later, within the ten minutes: a missed "your turn" costs more than a second buzz, and
  the collapse id folds the copies on the phone. Every APNs request has a fifteen-second deadline,
  after which its HTTP/2 session is closed, so a stalled badge or Live Activity update never holds
  up an alert.
- The turn-end detector reads each completed run of a listed thread that the needs-you service
  records, by its id, so a wake queued behind it does not hide it. A read counts as done only
  after it succeeded and raised any ask. A failed read is tried again for seven and a half
  minutes, and so is a failed lookup or write of whether the run was read, each on its own, so a
  failed write does not read the run again. A start reads what was left unread in the last ten
  minutes. When reading that list fails, it is read again on the same schedule, from the last ten minutes as they are then,
  while new runs are read meanwhile.
- An ask, a pending question, approval or card, or a guest's message that still waits an hour
  after it started reminds once (`remind:<subject>`), each on its own. A need a snooze covered
  reminds an hour after the snooze ended, also when the user woke the thread early (the shell
  keeps `lastSnoozeWakeAt` after the wake clears the snooze). The server schedules reminders from
  current state each minute, so a restart after the hour still reminds, up to a day late, and a
  need snoozed for days reminds after its snooze, however long ago it started. It reads the
  thread again before recording one, so a snooze it has not seen in the events yet defers the
  reminder instead of using it up. An ask that opens
  again because the user cancelled the queued message that answered it reminds an hour after it
  opened again, also when the service reads the answer and the cancellation together, with or
  without the raise. Needs that were open before the first start do not remind.
- At 19:00 server time, if anything needs the user, one subject (`digest:<local date>`) says how
  many threads need them and names the one waiting longest. A server that was down more than 30
  minutes past 19:00 skips that day's. The hour is a constant.
- Web and desktop present the same subjects. Each environment streams the subjects it published or
  resolved in the last ten minutes (`needsYou.subscribe`); a failed read of them is retried,
  never sent as none. A browser presents each subject at most
  once: it keeps the last version it saw per environment and claims each subject, by environment
  and id (every server has its own `digest:<date>`), for two days in `localStorage` under a Web
  Lock. Only a
  tab that can present a subject claims it, through the channel it then uses: a toast in a
  focused tab, a system notification in a background one, a sound otherwise, and for reminders and
  the digest a system notification whenever those are on. When the browser refuses a system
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
  hidden by a tag filter; a failure after the snooze began still presents). A superseded completion
  is never presented: a browser catching up presents only its open ask, with a sound, or nothing
  when the ask ended. A browser that never watched an environment treats what it finds there as
  history.
- A server built before `needsYou.subscribe` reports the same orchestration protocol and answers
  that method as unknown. A tab then alerts about that environment from its threads as it shows
  them, as browsers did before for needs and failures: once when a thread starts needing the user
  (by thread and need, so the same need alerts again only after the thread needed nothing) and
  once per failed run. There are no reminders, no digest and no completion alerts, and what the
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
  window no longer clears it). The phone's count is the server's own threads, with its subagents'
  and side chats' requests on their parents, and is the one number on the app icon (APNs `badge`
  on every alert, badge-only pushes coalesced for three seconds with `apns-expiration: 0` so they
  never replace a stored alert, retried per token when a token is new or the last push failed),
  the widget and the Live Activity (`attentionCount`, also when no row is left). While open, the
  app shows the count of the server that took its device registration, which sends its pushes,
  leaves the icon alone while it does not know that server yet, and clears the icon once no server
  is paired. The watch's list waits by the same rule: a parent waiting on a subagent's approval, a
  guest's message, snoozed threads left out. A thread's detail on the watch does too, so a parent
  waiting on a child's request offers no reply that would only reach the parent.
- A thread with open asks reads as waiting for input in agent awareness, so the Live Activity, the
  widget and the watch list it, whatever its run does. These rows only display; they never alert.

## Implementation

Fork-owned files:

- `packages/contracts/src/threadAsks.ts`: the ask entry, its source and status, the 120-character
  ask text, and the shell's open-ask summary.
- `apps/server/src/orchestration-v2/ThreadAskDecider.ts`: raise, replace, guard, withdraw,
  dismiss, answer on reply, reopen on a cancelled reply, dismiss on settle; a raise also stamps
  `returnedAt`. Pure, like
  `GuestShareDecider.ts`. Keeps every open ask, every lost question whose reply waits to run, and
  the newest resolved ones, 20 in all; only a raise, withdraw or dismiss prunes, since an answer
  adds no ask.
- `apps/server/src/orchestration-v2/TurnEndAskDetector.ts`: the reactor on completed runs.
- `apps/server/src/orchestration-v2/LostQuestionAsks.ts`: the reactor that raises a lost
  question's ask from the orchestrator's event stream (`run.updated` and
  `runtime-request.updated`), started in `server.ts` next to `DelegatedTaskQuestionReactor`. On
  start it raises each failure-closed question without a raise receipt
  (`ProjectionStore.getFailureClosedQuestions`), then streams from the sequence it read at.
- `apps/server/src/orchestration-v2/userTurn.ts`: `isUserTurn`, shared by the title refresh and
  asks, and `isUserReply`, a user turn with text, an attachment or context.
- `evals/thread-asks/`: the detector eval, with cases anonymized from the first ten days'
  false asks, misses and duplicates.
- `apps/web/src/state/htmlRenderOpenRequest.ts`: lets the ask line open a page's full-screen
  dialog, which the page's frame owns with the bridge the page answers through.
- `apps/server/src/agentAwareness/NeedsYouNotifications.ts`: the event consumer that records
  subjects, resolutions and runs to read; the count; the minute tick (held completions,
  reminders, the digest); the delivery worker; the subjects stream for clients.
- `apps/server/src/agentAwareness/needsYouRules.ts`: when a subject alerts (`subjectVerdict`),
  which listed thread a child's request waits on, reminder and digest times, and what a thread
  needs for the count (`needsYouThreads`, mirroring the clients' `threadNeedsYou` with child
  requests on their parents and snoozes from `ThreadSettlementService.isSnoozed`), which is also
  the watch list's rule.
- `apps/server/src/agentAwareness/NeedsYouLedger.ts` and
  `apps/server/src/persistence/Migrations/113_NeedsYouLedger.ts`: the cursor, subjects,
  deliveries per device and runs to read. Migration 112 is needs-you PR 2's; the migrator refuses
  to skip an id, so 112 must ship first.
- `packages/contracts/src/needsYou.ts`: the subject clients receive and `needsYou.subscribe`.
- `apps/server/src/orchestration-v2/threadReturn.ts`: who started a run (`readRunEnd`) and when its
  end returns a thread.
- `apps/mobile/src/features/agent-awareness/appIconBadge.ts`: the app icon count while the app runs.
- Tests: `ThreadAskDecider.test.ts`, `ThreadAsk.test.ts`, `TurnEndAskDetector.test.ts`,
  `NeedsYouNotifications.test.ts`.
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
- On `main`, `apps/server/src/persistence/Migrations/174_ForkedThreadStaleAsks.ts`, registered in
  `Migrations.ts`, clears the copies forks took before.
- `packages/contracts/src/orchestrationV2.ts`: `asks` and `returnedAt` on
  `OrchestrationV2AppThread`, stored in the thread's `payload_json` with no migration; `openAsks`
  on the thread shell, present only when there are some, and `returnedAt`;
  `latestRunStartedByUser` and `lastSnoozeWakeAt` on the shell; `pendingGuestMessageAt` on the shell, so a guest's message
  sorts by when it waits; `card` on the pending request summary so clients can tell a secret or
  link card from a question; client command `thread.ask.dismiss`; internal commands
  `thread.ask.raise`, `thread.ask.withdraw` and `thread.return`; event `thread.asks-updated`,
  carrying the thread like `thread.guest-share-updated`. `baseSchemas.ts` adds `ThreadAskId`.
- `apps/server/src/orchestration-v2/Orchestrator.ts`: dispatches the ask commands, answers open
  asks in `dispatchMessage` in the same commit as the message, so every user-authored message
  answers them (sends, guest sends, an answer to a question card the agent did not wait on),
  reopens them in `queued-run.cancel`, dismisses them in `thread.settle`, refuses
  `thread.auto-settle` while asks are open, accepts ask commands that change nothing, stamps
  `returnedAt` in `thread.return`, and skips idle compaction and restart continuations for a thread
  settled since their service checked it. `thread.settle` cancels a queued completion wake like
  `queued-run.cancel` does (`dispatchQueuedRunCancel` lost its `disposes: "cohort"` mode).
  `streamDomainEventsAfter` (also on `ThreadManagementService`) streams from a
  sequence, so the needs-you service resumes from its cursor.
- `apps/server/src/orchestration-v2/ProjectionStore.ts`: the event in the projection switches and
  the updatedAt list, `openAsks` and `pendingGuestMessageAt` in both shell paths,
  `latestRunStartedByUser` (`runStartedByUser`, repeated in SQL as `isUserStartedShellRun`, which
  follow continuations back to the run they continue, however many, and treat a chain that loops
  as the user's), `returnedAt` and
  `lastSnoozeWakeAt` in both shell paths, `openAsks` in the awareness snapshot and settlement
  candidates, `card` on secret and link cards, and `getLatestUserReply` (the newest
  `isUserReply` message in SQL, without cancelled queued sends), which the guard and the detector
  read instead of every run and message of the thread. Under the command lock the guard reads
  only messages after the run ended.
- `apps/server/src/orchestration-v2/ThreadSettlementService.ts`: open asks block auto-settle; a
  newer ask ends a snooze; `unsettledAt` joins the anchor a finished pull request must be newer
  than to settle the thread (`pullRequestSettles`).
- `AgentAwarenessRelay.ts`, `GuestShareService.ts`, `testkit/OrchestratorScenario.ts`, client-runtime
  `orchestrationV2Projection.ts`: the new event and command in their switches. The relay's event
  filter publishes `thread.asks-updated`.
- `TurnEndAskDetector.ts` reads the completed runs the needs-you service records instead of its
  own event subscription, marks each read once it succeeded, retries a failed read, and on start
  reads what was left unread in the last ten minutes.
- Agent awareness: `packages/shared/src/agentAwareness.ts` (open asks read as
  `waiting_for_input`, a quiet run's completion projects to nothing),
  `LocalAgentAwarenessPublisher.ts` (rows only, published as they change),
  `LocalAgentAwareness.ts` (`alertTargets` and `deliverAlert` for one device,
  `setNeedsYouCount` with coalesced and retried badge pushes,
  `attentionCount` on the aggregate, also without rows, `lastBadge` per stored device; rows no
  longer alert; a Live Activity end APNs refused for now is sent again with the next publication), `ApnsProvider.ts` (`badge`, `silent`, the collapse id hashed from a collapse key, `sendBadge` with
  `apns-expiration: 0`, and `sendApnsRequest`, which closes a request's HTTP/2 session at its
  deadline), `packages/contracts/src/relay.ts` (optional `attentionCount` on the
  aggregate, which older apps ignore), `threadControl/ThreadControl.ts` (the watch's waits by
  `needsYouThreads`), `server.ts` (one ledger for the needs-you service and the detector), and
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
  `attentionCount`; `App.tsx` installs the app icon badge, which shows the count of the server
  that took the device registration and clears it once no server is paired. That owner is kept in
  the stored registration record (`persistence/mobile-storage.ts`), so a relaunch that skips
  registering still knows it, and the snapshot and the Live Activity registration go to it. A
  cold launch reads the owner from that record before registering restores it, and a record from
  before owners were kept registers again to learn its owner
  (`readAppIconCount` in `remoteRegistration.ts`, `ownerEnvironmentIds` in
  `registrationEnvironmentSelection.ts`, `AccountlessAgentAwarenessProvider.tsx`).
- Text generation: `generateTurnEndAsk` on `ProviderTextGeneration`
  (`packages/provider-core/src/server/textGeneration.ts`), its prompt in `textGenerationPrompts.ts`
  (the open asks it is shown), its operation in `textGenerationOperations.ts`, the sanitizer in
  `textGenerationUtils.ts` (`sanitizeTurnEndAskResult`, which also drops options such as
  "Neither" the agent never offered, and keeps one whose words the final message has), the
  server's `TextGeneration.ts`, and every provider: Claude runs it in a temporary directory like
  titles, Codex, Muse and OpenCode implement it, and ACP Registry, Fx and Kiro report it
  unsupported.
- `packages/provider-core/src/server/orchestrationInstructions.ts`: the question-tool line, and
  `apps/server/src/provider/agentContextBudget.json` for its measured size.
- `apps/server/src/server.ts`: starts the detector next to the title refresh, and provides the page
  index once for `/mcp` and the WebSocket handlers.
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
- Actionable asks and one alert per problem: `options` and `why` on `ThreadAsk`, `ThreadOpenAsk`
  and `thread.ask.raise` (`threadAsks.ts`, `orchestrationV2.ts`); `getOrchestrationOpenAsks` in
  `ProjectionStore.ts`, which `TurnEndAskDetector.ts` turns into the prompt's open asks
  (`turnEndOpenAsks`); `ask` on client-runtime `ThreadNeed` and on `needsYouCard`, and
  `askStillOpen`; `askPushBody` and `subjectOpenAsk` in `needsYouRules.ts` and `askId` and
  `askText` through `NeedsYouPush`, `LocalAgentAwareness.ts` and `ApnsProvider.ts`;
  `getOrchestrationOpenAsks` also returns the orchestration's top thread, which keys the
  detector's lock, and reads its candidates by the open-ask text match (main's migration 175
  indexes it).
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
  a failed turn's questions. Claude's question callback (`ClaudeAdapterV2.ts`) skips its
  withdrawal when the query has closed, read through the SDK's untyped `Query.isClosed()`; the
  query runner logs `orchestration-v2.claude-query-is-closed-missing` once when the SDK lacks it.
  `ThreadAskDecider.ts` has the raise rule, keeps lost questions apart from the detector's
  turn-end asks, passes a cancelled reply's lost question only to a reply still queued, keeps its
  ask while its reply waits to run (`trimAsks`, fed by `dispatchThreadAsk`), and quotes missed
  replies for the retry hand-off (`quoteMissedReplies`); `isAskAnswer` keeps commands from
  answering asks, and `Orchestrator.ts`'s `handOverAsks` runs for a cancel and for an edit into a
  command. A steer the turn ended before reading goes out again under one receipt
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
- `apps/server/src/orchestration-v2/TurnEndAskDetector.ts`: skips a run that set a page ask, so a
  page that asks and the turn that showed it do not make two asks for one question.
  `threadAsks.ts` adds `runId` to the page source and `ThreadAskDecider.ts` moves it with the text.
- `packages/client-runtime`: `openAsks` on `EnvironmentThreadShell` (`state/models.ts`),
  `threadNeedsYou`, `threadNeedLabel`, `sortThreadsByNeed` and the inbox tracker's `actionable`
  (`state/threadInbox.ts`), snooze wakes for newer asks (`state/threadSettled.ts`),
  `dismissThreadAsks` (`operations/commands.ts`), and the `dismissAsks` command with an optimistic
  update (`state/threadCommands.ts`).
- Web sidebar: the `needs-you` section and `needs-you-header` marker in `Sidebar.logic.ts` (section
  routing, drop targets, drop verbs, and the status checks that now read `threadNeedsYou`),
  `Sidebar.drag.ts` (the section in the drag projection), `Sidebar.tsx` (partition, list items,
  header, No reply needed handler), `sidebar/SidebarListMarkers.tsx` (the header),
  `sidebar/SidebarThreadRow.tsx` (the need line and hover button), `threadActionMenu.logic.ts`,
  `hooks/useThreadActionMenu.ts`, `hooks/useThreadActions.ts` and `contextMenuFallback.ts` (the menu
  item and its icon).
- Web thread view: `askNowItem` in `chat/ThreadActivityBanners.tsx`, `chat/useThreadLifecycle.tsx`
  (the attention line after a subagent's request), `chat/useTimelineFollow.ts` (`revealHtmlRender`),
  `chat/HtmlRenderFrame.tsx` (registers to open full screen), `ChatView.tsx` (passes the timeline
  in).
- Mobile: `features/threads/threadListV2.ts` (section, ordering, status, swipe action, move
  sections), `features/threads/thread-list-v2-items.tsx` (header, need line, swipe and menu),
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
  `features/threads/thread-list-v2-items.tsx`, and a `triage` flag on `ThreadHtmlRender`
  (`features/threads/HtmlRenderWebView.tsx`) that sends a card's page through triage and carries
  over to its full-screen route (`triage` on `AttachmentFileScreen.tsx`'s params, read by
  `htmlRenderRouteBridge` in `features/pages/threadPages.ts`). Web replies queue through
  `enqueueComposerSend` with `inheritThreadSettings` (patches/durable-client-command-outbox.md). The
  page host gives a refused send back to the page (patches/html-render-bridge.md). Docs:
  `docs/user/thread-sidebar.md` (Triage what needs you) and `docs/user/keybindings.md`.

## Removal

Retire this patch when upstream tracks what agents ask the user as durable state that only acting
ends, detects turns that end waiting on the user, and lists those threads apart from finished ones.
Retire the page index and lists when upstream keeps an index of html renders with seen state; drop
migration 112's table only with a migration that removes it. This patch's notification rules go
when upstream notifies by who started a run and counts what needs the user on every surface. The
web's alerts from shells go once no server built before `needsYou.subscribe` is in use. Retire
triage with the rest; it only reads the Needs you set and the existing reply, answer, snooze and
dismiss paths.

## Verification

- `ThreadAskDecider.test.ts` covers raise, replace, the guard, runs that finish out of order, a
  later run's ask in any status winning, page text and run updates, unsettle and `returnedAt`,
  withdraw, dismiss one and all, trimming, answering, reopening and settle.
- `ThreadAsk.test.ts` covers answering on a user's message (context-only too), a question card
  answer and not an agent's or an empty message, reopening on a cancelled queued reply, a turn-end
  ask landing past a cancelled queued reply or a Codex retry, the guard's reply read starting at
  the run's end, dismiss, settle, auto-settle refusing open asks, and unsettle through the
  orchestrator, with every shell path agreeing.
- `TurnEndAskDetector.test.ts` covers the detector's skip rules (including a run that showed or
  updated a page that asks, but not another run's page ask) and its guarded raise.
- `ThreadSettlementService.test.ts`, client-runtime `threadInbox.test.ts` and
  `threadSnoozed.test.ts` cover settlement, snooze, the inbox and `threadNeedsYou`.
- `ThreadForkService.test.ts` (a fork and a side chat) and provider-core
  `subagentProjection.test.ts` (a subagent) start without their source's asks;
  on `main`, `174_ForkedThreadStaleAsks.test.ts` clears copies, also a nested subagent's and those whose
  source already trimmed them, and keeps a thread's own asks, asks of unknown owner, and a thread
  whose source is gone or holds malformed asks.
- `evals/thread-asks` measures the detector prompt; `evals/mcp-tool-use` secrets, follow-up and
  question cases check the instruction line. Round 2 (Claude Haiku 5.5): 50 cases, with the
  review's false asks, misses and duplicates; the old prompt passed 23 (it reproduced the two
  relays, the stated hand-off and both duplicates, and gave no options or why), the new one 50 at
  five samples each. Review round 1 added two cases where an open ask covers one of two decisions
  the message hands the user. At ten samples the earlier prompt passed the stated hand-off 7 times,
  the mixed old-and-new case 10 and two-hand-offs-one-covered 6; the prompt that judges each
  hand-off on its own passed all 30, and 51 of the 52 cases (256 of 260 samples) at five samples,
  where the miss was a why-style check that passed 8 of 10 on a rerun.
- Round 2 tests: provider-core `textGenerationPrompts.test.ts` (the open asks in the prompt, the
  result sanitizer), `TurnEndAskDetector.test.ts` (open asks passed, options and why raised, a
  covered ending raising nothing, their order and limit, one run of an orchestration at a time, a
  second read only when an agent replaced or withdrew the covering ask, another orchestration
  reading while one waits for its lock, the prompt showing a reply bound to an ask, an answered
  cover kept past an unrelated withdrawal, a sibling's page found before the raise, a withdrawn
  page that covered one decision read again before the raise),
  `ProjectionStore.test.ts` (parent, children and siblings by lineage and by launch, without
  subagents, archived or unrelated threads, the top thread, bound replies left out of the latest
  reply and kept in `getUserReplyAt`, a link card waiting past a bound reply and its run),
  `ThreadAsk.test.ts` (the queued bound reply that takes a cancelled reply's ask, restamped),
  `ThreadAskDecider.test.ts` (`withAskReplyStatus`, bound replies answering only their ask, also
  after a cancelled reply, a page that changes its decision), `ThreadControl.test.ts` (a
  notification reply to a dismissed ask, bound and reported; one sent to its ask past a newer
  question; one bound to an ask the thread no longer keeps, reported on a retry), client-runtime
  `needsYouTriage.test.ts` (a draft keeps its ask or its question; the deck opens on a tapped
  thread; a page send answers its version's ask; the server's stamp read from the rows), mobile
  `htmlRenderRouteBridge.test.ts` (a full-screen page's send bound to its ask), web
  `askReply.test.ts` (offline only says queued), shared
  `composerContextReferences.test.ts` (the label that names the decision), provider-core
  `textGenerationPrompts.test.ts` (an offered way out kept), contracts `threadAsks.test.ts` (old
  asks without options, bounds) and `composerContext.test.ts` (the `ask` record).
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
  fits, no choices when a label is too long, a typed reply answering every open ask while it stays
  as the user wrote it, a `/compact` sent ahead of the reply staying a command, a reply to a pruned
  ask leaving the question open, and an answer to one of two lost questions leaving the other open.
  What the agent gets runs through the effect worker into a capturing adapter: the reply a late
  raise binds, or one typed while the ask was open, comes with the question and the reply after it
  without; so do the reply a cancel hands the question to, a reply sent from the ask (as its
  answer), an edited reply, the next reply when the answering one is edited into a command (with
  none, the ask opens), and replies with 200 context records. `ThreadAskDecider.test.ts` covers the
  raise rule, lost questions beside the detector's asks, a cancelled reply passing a lost question
  only to a reply still queued (not a starting one), and never to a command, the lost question kept
  past the limit while its reply waits, and `quoteMissedReplies`; `LostQuestionAsks.test.ts` also
  covers a reply reordered ahead that built its turn, a missed reply's quote in the next turn, and
  20 newer settled asks; `EffectWorker.test.ts` the steer fallback's shared receipt;
  `ProviderTurnControlService.test.ts` a steered reply with its question; `ProjectionStore.test.ts`
  that the latest reply passes over exactly what `isSlashCommand` reads as a command, past a run of
  commands longer than one read; `ThreadAsk.test.ts` a turn-end ask landing past a command sent
  after its run; shared `composerContextReferences.test.ts` the agent's text either way, a reply
  whose own reference an edit removed, the reference on its own line, `lostQuestionsAnsweredBy` and
  `askReplyStanding`; web `MessagesTimeline.browser.test.tsx` the chip on the reply that answers
  and a reply's opening code fence under it. The marks:
  `ProviderSessionManager.test.ts` (a runtime-error release marks, a shutdown does not, and an
  answer that lands while a failed release writes stays), `ProviderEventIngestor.test.ts` (a failed
  turn marks the questions it dismisses), `ClaudeAdapterV2.test.ts` (a question stays open when the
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
  place during a drag. Mobile `threadListV2.test.ts` covers the section's members, order and
  exclusion from Pinned, Working, Settled and Snoozed.
- `mcp/toolkits/core.test.ts` covers `ask` raising, updating, truncating and withdrawing page asks,
  refusing an update of a later version's id, and the index writes for each version.
  `HtmlRenderIndex.test.ts` covers list order, paging, the thread filter, seen (per thread, cleared
  by a new version, not on a deleted thread), the asks filter from the thread's open asks, deleted
  threads, indexing a page shown before the index, and which thread changes reach which change
  stream. Web `PagesPage.browser.test.tsx` covers Load more after a new page and a removed one.
  client-runtime `htmlRender.test.ts` covers the in-view rule. `RpcAuthorization.test.ts` and
  client-runtime `commandPermissions.test.ts` cover the RPC scopes. `evals/mcp-tool-use` cases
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
  render id with a send that falls back to the card's ask, a card without an ask taking no typed
  reply, the stamp read from the accepted message, and each accepted reply to an ask watched once. Web `triageKeys.browser.test.ts` covers the key guards (fields, editors, menus, the
  page's full screen view, modifiers, IME input including keyCode 229, held keys, Esc from the reply
  box, Shift+Esc and a held Esc, Enter chords); `keybindings.test.ts` covers the triage chord per
  client. Mobile `triageDeck.test.ts` covers the deck under a legacy "No project" filter and a
  card's next page starting at its newest version,
  `threadPages.test.ts` a page expanded from a card refused behind the card's queued reply, and
  `android-workspace-navigation.test.ts` Back from a thread opened in triage. Web
  `durableCommandOutboxDelivery.test.ts` covers a triage reply delivered with the thread's settings
  and a delivered reply bound to an ask watched for its stamp (mobile `threadOutboxDelivery.test.ts`
  the same), `askReply.test.ts` a page's context kept beside the ask, and mobile
  `htmlRenderRouteBridge.test.ts` a full-screen page without its ask sending nothing and
  `noticeQueue.test.ts` two notices shown one after the other.
  `HtmlRenderIndex.test.ts` covers the list's lookup by render id.
- Notifications: `NeedsYouNotifications.test.ts` drives the service with committed events over a
  real ledger, across restarts (an ask replacing its run's Done and No reply needed staying
  quiet; a user's run alerting, failing and returning its thread with a wake queued behind it,
  the wake quiet; each delivery checked right before it goes out; a held completion staying
  replaced by its ask after No reply needed; a completion held past the window alerting once a
  watch closes without an event; every pending request alerting on its own, a subagent's approval
  on its parent; a failed delivery not retried once the need ended, also a guest's message sent
  before the service read it while another waits; start retried until the
  cursor is seeded; nothing for the past on a deploy; a restart between recording and sending,
  and one before the cursor moved; reminders after a restart, a snooze and a wake; the digest;
  the count before alerts and never waiting on APNs; archive and unarchive; a failed batch, stream
  or return stamp read again from the cursor; a page ask covering its run's Done; a run that ends
  again under its id; a reopened ask reminding, also when its answer and cancellation, or its
  raise with them, come in one batch; a long snooze reminding past the pruning, and a need that reminded never again; a
  reminder a snooze defers before the service read it; a secret card whose run ended; a hold
  across an outage, also one that ended during it; a failed read of the subjects retried;
  settling ending an ask; versions across pruning), `TurnEndAskDetector.test.ts`
  (reads only after success, retries within the window, also of the ledger's lookup and mark, a
  run another process read, recovery of
  the user's run with a wake queued behind it, also after a failed first read of that list, a later run's question and its own completed
  secret card or a sign-in not covering it, a link card the run left waiting behind a later run's
  approval or linked before the read), `ThreadAsk.test.ts` (`thread.return`, quiet runs
  on settled threads, a late failure on a thread settled after it),
  `ThreadNotificationCoordinator.logic.test.ts` (new subjects by version, the cursor kept before
  waiting subjects, the presentation channel, claims per environment that expire, the stream or the shells
  for an older server, alerts from shells by thread and need), `ThreadNotificationCoordinator.badge.browser.test.ts`
  (the badge, each subject once per browser across reconnects, tabs and reloads, history for a
  first-time browser, the quiet replacement, catching up past a superseded Done, a subject waiting
  for its thread, also across snapshots queued behind another tab's claims, an ask waiting until
  the tab's thread shows it open, a failure on a snoozed
  thread, resolved subjects, also when the resolution, the thread's load and a snapshot without
  the subject queue behind the claims, a waiting subject a snapshot leaves out, archive and
  unarchive, the digest in one tab, a reminder and an alert the browser refused left to a tab
  that can present them, or shown as a toast in a focused one), `LocalAgentAwareness.test.ts`
  (rows never alert, a push token that changed while a Live Activity registered, a refused end sent
  again, one alert per device and what became of it, an alert decided only once it
  holds the lock, coalesced and retried badges, the count without rows),
  `ApnsProvider.test.ts` (payloads, headers, collapse ids, the deadline closing a stalled
  request), `ThreadControl.test.ts` (the watch's waits, also in a parent's detail), shared `agentAwareness.test.ts` (asks
  wait, quiet completions vanish), `ProjectionStore.test.ts` (who started the latest run through
  chains of continuations, also seventeen restarts long, there and in `readRunEnd`, `returnedAt` and `lastSnoozeWakeAt`, in both shell paths),
  client-runtime `threadInbox.test.ts` (inbox time by `returnedAt` and for quiet runs, the count),
  desktop `notificationBadge.test.ts`, mobile `registrationEnvironmentSelection.test.ts` and
  `remoteRegistration.test.ts` (the owner of the device registration, kept across a relaunch and
  read on a cold launch, learned again for a record from before owners, and no icon count while it
  is not known).
- Real clients (web and the iOS app): the Needs you section, No reply needed from the row, menu,
  swipe and ask line, a reply ending an ask, and the ask line, captured on a dev server with real
  turn-end asks from Claude Haiku and a question from Claude's question tool. Page asks arrive with
  `html_render` in a later change; their line, Open and Jump to it were checked with a page ask
  written into a dev database. Notifications were checked on a dev server with real Claude Haiku
  turns and APNs off: a Done and its ask taking its place without a second sound, a quiet
  agent-started run, a server stopped while the detector read a run still giving one ask; and on
  the iOS app, the icon count clearing when the last environment is removed.

## Follow-ups

- Threads that only message each other (a coordinator and another coordinator's threads) are not
  related, so the same decision can still ask in two orchestrations. In the review, two of the
  three threads that asked about one disk were one orchestration.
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
- The T3 Connect relay path keeps upstream's five-second completion confirmation, which fires
  before the turn-end detector; the relay is off in this fork, and its alerts come from state
  transitions, so they cannot be collapsed. Revisit if the relay is turned on.
- Needs that were open before the first start with the ledger never remind, since no subject
  records them. Declined in review (S50): a one-time edge of the first deploy.
- The web digest follows the server's 19:00 and, with several environments, comes from each
  server with only its own count. A browser-local digest across environments needs a client-side
  merge of their needs. Declined in review (S49).
- A request in a task delegated from another environment alerts from that environment, under the
  task's own thread; the parent in the other environment does not show it.
- On a server built before the needs-you stream, the web's shell fallback keys a subagent's request
  by its parent alone, since the shell carries only the request's kind. A second delegated
  approval under the same parent within two days stays quiet on such a server. Declined in review
  (CodeRabbit 5535): carrying the child request's id into the shell for a rollout-only path.
- The server's `lastBadge` is the last count APNs accepted, not the one the phone shows: APNs can
  reorder pushes or drop an expired badge-only push. The app sets its own count from the server
  whenever it is open, which corrects it. Declined in review (CodeRabbit 5520).
- With sound as the only channel, a tab whose audio the browser has not unlocked yet can claim an
  alert it then cannot play, and a tab that could play it skips it. Declined in review (CodeRabbit
  5499): choosing the channel would need audio readiness and a retry once audio unlocks.

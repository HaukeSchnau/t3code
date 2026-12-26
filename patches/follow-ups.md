# Follow-ups

## Fork requirement

Threads often end with work worth doing later. Agents write it down as a follow-up that knows the
thread and message it came from, so whoever picks it up later has the full context. The user sees
follow-ups in the app, they come back on their date, and picking one up starts a thread that
links back. Upstream has scheduled tasks, which wake a thread at a time, but nothing
that keeps a tidy list of open work with its origin.

Agents write far more follow-ups than get closed, and the user often can't tell what one is about,
having never seen its thread. So a follow-up says who moves it next and explains itself in plain
words, and the model is general task tracking (parts at any depth, dependencies, priorities) so
clients can show how work connects without asking an agent. The name stays "follow-up" because
"task" already means delegated and scheduled tasks in T3.

## Behavior

- **One store per space.** An environment keeps its own follow-ups unless `T3CODE_FOLLOW_UP_HOME`
  names another environment (the maintainer's `~/infra` sets it per host from `lib/managed-hosts.nix`:
  the personal machines name srv-2, dev-hauke keeps its own). The server advertises the home as
  `ServerConfig.followUpHome`, its own id when it keeps its own. Clients show the stores of the
  homes their switched-on environments name, so an environment mode that switches between personal
  and work machines switches stores too.
- **Two agent tools.** `follow_ups` searches and reads, `follow_up_save` writes, defines types,
  closes and merges. Every tool description lands in every agent's context, so the feature stays at
  two tools. On an environment whose home is elsewhere, both tools forward to the home over the
  existing peer link (`PeerForwarding.call`), so each personal machine needs a link to the home and
  Linked environments switched on.
- **A call can name another home.** Homes stay apart on purpose: dev-hauke's holds work matters. An
  agent that solved a follow-up another home keeps passes that home's `environmentId`, or the
  follow-up's full link wherever a tool takes an id. No search asks two homes, and one call names
  one home, since follow-ups in different homes can't refer to each other. Links are cut to bare ids
  before the call leaves, so a home from before this change never gets one. The link's access and
  the caller's modes hold as for any forwarded call. A failure names the home that was asked, and
  `notFound` names the ids it lacks, because an empty list read as "no such follow-up".
- **Origin is T3's.** A save records the calling thread and the user message that started its turn.
  The home sees a forwarded call as the link, not as a thread, so the forwarding environment sends
  its caller as `fromThread`, completed with its own environment id and the thread's title, which
  the home cannot read. Agents use the same field when a follow-up came from another thread they
  read. The home takes a thread on another environment as given and checks only its own threads,
  so anyone who may save there can name any origin; the maintainer's links are full access, and
  fenced links can save too (`linkedCallers: "allowed"`).
- **Lanes say who moves it.** `you` needs the user, `ready` waits for the user to start an agent
  on it, `check` waits on a date or an event (so it has `dueAt` or `condition`), `idea` is owed to
  nobody. An agent's new follow-up needs a lane, a plain-language `summary` and a one-line `next`
  step; the user's quick captures and follow-ups from before lanes have none. The writing rule
  sits in the `follow_up_save` description, the one text every writing agent reads.
- **Work connects.** `parentId` makes a follow-up part of another, at any depth; a parent is work
  one thread can do together. `dependsOn` lists what it waits on. A save that would make either a
  cycle fails, and merging a follow-up moves what waited on it to the one it merged into. Reads
  derive `blocks`, `blocked` and child counts from the other rows, so the store never keeps two
  copies of a relation.
  Closing a parent with open descendants fails and names them, unless `cascade` closes them with
  the same status and result. `links` stays for loose relations. Lists a save passes replace the
  stored ones, and the tool description says so.
- **Stale work expires.** The due scan also drops open `ready` and `idea` follow-ups whose last
  activity (creation, a sighting, or the user's own change) is more than 30 days old, logged by the
  `expiry` actor. Agent edits don't count, so the gardener cannot keep work alive by touching it.
  A parent waits until its children closed. An agent that runs into a known problem adds
  `seenAgain`, which records a sighting with its thread as origin and reopens what expiry closed.
  Migration 147 dates existing follow-ups' activity from the upgrade, so none of them expires
  before the user has seen lanes in the app.
- **Short search rows.** Every agent searches before it writes, and whole rows ran 2,760
  characters each. `follow_ups` rows leave out `body`, `fields` and all but the last sighting
  unless the caller passes `ids` or `full`. Each result also carries `counts`, the open
  follow-ups per lane with snoozed ones apart, so a page that reads 100 rows still says 111 when there are 111.
- **News is not an edit.** `newsAt` moves when a follow-up is written, changes status or lane, gets
  a new `next` while in lane `you`, is seen again, or comes back on its date. The gardener rewords
  summaries every night, which moves `updatedAt`, so "new" and "changed" read `newsAt`. The migration
  dates existing rows from the row and from the change log's status changes.
- **A map of the user's setup.** `T3CODE_FOLLOW_UP_MAP` names a JSON file of machines, services,
  repositories and outside services, which the maintainer's `~/infra` generates. `touches` names
  its nodes; unknown ids stay plain tags. The home re-reads the file on every scheduler tick, so a
  deploy that rewrites it needs no restart, keeps the last good map when the file breaks, and sends
  the map with the snapshot and to `follow_ups` with `includeMap`.
- **A board, not a list.** The Follow-ups page and tab sort open follow-ups by lane from the
  snapshot alone (`followUpBoard.ts` in client-runtime, shared by web and mobile): Needs you as
  cards with Answer, Snooze 30 days and Drop, on mobile also Do what you recommend (when the card
  has a `next`, it answers "Yes, go with your recommendation."), ordered by priority, then date,
  then oldest; Ready to start with parents first, each with its
  open parts and one Start that hands the thread a brief of the open subtree and marks every
  member picked up; then Unsorted, Picked up, and folded Later and Checks. A question for the user
  gets its card wherever it sits, also when it comes back from a snooze. Ideas and parts moved to a
  later date leave their parent's thread and show in Ideas and Later. Ideas get no count. The
  snapshot carries the last 12 weeks' written, done and dropped counts (ideas aside), so the flow
  chart needs no closed list. The map columns are hosts with what runs on them; a node counts the
  follow-ups that touch it or anything on it, and choosing one filters the board the same way. The
  web Graph draws parts beside their parent and dashed arrows to what each one waits on.
- **Old servers, new clients.** Fields added after the first release decode to their empty value
  when a server leaves them out, so a client or forwarding environment one release ahead still
  reads the home.
- **Types keep the vocabulary.** Fields belong to a type from the registry; saving an unknown type,
  a field the type lacks, or fields without a type fails with the names that exist. A type cannot
  drop a field that follow-ups still use.
- **Every change is logged** in `follow_up_changes` with its actor, so the nightly gardener's edits
  stay visible and reversible.
- **Dates bring follow-ups back.** The server's scheduler sets `returnedAt` when `dueAt` passes;
  moving the date clears it. Returned follow-ups lead the Follow-ups page under Back now, and a
  returned question goes back to Needs you with its card. They stay
  out of the thread lists on web and mobile: the user scrolls those for threads, and follow-up rows
  there were clutter. `dueAt` is stored as UTC ISO text so the scan compares strings.

- **Links, not ids.** Both tools return each follow-up's `link`, `t3-follow-up://<home>/<id>`
  with its title as the label, and their descriptions tell agents to name follow-ups by it. A
  forwarding environment rebuilds the links of the home's answer, so they name the home whatever
  the home sent. Outside MCP clients get no link: no hosted page opens a follow-up, unlike the
  hosted thread links they get. Clients render the links as chips with the current title and
  status, read from the home's open list, and its closed list only when the open one lacks the
  link. A link whose home isn't connected, or whose follow-up is gone, stays a plain link with the
  agent's label. Web opens `/follow-ups?home=<home>&id=<id>`, mobile the `FollowUp` route.
- **A nightly gardener.** The maintainer's `~/infra` declares it on each home as a scheduled task
  (`patches/declared-scheduled-tasks.md`), with a prompt that names the home's members, so T3 has
  no gardener of its own. Settings runs it at once. Saves from its thread log as an agent's; the
  `gardener` actor kind stays for changes the built-in gardener logged, and migration 110 still
  creates `follow_up_gardener_runs`, which nothing reads anymore. The snapshot still sends
  `lastGardenerRun: null` because older clients require the key; drop it once every client has
  updated past the release that removed the built-in gardener.
- **Hints at thread start.** The first turn of a top-level thread a user started (not a scheduled
  task or a goal command) gets one line naming open follow-ups whose title its first 2,000
  characters mostly repeat (two or more title words, at least 60% of them) or whose id it cites.
  It reads the 100 most recently updated open follow-ups. Weak matches stay silent. Turn start sits below the peer link in the layer graph, so the server
  above registers the lookup in `FollowUpHints`; without it, and after two seconds, there is no
  hint. The line goes to the provider only, beside the restart note.
- **Loose ends at settle.** One line in the agent instructions says that an agent asked whether a
  thread is done or can be settled saves each remaining loose end with `follow_up_save`, searching
  first. It names that question on purpose: a broader wording sent agents on follow-up detours
  during ordinary work. Upstream adds its own settle line ("Asked to settle a thread, this one too:
  `t3_thread_organize`", #26765). At the sync, merge the two into one line that covers "settle
  this thread" too, so a settle request saves loose ends before it organizes the thread.

## Upstream touch points

- `apps/server/src/persistence/Migrations.ts` (fork migrations 110 and 147).
- `packages/contracts/src/rpc.ts` (`ForkWsRpcGroup`) and `server.ts` (`ServerConfig.followUpHome`).
- `apps/server/src/orchestration-v2/ProviderTurnStartService.ts` (the hint joins the inline
  context of a thread's first turn).
- `apps/server/src/cli/config.ts` and `config.ts` (`T3CODE_FOLLOW_UP_HOME`, `T3CODE_FOLLOW_UP_MAP`).
- `apps/server/src/ws.ts` (fork RPC layer and the config field), `server.ts` (layer wiring),
  `mcp/McpHttpServer.ts` (toolkit registration), `provider/agentContextBudget.json`.
- `packages/provider-core/src/server/orchestrationInstructions.ts` (the loose-ends line).
- Web: the sidebar utility menu, `mainAppLocation.ts`, the command palette, and
  `CustomSnoozeDialog.tsx` (optional wording for Later).
- Links: `packages/shared/src/markdownHast.ts` (the scheme passes sanitizing),
  `mcp/McpInvocationContext.ts`, the web `ChatMarkdown.tsx` anchor and `ContextChip.tsx` (a
  `follow-up` kind and accent), and on mobile `ThreadFeed.tsx`, `enrichedLinkPresentation.ts`,
  `useEnrichedLinkVariants.ts` and a `list-todo` chip icon.
- Mobile: a Follow-ups workspace tab after upstream's shared Pull requests and Issues slot, so the
  bar holds four tabs and Settings, across `navigation-tab-order.ts`, `workspace-tabs-state.ts`
  (a one-page tab, like Usage and Workflows), the root screens, `WorkspaceExtraTab.tsx` and the
  native tab bars (`T3SidebarTabBarView.swift`,
  `T3WorkspaceNavigationModule.kt`, so a new tab needs a native build); the `FollowUp` route in
  `Stack.tsx`.
- Quote to follow-up: on web `followUps/QuoteFollowUpAction.tsx`, which
  `AssistantSelectionToolbar.tsx` and `AssistantSelectionMenu.tsx` mount beside Cite; on mobile `ThreadFeed.tsx`,
  `EnrichedMarkdownText.tsx` and `SelectableMarkdownText.types.ts` pass a selection menu item to
  the markdown library.
- Phone capture: the `FollowUpCapture` route in `Stack.tsx`, the app shortcuts (iOS now publishes
  "New task" and "New follow-up" quick actions too) and the mobile command palette.

## Removal

Remove when upstream keeps agent-written follow-ups with their origin and shares one store across
linked environments. Migrations 110 and 147 must stay in the registry.

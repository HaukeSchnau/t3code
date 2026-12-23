# Mobile thread find

## Requirement

Find in thread works on iOS and Android, not only on web and desktop. It shows a find bar in the
composer's place with the match count, steps to the previous and next match, and scrolls the feed
to the current one. Cmd+F opens find while a thread is in front, and Android has a Find action in
the thread header. Thread search hits from the thread list and the command palette use upstream's
open-at-message jump (`threadMessageJump.ts`) and do not open find.

## Why upstream does not cover it

Upstream ships find on web and desktop only (`chat.find`, `ThreadFindBar` and `useThreadFind` in
`apps/web`). The server half, `orchestration.searchThread` in `orchestration-v2/ThreadFind.ts`, is
client-neutral, so mobile uses it as is and adds no server code.

## Implementation

- `apps/mobile/src/features/threads/use-thread-find.ts` sends the query, the reader's place
  (`start`) and step offsets to `searchThread` through `orchestrationEnvironment.threadFind`. The
  server counts in user messages, assistant messages and plans, and stepping wraps there. The hook
  keeps the last answer while the next one loads and recounts 300 ms after the thread's items
  change, without moving the reader. Upstream's `ThreadTimelineFeed` keeps the feed out of
  `ThreadDetailScreen.tsx`, so the screen passes the quiet turn items as that signal; they hold
  through streamed text, and a reply recounts when it completes.
- `thread-find-feed.ts` maps feed rows to the server's entry ids (message id for messages, item id
  for plans) and works out which run fold, work group and plan row hide a match. `ThreadFeed.tsx`
  opens those folds while find is open, keeps them open when find closes, pages in older history
  until an unloaded match arrives (at most 20 pages), and scrolls the row into view. It places a
  match in a long message by its position in the text. The revealed folds go into upstream's
  `useThreadFeedPresentation`, and the reveal uses the list's tool-call visibility so it names a
  row the list shows. `findActive` turns off Legend List's `maintainScrollAtEnd` while find is
  open.
- Rendered Markdown cannot carry marks: `react-native-enriched-markdown` has no range highlight
  API, and its `==highlight==` syntax has one colour and skips code. Find therefore marks matches
  only in plain text, which today means an expanded plan row (`ThreadFindText` in
  `thread-find-highlight.tsx`).
- `ThreadRouteScreen.tsx` owns whether find is open and registers Cmd+F (`focusSearch`) while the
  screen is focused. `ThreadDetailScreen.tsx` renders `ThreadFindBar.tsx` in the composer slot and closes find before
  any path that focuses the composer. Android Back closes find first.
- `ThreadHeader.tsx` adds a Find action to upstream's `AppBar` on both platforms.
  `ThreadRouteScreen.tsx` passes `onOpenFind`; the draft header has no Find.
- `WorkspaceListHeader.tsx` and `WorkspaceListHeader.android.tsx` register the sidebar's Cmd+F
  handler once, so a sidebar re-render does not take the shortcut from an open thread.

## Removal

Drop this patch when upstream ships find in the mobile app.

## Verification

`thread-find-feed.test.ts` covers fold reveal and the starting entry. After a sync, on a device:
type a query in a long thread, step through matches across a collapsed run and into unloaded
history, open a thread from a thread search hit (it should land on the message without find), and
press Cmd+F on an iPad keyboard with the sidebar open.

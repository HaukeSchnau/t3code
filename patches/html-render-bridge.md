# html_render page bridge

## Why this patch exists

Upstream's `html_render` pages are one-way: a page can size itself, open links and forward
shortcuts, and nothing more. Hauke wants pages that act as small apps in a thread: answer the
agent, remember what the reader did, be replaced by newer versions, call T3's own tools, and
show live data, such as the follow-up gardener's overview. Upstream has no such bridge for html
renders; MCP Apps cover only third-party MCP servers through a provider session.

## Requirements

- A page calls `window.t3.send(text)`, `t3.callTool(name, args)`, `t3.subscribe(source, args,
  onData, onError?)` and `t3.copy(text)`. Sends, copies and tool calls that change things need the
  reader using the frame (focus plus transient activation, or the mobile relay's `active` flag)
  and one trusted click each. Tool calls that only read run without one, so a page reads when it
  opens; the server says which calls read, and the host spends the click only when it answers
  `ConfirmationRequired`. Sends carry an `html-render` context record,
  which the agent sees as a line saying the page wrote the message. A send the client refuses
  (`HtmlRenderHostRefusal`, such as triage's one send per thread at a time) never went out, so it
  spends neither the click nor a place under the message cap, and the page can try again.
- `t3.subscribe` returns an unsubscribe function and calls `onData` with the source's data when
  the page subscribes and again whenever it changes, while the page is open. A failed read calls
  `onError` and keeps the subscription. A page keeps 8 at a time; frames of one render asking for
  the same data share one server stream. The sources:
  - `follow_ups` takes the `follow_ups` tool's arguments and sends its result whole. It follows
    the follow-up store's change stream, or polls every 30 s on an environment whose follow-up
    home is elsewhere, since this server can't watch that store.
  - `threads` takes `t3_thread_list`'s arguments and sends its result, whose `status` is each
    thread's live status. It follows thread and run events, not transcript updates.
  - `pull_requests` takes `{ threadId?, states? }` and sends `list_thread_pull_requests`' answer
    with each pull request's last known `checks`, `review` and `mergeability`. It follows the
    thread's pull request events.
  - `usage_limits` sends the providers' usage windows and the usage limit sources, what the Usage
    page shows, following both change streams.
  - `calder_runs` takes `{ project, pullRequest?, limit? }` and sends Calder's runs. T3 reads
    Calder's own UI RPC at `T3CODE_CALDER_URL`, the controller's private address, where it needs
    no sign-in, as the calder CLI does. It re-reads on the changes Calder pushes for the project
    and once a minute, since that feed has no replay.
    Reads run as the page's tool calls do, at most once a second per subscription, and outside the
    page's rate limit, since changes set their pace.
- Attachment pages, html_render ones among them, are served with `connect-src 'none'`: no fetch,
  sockets or EventSource, so T3 data reaches a page only through the bridge. Scripts, styles and
  images still load from anywhere. `html_preview` serves pages under the same limit, so a blocked
  fetch shows in its console output. Workspace file previews and MCP apps keep their network.
- A bridge serves one document. The page posts an unload notice on `pagehide`, and the host ends
  its bridge before a document the frame navigates to can post; web also ends it at the frame's
  second load, for pages from before the notice. Mobile's relay drops a navigated page itself.
- `follow_ups` and `follow_up_save` are page tools. The first `follow_up_save` of a render asks,
  and the dialog can let the render keep saving without asking (`REMEMBERABLE_PAGE_TOOLS`); the
  server keeps that grant per render in `html_render_grants`. Each save still needs its click. The
  grant covers the home this machine uses: a save that names a home always asks.
- `localStorage` in a page is a shim over one server-stored map per render (64 KiB), passed in the
  URL fragment at load. The page hands each change to its host on the next tick; the host
  debounces the write and sends it when the page's last view goes away or the app leaves the
  foreground, because a torn-down frame never gets to flush. Every version shares it; last write
  wins. Guests read it and cannot write it. Where the opaque-origin frame refuses
  `sessionStorage` and `document.cookie`, the page gets in-memory stand-ins for its lifetime.
- `html_render_update` publishes a render's next version as its own tool item. Clients join it
  to the render's row with a version switcher. Like upstream's `html_render` and `html_preview`,
  it takes `path` instead of `html` only in full-access threads, because the server reads the
  file for the caller.
- `t3.callTool` runs only the tools in `HTML_RENDER_PAGE_TOOLS`, through the handlers `/mcp`
  registered. Tools without `Tool.Readonly` need the reader's confirmation first, except the
  reading actions of upstream's action tools (`t3_queue` and `t3_pending_request` list and read,
  `t3_thread_configure` without `modelSelection`), listed in `PAGE_READ_CALLS`. The page acts as
  a client caller whose `narrowedTo` (upstream's `T3-Mode-Limit` field) is the thread's runtime
  and interaction mode, so `McpToolAccess` applies the same checks as for an OAuth MCP client. A thread caller would need a live run for
  every write, and pages are used after the agent stops.
- Mobile loads the page in a sandboxed frame behind a relay document, like MCP apps, so the bridge
  and reported heights work there too. Upstream instead loads the page as the WebView's top
  document and injects `HTML_RENDER_NATIVE_OPEN_IMAGE_SCRIPT` for image taps; the fork reads the
  framed bootstrap's open-image message from the relay and opens the viewer only when the relay
  reports the reader active, as for links. The relay never scrolls or zooms, so it pins the viewport
  scale (iOS zooms focused small text and the frame could not pan back) and leaves room for the
  header and keyboard itself. Upstream's Cite button for selected text works through the relay too:
  the frame's URL asks the server for upstream's selection script (`t3-selection`, as on web),
  because `HTML_RENDER_NATIVE_SELECTION_SCRIPT` can't be injected into a framed page. A framed page reports where a focused field sits, so the feed can
  scroll it above the keyboard.

## Implementation

- Server: `apps/server/src/htmlRender/HtmlRenderBridge.ts` (state, ownership, tool calls,
  subscriptions), `HtmlRenderSources.ts` (what each source reads and follows), `HtmlRenderState.ts`,
  migrations 95 and 148, `apps/server/src/calder/Calder.ts`, `apps/server/src/mcp/McpToolDirectory.ts`
  (records what `/mcp` registers), `toolkits/html/`.
- Page side: `bridge.js` and `focus.js` in upstream's `packages/shared/src/htmlRender/`, with their
  method names in its `protocol.ts`. `scripts/generate-html-render.ts` bundles them into
  `assets.generated.ts` (`vp run html-render:generate` after an edit). They are injected at publish,
  so pages published before this patch keep the old bootstrap. The fork drops upstream's
  `nativeOpenImage.js` from that build, since its mobile client frames the page (above).
- Clients: `packages/client-runtime/src/htmlRender/host.ts` and `stateStore.ts`, the
  subscription atom in `state/htmlRender.ts`, web
  `useHtmlRenderHost.ts` and `HtmlRenderFrame.tsx`, mobile
  `HtmlRenderWebView.tsx` (full-screen pages through `features/files/AttachmentDocumentBody.tsx`).

## Removing it

Remove this patch if upstream ships a request/response bridge for html renders with saved state,
versions and access to T3's own tools, or if MCP Apps grow a host-side tool source that html
renders can use without a provider session.

# Visual replies and MCP apps

Agents can render self-contained HTML visuals (charts, diagrams, tables, image collages, mockups) and interactive MCP Apps inline in a thread on web, desktop, and mobile.

## Visual replies (HTML renders)

Ask an agent for a visual (e.g. "show this as a chart" or "make a collage of these screenshots"). The rendered page appears above the agent's reply, adapts to your light/dark theme, and runs sandboxed away from your T3 Code session.

- **Find in thread** searches the text saved when a visual is published. It jumps to the matching visual and outlines it. You cannot search visuals published before this version or on a server without the headless browser.
- **Local images**: Embedded when published so they stay intact even if the original files move or are deleted. Only threads with Full access can reference a local image by path; other threads embed it as a `data:` URI.
- **Preview browser**: Before publishing, agents verify their visual with T3 Code's bundled headless Chromium (~120 MB one-time download, shared with [remote browser tabs](./remote-access.md#browser-host-setup)).
- **Network restrictions**: Previews can load public CDN assets but block private/local-network IPs. If Clash/Mihomo fake-IP DNS causes CDN loads to fail, inline the resource, add the host to `fake-ip-filter`, or switch proxy DNS to `redir-host`.

## Interactive pages

A page can do more than show something. After you click or tap in it, it can send a message to the thread for you, which shows a "From <page>" chip, and it can call T3 Code's own tools for the thread, such as reading threads or queuing work. Tools that change something ask you first and name the page, the tool and what it passes. Each message or tool call needs its own click, so a page cannot act while you are not using it. A page acts within the thread's permission mode.

A page keeps what it saves in its browser storage with the thread, so it reopens as you left it on any device. Guests on a guest link see that saved state but cannot change it, send, or call tools. On web and desktop a page can also download files; on mobile it cannot.

An agent can replace a page it showed. The row shows the newest version; use the arrows in its corner to page back through older ones. While you read an older version, a newer one only marks itself instead of taking over.

## Pages that wait for you

When a page needs your input, such as picking one of several layouts, the agent marks it as waiting for you. The thread then sits under [Needs you](thread-sidebar.md#see-what-needs-you) with the page's question, even while the agent keeps working, and the end of the thread offers **Open** and **Jump to it**. The page stops waiting when you answer through the page itself, when the agent reads your answer in a message you typed, when you choose **No reply needed**, or when the agent takes the question back.

## A thread's front page

Ask an agent to keep a front page, and its thread gets one page that says where things stand: what the agent needs from you, how its pull requests are doing and what it decided on its own. Such a thread has **Page** and **Chat** in its header, or in the row above the message box on iOS and Android. In a side pane it shows only the chat. It opens on the page while that is new to you, and on the chat once you have seen it. A dot on **Page** marks a version you have not seen. A link to a message always opens the chat.

- **Questions** and **Object** only select. Tap again to take a choice back. What you selected appears above the message box, on the page and in the chat, and goes to the agent when you press **Send** there. It stays when the agent publishes a new version in the meantime.
- **You decide** leaves a question to the agent. **Object**, next to a decision, tells the agent that you disagree and asks it to undo the decision if that is safe.
- When the agent has stopped for an approval, a question or a secret, you can answer that on the page too.
- Without a connection, the page says so and shows what it knew last. An answer you send then goes out once T3 Code is connected again.

## Find pages

A thread with pages shows **Pages** and their count in its header, or in the row above the composer on iOS and Android. It lists the pages that wait for you, the ones you have not seen yet, and the rest. Pick one to scroll to it, or to open it full screen when it is further back in the thread.

**Pages** in the sidebar's footer and in the command palette lists the pages of every thread, newest first, and filters for the ones waiting for you or new to you. On iOS and Android, open it from the Follow-ups tab or the command palette. A page counts as seen on all your devices once it was at least half on screen for a moment, or you opened it full screen. A new version makes it new again. A page shown before T3 Code had this list joins it when the agent updates the page.

## MCP apps

MCP servers supporting the [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) standard render interactive UIs directly below their tool calls (supported on Codex and Claude Code 2.1.301+ on up-to-date T3 servers).

- **Safety**: T3 Code asks before an MCP app runs non-read-only server tools, posts messages to the thread, opens links (mobile), or saves files. Navigating away from its own page stops the app.
- **Session requirement**: Apps remain viewable after a turn ends, but interacting with them requires the thread's agent session to be running.
- **Full screen**: Expand an app full screen and press `Esc` (or the corner button) to return to the thread.

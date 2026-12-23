# Provider session requests

Two fork behaviors decide what happens when a provider session asks for something that upstream
answers badly: an MCP sign-in on a thread whose agent went idle, and the asks Claude still forwards
under Full access.

## MCP sign-in after the agent went idle

Signing in to an MCP server from a thread whose agent session had gone idle failed upstream with
"the session stopped", so the user had to send a message first only to sign in. The agent keeps the
sign-in's OAuth state in its own process, so the finish must reach the process that started it.

- `apps/server/src/mcpApps/McpSignIn.ts`: starting a sign-in opens the thread's session again when it
  has none live, with the thread's model selection and runtime policy, resuming its native thread.
  It refuses when the thread has since switched to another provider instance. Finishing never
  reopens: a new session would not hold the started sign-in's state, so it reports that the sign-in
  expired.
- `apps/server/src/orchestration-v2/ProviderSessionManager.ts`: a started sign-in holds its session
  open past the idle timeout for 15 minutes, keyed by thread and server. A newer attempt replaces
  the hold, and a superseded attempt's failure leaves its successor held.
- `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts`: a thread without a live Claude
  process gets one that only serves sign-ins and never takes a prompt. One lock per session
  orders its sign-ins' starts and finishes, and a finish fails as stopped when a turn has replaced the process holding the
  sign-in. A session with a started sign-in is not released on a network change
  (`releaseOnNetworkChange`).
- Tests: `McpSignIn.test.ts`, `ProviderSessionManager.test.ts` and `ClaudeAdapter.test.ts`.

Upstream reopens an idle agent only after T3's MCP gateway (Labs) signed a server in itself. The
agent's own sign-in still needs a live session (`liveQuery` in Claude's adapter), with no idle
hold. Remove this once upstream signs in on an idle session, or routes every MCP sign-in through
its gateway so no agent process holds OAuth state.

## Full access answers what Claude's bypass still forwards

Claude's bypass mode still sends some requests to the permission callback, mostly its dangerous-rm
check (an rm on a path it can't resolve, on the working directory, or in a command it can't parse)
and the user's ask rules. Upstream shows each as an approval under Full access, which users approve
anyway. Claude's own waiver, `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS`, works on macOS
but not on Linux.

- `requiresClaudeApproval` in `ClaudeAdapter.ts` answers a forwarded request itself once the
  CLI's init confirmed `bypassPermissions`. It still asks before init, after the adapter processed
  a fallback from bypass (that ask may come from a policy), and whenever the callback is installed
  for approvals: Supervised, Auto-accept edits, Plan, or a policy downgrade.
- `docs/user/permission-modes.md` says Full access approves what Claude asks in bypass mode.
- Test: "Full access answers the safety checks bypass still forwards" in `ClaudeAdapter.test.ts`.

Remove this once upstream answers bypass-forwarded requests itself, or Claude's waiver works on
Linux and the fork passes it.

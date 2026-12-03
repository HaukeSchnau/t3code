# Usage and limits

Track token usage, cache hit rates, estimated API-equivalent costs, and pooled subscription quotas across all connected environments.

- **Open Usage**: Click **Usage** in the sidebar, press `mod+u` (web/desktop outside terminals), or pick **Usage** on mobile.
- **Quick shortcuts** (web/desktop on Usage): `C` (Cost), `T` (Tokens), `L` (Limits), `mod+Shift+1/2/3/4` (24h / 7d / 30d / 90d), `Esc` (back).

## Understand your usage

Usage aggregates history across Codex, Claude Code, Grok Build, OpenCode, Antigravity, Pi, and Muse Code from your selected environments. Estimates reflect API-equivalent rates (not your subscription bill); **Premium** shows Fast/Ultrafast surcharge, and **Other** shows unsplit provider-reported costs.

- **Usage access** lets T3 Code read local history for the agents you allow. On desktop and web, **Limits** shows available balances even if another agent still needs permission. Open **Cost** or **Tokens** to answer pending requests. You can change your answer in **Settings → Providers → Usage access**. Grok Build, OpenCode Go, and Antigravity limits, Claude reset credits, and matching Claude limits to your account read the agent's sign-in, so they also wait for this permission.
- **Retention**: Servers keep scanned usage history for **92 days** by default (preserving Claude history after Claude's 30-day cleanup). Change `usageHistoryRetentionDays` in `<t3-home>/userdata/settings.json` (e.g. `365` or `"unlimited"`; views show up to 90 days).
- **Legacy Grok Build ACP**: Usage history stays visible for instances previously granted usage access.
- **Custom data directories**: Honors `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`, `OPENCODE_DATA_DIR`, `ANTIGRAVITY_DATA_DIR`, and `XDG_DATA_HOME` (Muse). Use absolute or `~/` paths. Set `T3CODE_HOST_ID` to pin a container's host identity.
- **Exclusions**: Codex and Claude Code 2.0.63+ text-generation runs (titles, commits, PR text, review guides) are not included.

## Custom model prices and filtering

- In **Usage → Cost** or **Tokens**, use the environment and provider filters to choose which history to include. Open the environment menu and select **Model prices** to set prices per million tokens or map a model alias to another model. You can also click **Set price** on an unpriced model.
- **Filter models**: Add `usageModelFilter` to `<t3-home>/userdata/settings.json` (applied before **Map to**):

```json
{
  "usageModelFilter": {
    "include": [{ "provider": "claude", "model": "orbit-1" }, { "model": "orbit-2" }],
    "exclude": [{ "model": "drift-9" }]
  }
}
```

## Subscription limits

On desktop and web, **Usage → Limits** shows all connected environments together. Each account has one row with its balances and reset times. Filters in **Cost** and **Tokens** do not affect this view.

- **Refresh**: While an app is connected, each environment re-reads its hubs and its Codex and Claude logins about every two minutes. On macOS, where Claude keeps its login in the Keychain, Claude's limits update with its regular status check instead. Opening or refreshing Limits checks every provider and hub on the selected environments right away; a check within 30 seconds of the last one reuses that reading. When a provider rate-limits these reads, the account keeps its last reading and Limits says when the next read happens. When a provider rejects a hub account's login, Limits leaves that account out of the bars and asks for a new sign-in on the hub; T3 Code reads the account again once the hub has a new login for it.
- If several machines report the same account, T3 Code shows the latest reading once and names the machine that supplied it. Separate workspaces stay separate, even when they share an email.
- A **locked** balance becomes usable when the other limit clears. Its own refill can happen at a different time. **Last reported** means the reset time has passed. Refresh to get the current balance.
- To see how much quota you have used, turn on **Settings → General → Display → Show usage consumed**.
- Select **Use reset** beside a banked Codex or Claude credit and confirm to spend it. Claude resets are unavailable on macOS Keychain logins.
- **In chat**: Run `/usage-limits` in the composer to view the current model's snapshot without running the agent, or enable **Settings → Appearance → Thread details → Usage limits** (web/desktop). Drag the grip at an item's left edge to move it on the thread details card. When the provider sends requests through a CLIProxyAPI hub, the card's rows show what is left across the hub's accounts for that provider, and hovering shows when the next account hands quota back.
- **Low-limit notice**: On web and desktop, when the selected provider's session has less than 25% left, the composer shows the time until reset and, if your pace so far would exhaust it first, about when it runs out. **Switch to** moves the thread to another ready provider when the thread allows it; dismissing the notice hides it until that window resets.
- **Provider notes**:
  - **OpenCode**: OpenCode 2 servers with usage reporting show Go allowances and Console budgets for the connected workspace. Local servers can also report Go usage from a Go API key (`OPENCODE_API_KEY`).
  - **Z.AI Coding Plan** (as an OpenCode provider): Appears under OpenCode with its five-hour and weekly coding allowances, plus a monthly MCP allowance for Z.AI Web Search, Web Reader, and ZRead calls. T3 Code uses the API key OpenCode already resolved for that provider, and refreshes the numbers whenever it checks OpenCode's status. GLM activity is not included in the historical Usage page.
  - **Grok Build**: Reports monthly Auto + API quotas via `CURSOR_AUTH_TOKEN` or default-endpoint sign-in/`CURSOR_API_KEY`.
  - **Antigravity**: Google sign-ins report 5-hour and weekly limits through `agy usage` (Antigravity 1.5.22 or newer). Gemini has its own limits. Claude and GPT share a separate allowance. T3 Code matches the account across machines when each reports the same email. Without an email, the account can appear more than once.
  - **Muse Code**: Reports session/weekly limits after running in a thread (not persisted across restarts).
  - Pure API-key accounts generally do not report subscription limits.
- **Mobile widget**: Add the **Subscription usage** widget on iOS or Android to monitor Codex and Claude quotas from your home screen.

## Connect a CLIProxyAPI hub

Open **Settings → Providers → Usage providers → Add hub**, choose the environment, and enter the hub URL and management key. Pools Codex, Claude, and Grok accounts under **Usage → Limits** (including Codex **Use reset**). Configure the provider's endpoint to the same URL if you want threads to display that hub's limits.

## Connect an HTTP quota source

Open **Settings → Providers → Usage providers → Add HTTP source** with a GET endpoint (and optional bearer token) returning:

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "primary",
      "label": "My coding plan",
      "providerInstanceId": "work-codex",
      "windows": [
        {
          "id": "monthly",
          "kind": "monthly",
          "label": "Monthly budget",
          "usedPercent": 35,
          "resetsAt": "2026-12-01T00:00:00Z"
        }
      ]
    }
  ]
}
```

`kind` is `session`, `weekly`, `monthly`, or `other`. Setting `providerInstanceId` binds the quota windows to that instance's thread details card.

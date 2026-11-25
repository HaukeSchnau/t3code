# Thread details hub limits

## Why this patch exists

On every host, Claude and Codex send through a CLIProxyAPI hub with the hub's API key. The Claude
CLI then reports no subscription limits, and upstream's **Usage limits** row in the thread details
card reads "Unavailable". Codex is routed by `/etc/codex/config.toml` (`model_provider = "pool"`,
from infra), but a ChatGPT login left in `~/.codex/auth.json` still answers Codex's usage read, so
upstream shows that login's limits instead. Hauke uses that row instead of the fork's old composer
meter, which this patch replaces. Upstream also shows only the selected provider, while Hauke wants
every subscription's room at a glance without opening Usage.

## Requirements

- A selected instance sent through a hub shows the hub's pooled windows. Upstream does this now
  (`resolveThreadDetailsLimits`, pingdotgg/t3code#30778): it matches the instance's `auth.endpoint`
  to the hub's `origin` and pools only the accounts the hub routes the thread's model to.
- Codex whose configured route is not OpenAI reports its limits as `unsupported`, like an API-key
  login, whatever login `auth.json` holds. Upstream does this now (`codexRoutesSpendNativeQuota` in
  `CodexProvider.ts`), so the fork's own `model_provider` check is gone.
- Below the selected provider, the row lists every other driver on the environment that has
  readable limits, from its own login or a hub, pooled like Usage → Limits. Each driver gets one of
  upstream's collapsible provider groups, with readings whose reset has passed left out, as
  upstream does for the selected provider's hub pool.
- Each row projects its window until every account has refilled once, at the pace its hub accounts
  spent over the last window length (a week for a weekly window) once the server has read them for
  most of one. A pool gets no projection before then, and its row says how many days it has
  measured; a lone window uses the pace its fill shows.
  It answers two questions: does the pool run dry before a refill lands, and does an account reset
  with room left? The bar is solid for room the pace uses, dashed for room that resets unused, and
  amber for room it is short, with a notch at what the pace needs. The tooltip says when it runs
  out, what resets unused, and how much faster or slower stays covered. A projection that runs dry
  marks the row ahead (warning tone, rising arrow) in place of upstream's pace guess. Upstream
  splits a weekly pool into one row per account; a projected pool keeps one row for the whole pool
  above them. With "show used" on, the bar keeps upstream's plain fill and only the tooltip
  projects. Claude's model-scoped weeklies, such as Fable's, get no projection; Hauke doesn't plan
  around them.

## Implementation

`otherDriverPools` in `apps/web/src/components/chat/ThreadDetailsUsage.logic.ts` and
`chat/ThreadDetailsHubLimits.tsx` are fork-owned; upstream's `ThreadDetailsUsage.tsx` mounts the
latter. The redesign shows limits as tiles grouped under each provider's name, so
`useOtherDriverLimits` adds the other providers' pools as further groups of upstream's
`LimitTile`. Upstream's pooled row keeps only the pool's sum, so `limitForecast` finds the row's
pool and projects its member windows, and `LimitForecastLines` ends each tile's tooltip with the
forecast and the pool's accounts. The tiles have no bar, so the redesign has no
`ProjectedLimitBar`: a pool that runs dry before a refill marks its tile the way upstream marks a
window that runs out before its reset.

`projectLimitWindows` and `projectionPaces` in `packages/shared/src/usageLimits.ts` are fork-owned.
They spend a pool the way infra's claude-pool priorities route it
(`~/infra/modules/features/claude-pool/priorities.py`): within a day of its weekly reset an account
takes every new session, otherwise the one with the most room per hour does. Change both together.
Codex accounts on the hub keep CLIProxyAPI's round robin, so a Codex pool can waste more than the
projection shows.

The fill alone misjudges a pool: it reads every account as spending in parallel, while the pool
drains one at a time, and an account that just reset hides its last week. So `UsageLimitSources`
records each hub account window's readings (`apps/server/src/usage/usageSpendHistory.ts`, kept in
`usage-spend-history.json` under the state directory so deploys don't lose them) and publishes the
measured `recentSpend` on the window. The projection uses it when every member has it for 90% of
a window. It has to cover a whole window because Hauke's spending follows the week: three days
measured on a Monday were mostly weekend and read 0.22% an hour for a pool that spends 1.6 to 1.9%.

## Removal

Drop the other providers' groups when upstream's row lists every provider, and the projection when
upstream draws one.

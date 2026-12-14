# Hub Account Last Reading

## Requirement

A CLIProxyAPI hub account must not vanish from **Usage → Limits** because one quota read failed.
Anthropic's `/api/oauth/usage` endpoint returns HTTP 429 per account when it is read too often.
Every connected environment reads the same hub, so a pool of several accounts regularly has one
throttled account. Upstream publishes that failed read over the last good one, and the pooled view
drops accounts it cannot draw without a notice.

## Design

- `UsageLimitSources` keeps an account's last good snapshot when its read fails, using
  `resolveUsageLimitsAfterProbe`, the rule native provider probes already follow. Upstream's
  `keepLastGoodReadings` (#38397) lends a refused account its last reading too, but it reads
  throttled accounts again. The fork keeps its own lending, which throttling and rejected logins
  depend on, with upstream's conditions (`lastReadingOf`): the same hub endpoint and the same login
  the hub lists for the auth file, and the model list of the current read. A hub can reuse an auth
  file name for another login, so an account that lists no login, or whose last reading carries an
  Antigravity credential fingerprint instead of a login, is never lent a reading and is read even
  while the last reading is throttled.
- An account the hub has never read successfully adds a notice to the hub's row with a count of
  such accounts. The notice does not name them, because the pooled views never print an email.
  Upstream names each failed hub account in its own notice (`collectLimitNotices` in
  `packages/shared/src/usageLimitsCopy.ts`), with its email when the caller passes
  `revealEmails`; the fork keeps the count, so it ignores `revealEmails` there, and takes
  upstream's rule that an account another report shows as a row needs no notice
  (`unshownFailedHubAccounts`).
  A throttled account is counted in the rate-limit notice instead (see
  [Usage limits refresh](usage-limits-refresh.md)).
- A read the provider answers with HTTP 401 means the hub's login for that account is dead,
  not that the read failed once. The account is published with `signInRequired` and no windows,
  since it has no usable quota, and the notice asks for a new sign-in on the hub. Anthropic
  throttles an account's quota reads for an hour after about ten 401s, so `cliproxyApi.ts` does
  not read the account again until the hub rewrites its auth file (`modtime`), which a token
  refresh or a new login does. This applies to every provider in upstream's `HUB_PROVIDERS`. The hub's own `status` cannot drive this: it reports quota
  cooldowns and dead logins alike as `error`, told apart only by free text.

## Removal

Remove this when upstream keeps the last good reading for hub accounts, reports accounts it
cannot read, and stops reading accounts whose login the provider rejected.

# Runtime performance observability

## Purpose

Separate host storage pressure and slow SQLite work from provider backlog without inspecting the
process or the database by hand. The production host receives these metrics and can alert on them.

## Behavior

- Server metrics always export as OTLP/HTTP protobuf (`application/x-protobuf`), because the
  production vmagent endpoint rejects OTLP/HTTP JSON. Upstream makes the metrics protocol
  configurable. `observability/Observability.ts` pins it with `layerOtlpMetricsSerialization`, and
  traces keep the configured protocol.
- `observability/RuntimeMetrics.ts` samples the SQLite database and WAL file sizes every 30
  seconds (`t3_sqlite_database_size_bytes`, `t3_sqlite_wal_size_bytes`). A missing WAL counts as
  zero, because SQLite removes it normally. A missing or unreadable database increments
  `t3_runtime_metrics_collection_errors_total` instead of publishing a false zero.
- The server's SQLite client times each transaction from taking its connection's lock to commit or
  rollback (`t3_sqlite_transaction_duration`). It also records every statement, on the writer and
  the reader worker, in a bounded histogram with an exact two-second bucket
  (`t3_sql_execute_duration`). SQL text and parameters never become labels.
- Event-loop delay comes from upstream's `EventLoopMonitor`.
- Production sends metrics and traces to the host-local OTLP collector. The collector owns
  buffering and fleet forwarding, so a remote telemetry outage does not become a T3 request-path
  dependency.

## Agent process scopes

Upstream's `AgentScope` (`process/agentScope.ts`) starts agents, terminals and provider runtimes in
`systemd-run --user --scope` units below `app-t3code-agents-<hash>.slice`, a child of
`app-t3code-agents.slice`, whenever `XDG_RUNTIME_DIR` is set. It sets memory limits on the slice,
attributes OOM kills to threads, and stops leftover agents on restart. The fork no longer adds its
own provider scopes. Host cgroup metrics and limits must target
`app.slice/app-t3code.slice/app-t3code-agents.slice` below the service user's manager. Separate
projects run their launcher inside the scope (see
[separate project environments](separate-project-environments.md)).

Upstream also gives the parent `app-t3code.slice` low CPU and IO weights and a task limit; the
fork's caps sit under those.

The fork caps each session's scope (`agentMemoryLimits`). Upstream runs an agent's scope with
`OOMPolicy=continue` too (#62698), but limits only the slice, so on srv-2 one runaway tool exhausted the host before the slice
limit applied, and the global OOM killer took unrelated sessions. With the cap the kernel kills the
largest process inside that session, and the agent sees its tool killed and continues. Upstream's
diagnosis labels a failed turn as an OOM kill only when the agent itself was killed, not for a tool's
earlier kill. The fork caps terminals as well and runs them with `continue`, where upstream uses
`stop`, so a command killed at the cap does not end the user's shell. `T3CODE_AGENT_MEMORY_HIGH`,
`T3CODE_AGENT_MEMORY_MAX` and `T3CODE_AGENT_SESSION_MEMORY_MAX` let a host that runs other work set
its own budget. Fleet sets all three to `infinity` on its Linux hosts since 7 Dec: they admit new
work by free memory and give classes protected floors instead of ceilings, so a session or its tools
get no `MemoryMax` or `MemorySwapMax` there (`sessionCap`, `agentToolScopeScript`) and may swap like
any other process. Drop this once upstream caps sessions.

Each capped scope also gets `MemorySwapMax=0`, so the cap is everything the scope holds. The cap
counts RAM only: on 4 Dec a Claude session's scope on dev-hauke held 7.1 GB under its 8 GiB cap
and 7.7 GB of swap, mostly some 6,400 `bash` processes of 1.5 MB, and the agents' slice ran out of
memory first. When a slice is full, the kernel picks one process by size and score, then kills
that process's whole scope if the scope sets `memory.oom.group` (a tool's `OOMPolicy=kill`). A
heap of small processes never holds the pick; only its scope's own cap catches it, and only when
the scope reaches the cap before the slice runs out. Otherwise the slice's largest process dies
first.

Upstream raises its agents' OOM score to 300, above the user manager's default of 200. Under a user
manager, the fork instead uses the score the manager gives its own units (`DefaultOOMScoreAdjust`),
which fleet hosts set for SSH sessions too. Everything in the agents' slice then has one score, so
size alone decides which process the kernel kills when the slice runs out. On 4 Dec dev-hauke's
agents ran at 300 beside units at 800, and the kernel killed some fifty thread-world helpers, remote
build helpers and browsers of a few MB each while a 6 GB tool at 300 kept growing. Without a
manager, or one too old to report the setting, agents keep 300. Drop this once upstream gives agents
the manager's score.

A cap alone lets a session that keeps growing swap at its ceiling: Claude sessions on srv-2 grew to
8 GiB over hours of back-to-back turns, and their swap slowed the whole host. So when a turn opens
a live session whose scope holds more than half its memory cap or 1.5 GiB, whichever is lower
(`AgentScope.memory`: anonymous memory and swap, page cache left out), `ProviderSessionManager`
releases it first, and the turn resumes the thread
natively in a fresh process. The fixed size exists because half a large cap is never reached: on
2 Dec dev-hauke's 8 GiB cap put half at 4 GiB, and its agents ran out of memory with a dozen
sessions of 1 to 2.4 GB. `T3CODE_AGENT_SESSION_RECYCLE_AT` sets a host's own size, such as `1G`
or `1536M`, or `infinity` for half the cap only. Releasing
under the open lock means no turn holds the old process yet. A process several threads share (Codex)
may be about to serve another thread's turn, so it stays until its idle release. Drop this once
upstream bounds how much a provider process may grow.

Each command a Claude session runs through a shell (Bash, shell-form hooks, stdio MCP servers)
starts in a scope of its own beside the session's, through `CLAUDE_CODE_SHELL_PREFIX` and the
launcher T3 writes to its state directory (`agentToolScopeScript`). Each scope gets the session's
cap, no swap and `OOMPolicy=kill`, so a runaway dev server or typecheck dies alone at its cap instead
of swapping with the session, and the session's memory is the agent's own. The cap is per command:
several commands at once can still fill the agents' slice. The scope is bound to the session's
(`BindsTo=`), so it stops with the session, and is named after it, so a forced kill reaches it. Its
description is constant, since systemd logs it and a command can hold a secret. The launcher runs
the command with Bash or Zsh as Claude Code would and clears its own variables, so an agent the
command starts is not part of this session. Exec-form and PowerShell hooks bypass the prefix and
stay in the session's scope, and so do Codex's commands, which run inside its app-server. Sessions
in a project's environment keep their tools too: `systemd-run` there cannot reach the user manager.
A host that sets its own `CLAUDE_CODE_SHELL_PREFIX` keeps it. Drop this once Claude Code or upstream
caps a command's memory.

A host may run systemd-oomd on user slices (srv-2 did until 4 Dec), which kills a whole scope under
sustained memory pressure, the agent included. The kernel counts nothing in `memory.events`, and
systemd records the unit's `oom-kill` result only once the cgroup empties, which under heavy reclaim
came long after the agent's exit and after T3's own stop had failed the scope with `timeout`. So the
scope reads oomd's `user.oomd_ooms` xattr with `getfattr` (the Nix package puts `attr` on its PATH),
labels the turn as an OOM kill, and leaves the scope for systemd to finish. Without `getfattr`, or
without the xattr, upstream's check applies: it looks for systemd's journal record of the kill for two
seconds, which misses a scope that empties later.

## Upstream touch points

- `apps/server/src/observability/Observability.ts`: the protobuf pin and the `RuntimeMetrics`
  layer.
- `packages/shared/src/nodeSqliteClient.ts`: the optional `timers` config
  (`SqliteClientTimers`). It wraps the writer and reader connections to time statements and
  records how long a transaction held its connection. Without `timers` the client behaves as
  upstream's.
- `apps/server/src/persistence/Sqlite.ts`: `layerFromPath` passes the two metrics from
  `observability/Metrics.ts` as `timers`.

## Removal

Drop the protobuf pin when the collector accepts OTLP/HTTP JSON. Drop the `timers` hook once
upstream's shared client records transaction and statement durations as metrics, or once the
collector derives them from the `sql.execute` spans and their `db.lock_wait_ms` attribute.

## Verification

`Observability.test.ts` covers protobuf metrics. `RuntimeMetrics.test.ts` covers
present files, normal WAL absence, and collection errors. `packages/shared/src/nodeSqliteClient.test.ts`
covers statement timing and committed and rolled-back transaction timing.

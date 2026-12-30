# T3 Code

T3 Code is a minimal GUI for coding agents. A Node WebSocket server connects web, desktop, and mobile clients to provider CLIs and SDKs.

You can think of T3 Code as an open source "bring-your-own-subscription" alternative to apps like Claude Desktop, Codex App, Cursor Glass and Conductor.

## What makes T3 Code special?

We have over 500,000 users who love T3 Code. It's important we maintain the things they love as we continue to iterate on the product. Here's a brief list of the things we can never compromise on.

### 1. Open at the core

T3 Code is truly open. We share our roadmap, we share how we think about things, and of course we share all our code. A large number of our users run forks (our MIT license covers source code only, not T3 Code's trademarks or branding; see [TRADEMARK.md](TRADEMARK.md)). We work in the open, and should strive to stay that way.

### 2. Performance without compromise

Lots of apps have gotten bogged down with bad tech decisions and "slop". We have not, and we're proud of the performance of T3 Code. We regularly audit for performance regressions, often caused by sending too much data over websockets, css animations causing gpu spikes, lists being hard to render, and more. Make sure all changes are considerate of performance impact.

### 3. Remote ready

The architecture of T3 Code's websocket layer (`t3`) enables a lot of awesome remote features. These have become core to the product. Whether users are connecting directly over their local network, using Tailscale, or leaning in fully with T3 Connect (our tunnel solution, also in this repo), we need to make sure new features are properly supported.

### 4. Multi-surface

T3 Code has 3 key app surfaces: **web**, **desktop**, and **mobile**.

**Web** is kind of two surfaces, as we have the public facing "app.t3.codes" as well as locally hosting the web app through the `t3` command. Both need to be supported by all new features where reasonable.

**Desktop** is the main surface most users install first. It's a full Electron app that bundles the server runner as well. The desktop app can also be used as the host server, allowing remote connections from app.t3.codes or the mobile app.

**Mobile** is a React Native app for both iOS and Android, available on the App Store and Google Play. The mobile app allows for connecting to any T3 Code server to control work remotely.

## A note from Theo

I like ambitious ideas, simple systems, and software that feels obvious. Do not preserve complexity just because it already exists. Do not introduce machinery because it looks architecturally impressive. Understand the real constraint, then fight for the smallest model that makes the correct behavior unsurprising.

Channel both "measure twice, cut once" and "yagni". Fight scope creep. Try to honor the dev's intent in both a minimal and realistic fashion.

The rest of this document is meant to help you navigate the codebase and make changes effectively. Think of these instructions less as "hard rules", more as "good defaults". The developer's preferences should be able to override anything here.

Of note: Most T3 Code contributions will come from T3 Code itself, often controlled remotely. This means you should be careful about accessing data, killing dev servers, and other things that may damage the T3 Code instance that the contributor is using.

## Product references

- [Traycer](https://github.com/traycerai/traycer) is a useful reference when designing agent orchestration, shared context, collaboration, remote hosts, and multi-agent workflows. Inspect its current source and documentation for product concepts and interaction ideas when relevant.
- Treat Traycer as research, not architectural authority. Evaluate its ideas against T3 Code's openness, performance, remote-ready, and multi-surface requirements. Prefer the smallest design that fits T3 Code rather than copying Traycer's product model.
- [Orca](https://github.com/stablyai/orca) is a direct product reference for worktree-centric agent workflows, terminal and session lifecycle, remote execution, mobile supervision, integrated review and task flows, and agent-operable UI and CLI features. Inspect its current source and documentation when working in those areas.
- Orca is primarily terminal-first, with structured chat layered over PTYs. Borrow its interaction ideas selectively without pulling T3 Code away from provider-native structured threads, server-owned durable state, performance, or consistent web, desktop, and mobile behavior.

## Protect the running app

Use your judgment on defaults. Get the developer’s approval before overriding an explicit requirement.

- Keep `~/.t3/userdata` read-only. Never serve from it, clean it up or symlink it into dev. Copy settings or secrets only when needed. Linked worktrees seed automatically from small databases.
- For fresh history, stop the target dev server and check disk space first. Migration replaces the destination database with a filtered snapshot of `statev2.sqlite`. In a linked worktree, run `vp run migrate-dev-db`. In a plain clone or main checkout, run `vp run migrate-dev-db --base-dir .t3` then `vp run dev --home-dir .t3` from the repo root.
- Keep servers, Metro and builds attached to your shell unless asked otherwise. Use the harness stop command (`vp` may leave children running). Never kill by name, path or pattern. Only kill a PID captured at launch or, on Linux, the owner of your port from `ss -H -ltnp` after verifying `/proc/<pid>/cwd` is your worktree.
- Bound ad hoc build, bundle and replay loops. On Linux use `systemd-run --user --scope --quiet --collect --slice-inherit -p MemoryMax=4G -p MemorySwapMax=0 -- timeout -k 10 300 <command>`. Where unavailable, cap item count and runtime. After exit 137, shrink the job before retrying.

## Working locally

- Wait while `.t3/setup-running` names a live PID. Never race installs. Check `.t3/setup-failed` for errors. If no `.t3/setup-*` marker exists, run `node scripts/setup-worktree.ts`, which installs with the pinned pnpm. Put extra checkouts next to this one with `jj workspace add`. When done, `jj workspace forget` them and delete the directory.
- [Dev setup, ports and auth](docs/operations/00_development.md). Keep browser dev single-origin for remote users. Leave `VITE_HTTP_URL` and `VITE_WS_URL` unset.
- To share, run `vp run dev --share` and give the user the full `pairingUrl:` unopened. Never consume their link or configure `tailscale serve` manually. Mint a replacement with `node apps/server/src/bin.ts pair`.

## Hit every surface

The most common defect here is fixing only the path you tested.

- Ship user-visible changes together on web, desktop (Electron wraps web), `apps/mobile` and `apps/mobile-nitro`. Follow [client parity](docs/internals/18_client-parity.md). Only platform-specific work or a missing existing feature excuses an omission. Never defer a client on a new feature. Core shortcuts include iPad hardware keyboards on both mobile clients.
- Check chat, Settings, command palette and keybindings. Every way in needs a way out and a way to see it (snooze, find snoozed threads, unsnooze). Check local, remote, relay and tunnel use across devices and environments.
- Decide support for each [provider adapter](docs/internals/03_providers.md). Gate behavior on capabilities and keep accounts separate by provider instance.
- Put non-rendering client logic in `packages/client-runtime` even for one client. Search the runtime and every app for copies and fix them together.
- Add each command field to both the wire schema in `packages/contracts` and the matching MCP input. Expose user commands through a shared service reachable by MCP and scheduled tasks.
- [Translate UI changes](docs/internals/14_i18n.md). Run `vp run i18n:generate` in each affected app (`apps/web`, `apps/desktop`, or `apps/mobile` for both mobile clients). Translate the catalogs and run `vp run i18n:check` at the root. Marketing uses `apps/marketing/src/i18n`.

## Taste

Use the [internal docs index](docs/README.md#internals-in-reading-order) to find constraints relevant to your change. Review enforces the rules. Read only the sections you need before editing. Skip familiar guidance unless the change crosses a trust boundary.

- Complexity belongs at the adapter boundary. Orchestration stays pure, UI stays dumb. Prefer inferred types. Avoid `any`.
- Keep contracts to schemas and small derived helpers. Use `packages/shared` subpath exports for server/client utilities. No barrel exports in `packages/shared`.
- In `apps/server`, keep transport handlers thin. Use [Effect services](docs/internals/02_effect-services.md) with `Effect.fn("Service.operation")`. For Effect API questions see `.repos/effect/LLMS.md`. Never edit or import vendored `.repos/` references. For sparse checkouts use `git show origin/main:.repos/<path>`.
- Client mutations use `createEnvironmentRpcCommand`. Declare protected methods in `CLIENT_GUARDED_RPC_SCOPES`, gate UI with `permissionAtom` and enforce access on the server. Keep raw RPC clients inside `rpc/`.
- Before building or porting UI, read [Building or porting UI](docs/internals/10_web-ui.md#building-or-porting-ui) and open `/design-system` in a dev build. `t3code/no-raw-type-classes`, `t3code/no-styled-raw-controls`, `t3code/no-raw-surface` and `t3code/no-new-ui-variants` fail lint. Their ceilings in `lint-ceilings.json` must equal each file's count: after a fix, merge or cherry-pick, run `vp run lint:ceilings`, which only lowers them. Never raise one or edit the table by hand.
- [Web UI primitives](docs/internals/10_web-ui.md) own their styling. Derive state during render and act in handlers. Reserve effects for external synchronization and explain each with `// oxlint-disable-next-line t3code/no-unreasoned-state-sync -- <why>`. Avoid continuously repainting animations. They peg the GPU on high-refresh displays.
- Read [SECURITY.md](SECURITY.md) before audits or report triage. For auth, MCP, guest links and assets, check the [trust boundaries](docs/internals/04_environment-auth.md).

## Verifying

- Run `vp test run <files>` and `vp run check <paths>`. Omitting paths checks the entire workspace (~12 GB RAM). Plain `vp lint` and `vp check` fail on the `effecttsgo` plugin. Run Effect snippets from the owning package. Before pushing run `vp run check:changed`. Leave repo-wide checks to CI unless asked.
- Prove every fix. Keep tests only for [realistic, consequential regressions](docs/internals/15_testing.md#what-to-test) missed by existing checks. Extend existing coverage at one layer. Avoid standalone test files for single fixes. Cosmetic polish needs captures only. Keep focused coverage for orchestration, persistence, auth, git safety and provider protocols. Drain async work without sleeps or polling. Use [browser tests](docs/internals/15_testing.md#web-browser-tests) only for behavior that needs a browser. For real-app proof see [Scenarios](docs/internals/15_testing.md#scenarios).
- For visible changes the primary agent walks the integrated flow in a real client, inspects layout and interactions, and fixes rough edges. Use `test-t3-app` or `test-t3-mobile`. Subagents never launch dev servers. Run `vp run mobile:install <ios|android> [device-id]` before Metro. It builds only when this machine has no dev client for the checkout's native fingerprint (5-15 min; fork hosts have no credentials for upstream's shared cache). Use free Replay (dev) unless the behavior requires a real provider, then choose its cheapest suitable model.
- Before changing model-facing instructions, MCP descriptions or schemas, or generated titles, read [evals/README.md](evals/README.md) and run the relevant evals. For behavior bugs add a case that fails before the fix and passes afterward.

## Pull requests

- Automatically open or update a pull request for completed work, following the fork maintenance workflow below. One request, one PR unless asked to split. See [contribution policy](CONTRIBUTING.md#one-problem).
- Use a plain conventional title and the [PR template](.github/pull_request_template.md), including **Surfaces**, verification and model/harness credit. Capture before/after images for UI changes and a short video for motion or timing. Publish PR evidence as the fork maintenance section says. Never commit PR-only assets.
- When babysitting, call `watch_pull_request` and end the turn. Never poll. Verify findings against source, fix real ones and explain dismissals. Stay quiet until something changes. Stop when bots are green on the latest commit.

## Fork maintenance

This is Hauke's personal fork, and you work for Hauke. Decisions this file leaves to the maintainers are Hauke's. `origin/main` holds the fork's history and takes upstream syncs; `upstream/main` is the upstream source. Preserve published fork history and integrate upstream through merge commits. Production runs `origin/redesign`: fork `main` plus Maria's upstream redesign stack, rebuilt on every sync and described in `patches/redesign-integration.md` on that bookmark.

Origin is Hauke's Tangled at tangled.schnau.dev, and its pull requests and issues stand in wherever this file says GitHub. Clone and push over `ssh://git@knot.srv1.schnau.dev:2223/schnau.dev/t3code`. Open pull requests with `tangled pr create --base <branch>`, which takes the flags of `gh pr create`, and merge them with `calder merge t3code <number>`: Calder merges once every check is green, with a merge commit. Tangled has no branch protection, so nothing else stops a red merge. `tangled` can't upload files, so publish PR evidence as the `html-communication` skill describes and link it. Pull requests and issues up to #571 are closed entries here that link to the read-only copy at git.schnau.dev; #186, #190 and #191 moved whole.

Do not include an upstream merge in unrelated feature or bug-fix work.

When asked to sync upstream, fetch both remotes, reconcile the local fork with `origin/main`, then merge `upstream/main`. Resolve conflicts according to the fork requirements in `patches/*.md`. If upstream meets a documented requirement, use its implementation and remove the obsolete local code and patch documentation. Ask when a resolution requires dropping or changing a fork requirement.

Resolve each conflict hunk by hunk. Never settle a conflicted file by keeping one side whole (`git checkout --ours`, `jj restore --from`, or copying the fork's version over it). Git has already merged that file's non-conflicting upstream changes, and once the merge is committed git treats their loss as a fork decision and never offers them again. Before committing a sync, compare each conflicted file with the fork parent. If it is identical while upstream changed the file, restore upstream's changes or record the reason in the matching `patches/*.md`.

Do not use `jj-pull` to synchronize this fork if it would rebase published fork history.

Keep changes to upstream-owned code narrow. Document each fork-specific behavior in `patches/*.md`, including why it exists, the requirements upstream does not meet, and what would allow us to remove it. Update the existing document when that behavior changes.

Feature and fix work starts from `redesign@origin`, so you build and test it in the UI production runs. Commit completed work, push a feature bookmark with `jj-push <bookmark>`, and open or update a pull request into `redesign` once relevant checks pass. Merge it with `calder merge t3code <number>`, then bring it to `main` with a second pull request from `backport/<number>`, whose title ends in `(backport #<number>)`. `pnpm fork:backport <commit>` does that for a single commit that landed with `(#<number>)` in its title; a merge commit's changes you squash onto `main@origin` by hand. A commit that only fits the redesigned UI stays on `redesign`; list it under "Redesign-only work" in `patches/redesign-integration.md`. Upstream syncs target `main` (`.agents/skills/upstream-sync`). Both bookmarks change only through pull requests, except the sync's `redesign` refresh. If concurrent work has an uncertain destination, finish the authorized local work and ask before including it in the push.

## Coupling to `schnau/fleet`

T3 Code runs on Hauke's NixOS hosts, which `schnau/fleet` configures, and fork features may depend on them. When a feature needs a host change, such as a service, a secret or an ingress rule, make it in fleet in its own pull request and link the two.

## Documentation

Correct outdated guidance in place. Most changes need no new docs.

- Keep `docs/internals/` for durable decisions, cross-component constraints and traps the code can't explain. Link to source. Skip field lists, control flow, file catalogs and PR summaries. Comment only on a constraint the code cannot show (1–4 lines).
- `docs/user/` helps users accomplish tasks. Maintainer runbooks belong in `docs/operations/`. Track work in issues or project items. Keep plans, research and scratch files outside the worktree.

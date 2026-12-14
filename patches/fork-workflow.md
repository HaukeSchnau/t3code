# Fork workflow

## Goal

Keep this personal fork easy to sync with upstream while preserving local patches and making future
merge conflicts easier to reason about.

## Source context

- Session archive thread `019e9227-87a9-71d1-a3ac-116f9b9bc6bc` recorded the fork strategy
  discussion. It chose merge-based syncing from upstream over rebasing the fork-only patch stack.
- `AGENTS.md` records the operational rules for syncing, publishing, and patch documentation.

## Requirements

- Treat `origin/main` as the personal fork branch.
- Keep `upstream/main` as the source of upstream changes.
- Before starting work, fetch both remotes sequentially:
  - `jj git fetch --remote origin`
  - `jj git fetch --remote upstream`
- Inspect `jj status` after fetching.
- When upstream has advanced, create a dedicated merge sync change from fork `main` and
  `main@upstream`.
- Do not mix feature work into upstream sync merges.
- Resolve `package.json` manifests and `pnpm-workspace.yaml` before resolving the canonical
  lockfile. `pnpm-lock.yaml` is derived output: regenerate it with `pnpm run fork:lockfile` instead of
  hand-merging it. The command enforces the exact pnpm version pinned by the root `packageManager`,
  runs without lifecycle scripts, and accepts the result only after frozen-lockfile validation. It
  then regenerates the deploy lock, refreshes all three Nix dependency hashes concurrently, and
  verifies the Nix release contract.
- Use `pnpm run fork:lockfile:check` for a non-mutating lockfile check. It restores the original
  lockfile on success, staleness, and command failure.
- For large upstream merge conflicts, delegate investigation/resolution to a subagent and then
  review the result before committing.
- Run required checks before committing sync merges.
- Preserve the fork's applied migration ids and names. The registry in
  `apps/server/src/persistence/Migrations.ts` is authoritative. Append each new upstream migration at
  the next free fork id instead of adopting upstream's numbering. Every upstream migration from 033
  onward therefore runs under a different id (upstream 054, 055 and 056 run as 77, 78 and 79;
  upstream 057 to 066 run as 82 to 91, 067 to 069 as 92 to 94, 070 to 072 as 96 to 98, 073 to
  081 as 100 to 108, 082 to 111 as 117 to 146, after fork 115 and 116, 112 to 125 as 149 to
  162, after fork 147 and 148, 126 as 164, after fork 163, 127 to 133 as 167 to 173, after
  fork 165 and 166, and 134 to 144 as 176 to 186, after fork 174 and 175; fork-only migrations
  such as 95, 99, 109 to 116, 147, 148, 163, 165, 166, 174 and 175 take the ids around them).
  Upstream's `LONG_MIGRATION_IDS` lists upstream ids too; map each by name, and some source filenames share a numeric prefix with a fork migration. Keep upstream's filenames and point the fork's registry
  ids at them, so a sync never sees a rename as a delete. Upstream migration tests and
  `apps/server/scripts/migrate-dev-db.test.ts` hardcode upstream ids; rewrite them to the fork
  ids. `migrate-dev-db.ts` itself reads the registry, so its slot collision check uses fork ids.
- 164 was `redesign`'s alone until the 9 Dec sync, while `main` builds ran 165 and 166. Such a
  ledger has no 164, which the migrator would skip, so `reconcileScheduledTaskPendingOutcomeId`
  runs 164 and records it. Old `redesign` builds also recorded `CapsuleMoves` at 149, which
  `reconcileCapsuleMovesId` drops. Upstream's `checkMigrationHistory` only reads the ledger and
  runs before either repair, so it checks the history with both repairs applied in memory
  (`withScheduledTaskPendingOutcome`, `withoutRedesignCapsuleMoves`).
- `ORCHESTRATION_V2_MIGRATION_ID` in `Migrations.ts` holds the fork id of upstream's
  `OrchestrationV2` migration (78). `runMigrations` uses it where upstream uses
  `FIRST_V2_MIGRATION_ID` (55): `checkMigrationHistory` fails startup when the migrator would skip
  a V2 migration, that is, when an id from 78 up to the highest recorded one carries another name,
  or when the ledger records a V2-range id this build doesn't know. `reconcileV2PreviewMigration`
  only rewrites ledgers that recorded `OrchestrationV2` at 53 or 54, which upstream preview builds
  did, so it does nothing on fork databases. Its upstream tests seed such preview ledgers, so the
  fork replaces them with one test that proves the reconcile is a no-op on a fork ledger. Move the
  constant with the migration if its id changes.
- The migrator compares ids only, so a fork migration at an id upstream later assigns masks
  upstream's migration forever: the ledger already records that id, and upstream's never runs.
  The fork's mapping avoids that by owning the whole id sequence. Fork databases only run fork
  builds, and each upstream migration takes the next free fork id, so the fork never reassigns an
  id to a different migration. The divergence warning in `runMigrations` compares the ledger with
  the running build's manifest, so it stays silent on a fork database unless an upstream build has
  touched it.
- Vitest config lives in `vitest.config.ts` files, separate from the production `vite.config.ts`
  files that Nix packaging builds with (see [Nix flake packaging](nix-flake-packaging.md)). The
  root `vitest.config.ts` serves packages without their own, and their test scripts run
  `vp test run --config ../../vitest.config.ts --dir .`. Upstream's scripts point at
  `../../vite.config.ts`, so rewrite each new or changed upstream test script to the fork's form.
  When upstream gives a package test config in its `vite.config.ts`, move it to that package's
  `vitest.config.ts`. That includes the root `vite.config.ts` `test` block and its repo-root project
  routing, which `vp test run <file>` from the root relies on; the root `vite.config.ts` keeps only
  upstream's `run`, lint and fmt settings. `apps/desktop` and `packages/client-runtime` keep
  upstream's `test` blocks, since neither config merges the root one. Tests import from `vite-plus/test`. The fork has no direct `vitest`
  dependency or catalog entry.
- Package `typecheck` scripts stay upstream's `effect-tsgo tsrs --noEmit`, or upstream's
  `run.tasks.typecheck` in an app's `vite.config.ts`. A limit only Calder needs, such as
  the server's checker count, goes in `.calder/ci.ts` (see [Fast project QA](fast-project-qa.md)).
- Push completed fork work to a feature bookmark with `jj-push <bookmark>` and open a pull request
  into `redesign`, then backport it into `main` (AGENTS.md "Fork maintenance"). Upstream sync
  merges target `main`. Do not push directly to `main`.
- Use Jujutsu for VCS operations unless explicitly instructed otherwise.
- Keep new fork patches minimally invasive:
  - prefer extension points and small adapters
  - avoid broad upstream rewrites
  - avoid formatting churn in upstream-owned files
  - isolate custom logic when upstream-owned code must be touched
- Document every fork-specific feature or custom patch in `patches/*.md`.

## Upstream touch points

- `AGENTS.md`
- `Justfile`
- `pnpm-workspace.yaml`
- `pnpm-lock.yaml`
- `apps/server/src/persistence/Migrations.ts`
- package `test` scripts

## Non-goals

- Do not use routine upstream rebases that rewrite the fork patch stack.
- Do not bypass the pull request workflow for personal-fork publishing.
- Do not silently carry undocumented fork patches.

## Verification

- `jj log -r 'main@upstream..main' --no-graph` to inspect fork-only commits.
- `jj diff --from main@upstream --to main --summary` to inspect fork delta.
- `pnpm run fork:reconciliation-report -- --from main@upstream --to main` produces a deterministic,
  read-only report of historical upstream-sync reconciliation paths, repeated hotspots, the current
  fork delta, manifest/lockfile touchpoints, and generated-file warnings. The script only invokes
  `jj log` and `jj diff`; it never mutates Jujutsu state.
- `pnpm run fork:lockfile:check` verifies that the canonical lockfile can be reproduced and passes a
  frozen validation.
- `pnpm run fork:lockfile` keeps the canonical lockfile, deploy lock, and fixed-output Nix hashes in
  one workflow. `just qa-nix-deps` provides the fast, non-mutating dependency-store check used
  near the start of CI.
- Run focused tests and `effect-tsgo vp check` (lint and type errors) for the paths reconciled by the sync. CI owns the
  repository-wide suite unless a maintainer explicitly requests it.

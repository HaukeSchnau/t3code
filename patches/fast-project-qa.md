# Fast project QA

## Fork requirement

Changes pushed to the fork must reach the release gate within a few minutes on Calder, the fleet's
self-hosted CI. CI must still run every check upstream's GitHub CI (`.github/workflows/ci.yml`) runs,
plus the fork lockfile checks.

## Implementation

- Calder runs `.calder/ci.ts` on pull requests and on pushes to the branch its `defaultBranch`
  names, now `redesign` (`redesign-integration.md` on that bookmark). Each step reports a
  `calder/<step>` commit status, and branch protection on `main` requires them. The three
  fixed-output pnpm store builds (`deps-web`, `deps-server`, `deps-runtime`) are checks of their
  own, so a stale hash fails before the release gate. On that branch, the release deploys to the
  fleet once every check passed, and then the desktop and mobile steps ship the apps from the Apple
  builder (`desktop-distribution.md`, `mobile-distribution.md`). Inspect runs at
  https://calder.schnau.dev and preview the pipeline with `calder plan --event push:redesign` or
  `calder plan --event pr:1`.
- After a push, `just ci-watch <revision>` fetches `origin/main`, checks that each new head
  descends from the revision, and follows the head's `calder` commit status. When a later push
  cancels the run, it moves on to the descendant head instead of reporting the cancelled ancestor.
  It follows `main`, which no longer deploys, and a refresh rewrites `redesign` rather than
  extending it, so follow a `redesign` push in `calder runs` by its commit.
- `.#ci` contains only the tools needed to prepare and verify a checkout.
- Calder (`.calder/ci.ts`) runs each QA task in a persistent workspace slot. The `install` setup
  installs dependencies once per lockfile state and keeps `node_modules`, with Vite+'s task cache
  and Vitest's module cache, between tasks; each task starts from a copy of the prepared workspace.
  Build output doesn't carry over, since a task would read what another revision built.
- CI installs the committed lockfile with `--frozen-lockfile --trust-lockfile`, matching Nix release
  builds. Dependency changes retain normal pnpm policy checks when resolving the lockfile; CI does
  not recheck every locked version against live registry metadata. That pnpm 11.10 verification
  exhausted the 15-minute setup budget in run 387 before any QA command ran. The install and
  `apple-install` inputs include `.pnpmfile.cjs`: pnpm 12 rejects a frozen install whose pnpmfile no
  longer matches the checksum in the lockfile.
- `scripts/ci-pnpm-install.ts` runs that install. pnpm (seen on 11.10) installs a package that just gained a
  patch without applying it when the slot's kept node_modules already holds the unpatched copy, so
  the script deletes the node_modules folders whenever the lockfile's `patchedDependencies` differ
  from the set recorded in `node_modules/.t3-patch-set`; the kept store makes the reinstall
  quick. `--force` also repairs the patch but installs every platform's optional packages, whose
  missing notices then fail the mobile license manifest. Drop the script once pnpm applies patches
  on incremental installs.
- Server-test temporary files live below T3 Code's persistent CI cache. The worker's private `/tmp`
  is intentionally small and cannot hold concurrent copies of realistic workspaces.
- `.calder/ci.ts` runs the QA tools directly, one step each: formatting and the type-aware lint,
  split in two (next bullet), `knip:check`, the generated GraphQL drift checks (`graphql`), `cargo fmt --check` and `cargo test` of the three Rust crates upstream
  checks (`rust`), `lint:mobile`, the `.github/scripts` tests, upstream's PR-asset rejection, the
  marketing site's `astro check`, a test step for each package with a sizeable suite, one for the small packages,
  one for the repository scripts, the release smoke, and the fork and deploy lockfile checks.
- Lint is type-aware and reports type errors (`lint.options.typeCheck`), which is how upstream
  checks types since it removed the packages' `typecheck` scripts. Only the Effect build of Oxlint
  reads the config, so both lint steps run `effect-tsgo vp lint`; stock `vp check` and `vp lint` fail
  on its `effecttsgo` plugin. `vp check --no-lint` still type-checks, so `static` checks formatting
  with `vp fmt --check` and types once, in the lint.
- `static` lints every file but `apps/web/src/components/ChatView.tsx`, with two lint threads, and
  `lint-chat-view` lints that file alone with the same config. oxlint's React Compiler rules need
  about 6.1 GiB for ChatView's single 4,250-line component, because the compiler's async-callable
  inference keeps a state per basic block. Measured on dev-hauke on 14 Dec with `GOMEMLIMIT` as
  Calder sets it for a 4.5 GiB worker, `static` held 8.8 GiB (8.2 in one process) and took 80 s, and
  `lint-chat-view` 6.1 GiB and 67 s; the server's program alone takes 4.7 GiB. Neither fits the
  tower's 4.5 GiB jobs, so Calder runs both where their measured peak fits, on dev-hauke. Together
  they would hold about 15 GiB in one job. `lint-chat-view` runs only when ChatView, what it imports
  (types included) or the lint config changed. Upstream runs the whole `vp check` on 8-vCPU runners
  with room for it. Splitting the component in the fork would conflict with nearly every sync:
  upstream changed ChatView in 106 commits in the 30 days to 5 Dec. Turning the compiler rules off
  for ChatView, as #354 and #358 did, dropped their coverage of the most-edited component, and Hauke
  chose to keep it. Remove the split once oxlint lints ChatView in under about 3 GiB.
- `desktop-launch` runs upstream's desktop launch check (`scripts/smoke-desktop-app.ts`) on m1,
  because npm's Electron doesn't run on NixOS. It packages an unsigned macOS app (`--target dir`)
  and launches it in m1's GUI session, where the Calder agent runs, against
  `scripts/fixtures/desktop-launch/statev2.sqlite`. The step fails when the app can't migrate that
  database or doesn't show its seeded thread. It reads the web, server and desktop packages, what they
  depend on, the packaging and check scripts and the fixture. It is a check, so a change to the server, web or
  desktop app waits for m1 before it deploys. On m1 the package took under a minute and the launch
  seven seconds.
- `desktop-launch-linux` runs the same check on Linux in Calder's sandboxed pull-request units, so
  a pull request proves the launch before it merges. It packages `--target dir` and launches the
  app under Xvfb inside an FHS environment (`devShells.ci-desktop`). The packaging runs `build:desktop`, so
  the step also runs the preload verifier and upstream's built web client boot check on those bundles. It covers the migration and the
  shared app, not macOS-only breakage, which stays with `desktop-launch`.
- Pull requests into `main` skip `desktop-launch` and every Nix build (`forRelease` in
  `.calder/ci.ts`), since nothing deploys `main`. A release or macOS launch that breaks only there
  shows at the next refresh of `redesign`, whose pushes run everything.
- Pull requests into `redesign` skip only `release-aarch64-darwin`, m1's release. It took the one Apple
  builder 8 minutes per run and failed in none of 124 runs in the two weeks to 26 Dec. The push to `redesign`
  builds it before the promotion, so a break there stops that release and never reaches a host.
- The fork replaces upstream's fixture with its own. Upstream's records upstream migration ids:
  a fork build skips the fork migrations at those ids and re-runs upstream's under their fork ids,
  and fails at `73_ProjectionThreadTitleState`. `apps/server/scripts/desktop-launch-fixture.ts`
  writes the fixture with the running build's migrations and V1 thread importer, as upstream's
  holds a V1 import. The committed one comes from fork `main` at `9e72ff9b3c`, at fork migration
  99, so every newer build migrates it forward through 100 and up, including upstream's renumbered
  073 to 081. To refresh it, run the script in a `jj workspace add` of an older fork revision
  (`node apps/server/scripts/desktop-launch-fixture.ts --output <path>` from that workspace, after
  copying the script in), and keep it well behind `main`. When an upstream sync changes the
  fixture, keep the fork's.
- On m1, pull requests' steps run as a sandboxed user without a login keychain or LaunchServices
  (infra's `calder-sandbox`). The smoke run passes `--use-mock-keychain` on macOS. `iconutil` looks
  up the iconset's type through LaunchServices, so with `T3CODE_DESKTOP_ICNS_WITHOUT_ICONUTIL`, which
  only `desktop-launch` sets, `build-desktop-artifact.ts` writes the `.icns` itself. Releases keep
  `iconutil`. Keep both when upstream changes either file; they could go if pull requests' steps
  ran in a macOS VM with their own session.
- Upstream's `changes` job skips jobs a change cannot affect; Calder reuses a step whose inputs are
  unchanged instead. Knip reads the whole repository and runs on every change. The desktop launch
  checks count the committed SPDX license templates in `third-party-licenses/` too. `graphql`, `rust`, `lint-mobile` and
  `github-scripts` read only their generator inputs, crates, native sources and workflow scripts.
- `rust` and `lint-mobile` run in `.#ci-native`, which adds Rust, SwiftLint, ktlint and detekt to `.#ci`,
  so the other steps' workers don't fetch Rust and a JDK. Upstream lints the native sources on macOS;
  Calder lints them on Linux, where nixpkgs' SwiftLint has no SourceKit and skips the rules that need
  it (`statement_position` in the current config). Release
  packaging and signing stay with `desktop-package` on the Apple builder.
- The server, web, mobile, desktop, client-runtime and shared suites run file by file (Calder's `each`
  over `Files.imports`). A test file runs again only when it, something it imports or its package's
  other files changed, and Calder splits the files that run across jobs by their recorded durations.
  `Vitest.files` from `@calder-ci/std` runs Vitest in the package on the given files, with the flags of
  the package's test script, and writes the JSON report that tells Calder what passed. It bypasses
  `vp run --cache`, so a report never holds replayed results. A nightly run repeats every check
  without reuse.
- The package and scripts suites run whole through `vp run` without `--cache`, as upstream's CI does.
  Upstream's task-cache tests start their own `vp run`, which exits with an error under a caching
  one: the outer run's file spy reaches the nested process.
- The server unit suite runs as two Vitest projects (`shared` and `isolated`), the web unit suite as
  three (`unit`, `unit-vm` and `unit-isolated`), beside upstream's web `browser` and `renders`
  projects. Most files share one module graph per worker (`isolate: false`) and keep transformed
  modules in `node_modules/.vitest-cache` (`fsModuleCache`), which Calder keeps between runs. Files
  that call `vi.mock`, `vi.doMock`, `vi.stubGlobal` or `vi.stubEnv` run isolated, since a mock or
  stub only reaches modules evaluated after it; `packages/shared/src/testing/isolatedTestFiles.ts`
  finds them, plus a listed few that fail for other reasons. On the web, isolated files get a VM
  context each in `vmForks` workers capped at 512 MB (`unit-vm`); the few that fail in a VM context
  or leak worker state are listed in `apps/web/vitest.config.ts` and run in a process each
  (`unit-isolated`). On srv-2 the whole web suite went from 1167 to 551 CPU seconds with a warm
  cache, and a 40-file sample of small server files from 102 to 15. Upstream isolates every file;
  when an upstream test fails only in a shared project, or leaves state that fails files after it
  there, add it to the config's list. The server's `shared` project has its own
  `sequence.groupOrder`: Vitest rejects a repo-root run (as in `check:changed`) whose projects share
  a group but not a worker count, and `fileParallelism: false` gives it one worker.
  `apps/server/vitest.config.ts` takes the shared config's `include` out and gives each project its own:
  Vitest appends a project's `include` to an inherited one, so when the 15 Dec sync set one in the
  shared config, `isolated` ran the whole server suite a second time.
- A test that reads repository files its imports don't show names them through `new URL(…, import.meta.url)`,
  which Calder follows, a directory with everything in it: the triage prompt test names the triage playbook,
  `apps/mobile/src/dependency-graph.test.ts` the mobile source tree, and the web and mobile
  `reactCompilerCoverage.test.ts` the source trees they compile. Upstream reads these by plain paths, so
  keep the URLs when it changes those files, and do the same in a test that starts reading files by path.
  Where no URL can name them, a `// calder: always` comment line makes the test run every time.
- `test-mobile` names `apps/mobile/vitest.config.ts` as a file instead of following its imports. The
  config holds `new URL("./src", import.meta.url)`, which Calder counts as the whole folder, so every
  mobile change ran all 296 test files.
- Tests that open a workflow database on disk use `SqlitePersistence.layerWithoutMigrations`, which has
  the server's connection settings (WAL, `synchronous = NORMAL`). SQLite's defaults sync the disk several
  times per commit: one workflow test spent 47 of its 63 seconds in 5,000 syncs, and timed out
  whenever a host's disk was busy.
- The web `browser` project runs `*.browser.test.{ts,tsx}` in headless Chromium. Playwright's own
  download does not run on NixOS, so `.#ci` points it at a Nix build of Playwright's headless shell through
  `T3CODE_BROWSER_TEST_CHROMIUM` (see [NixOS CI portability](nixos-ci-portability.md)). It runs as
  its own step, `test-web-browser`: beside the unit projects, one job outgrew a Calder worker's
  4.5 GB.
- The small packages' suites (evals, contracts, effect-acp, effect-codex-app-server, ssh, tailscale,
  relay, task-cache and the oxlint plugin) run together when their directories or anything their tests import
  changed. The provider and source-control packages run the same way in `test-integrations`, a
  step of their own because together they ran past 20 minutes. Upstream adds a package per
  provider, per secret provider and per source-control host; add new ones to `integrationPackages`
  in `.calder/ci.ts`.
  The repository scripts' tests read manifests, lockfiles and configs all over the repository, so
  they run on every change. The release smoke and the lockfile checks depend only on what the
  install reads (manifests, lockfiles, workspace file and patches) and the scripts and configs
  they run.
- `typecheck-marketing` runs `astro check`, which the lint doesn't cover for `.astro` files. It
  reads the whole site, since Calder doesn't follow an `.astro` file's imports.
- `apps/server/src/testUtils/gitConfig.setup.ts` appends its git settings once per process instead
  of once per test file, so server tests can later share a worker without growing every git
  child's environment.
- Cancelling a run kills each task's process group 10 seconds after TERM.

import { type Calder, Files, Flake, Nix, Secret, Setup, Step, Task, cmd } from "@calder-ci/core";
import { Pnpm, Project, Vitest } from "@calder-ci/std";
import { flake } from "./flake.ts";

const shell = flake.devShells.ci;

/**
 * The committed lockfile as is, like the Nix release build; rechecking every locked version against
 * the registry stalled cold installs. `scripts/ci-pnpm-install.ts` forces the install when the patch
 * set changed, since pnpm can leave a newly patched package unpatched in a kept node_modules.
 */
const installOptions = {
  shell,
  inputs: Files.union(
    // pnpm 12 rejects a frozen install when the pnpmfile no longer matches the lockfile's checksum.
    Files.glob("**/package.json", "pnpm-lock.yaml", ".pnpmfile.cjs"),
    Files.optional(Files.glob("pnpm-workspace.yaml", ".npmrc", "patches/**/*.patch")),
    Files.of("scripts/ci-pnpm-install.ts"),
  ),
  run: cmd`node scripts/ci-pnpm-install.ts`,
  keep: ["node_modules", ".pnpm-store"],
  path: ["node_modules/.bin"],
};
const install = Setup.make("install", installOptions);

/** The filtered pnpm stores the release builds from; a stale hash fails here first. */
const deps = ["web", "server", "runtime"].map((part) =>
  Nix.build(Flake.select(flake.packages.t3code, `pnpmDeps.${part}`), { name: `deps-${part}` }),
);

/** The bundles every system's release shares, built once on x86_64-linux (flake.nix). */
const bundles = ["web", "server"].map((part) =>
  Nix.build(Flake.select(flake.packages.t3code, part), { name: `bundle-${part}` }),
);

/** A command line of several steps. */
const sh = (script: string, ...args: ReadonlyArray<string>) => cmd`bash -c ${script} sh ${args}`;

/** The import aliases of the root Vitest config and the web app's tsconfig. */
const aliases = {
  "~": "apps/web/src",
  "expo-crypto": "apps/mobile/src/test-support/expo-crypto.ts",
};

/**
 * oxlint's React Compiler rules need 6.1 GiB for ChatView's 4,250-line component, so ChatView lints in
 * a step of its own and `static` holds about 8.8 GiB, not 15 (patches/fast-project-qa.md). Lint is
 * type-aware and reports type errors, and only the Effect build of Oxlint (`effect-tsgo`) reads the
 * config. `vp check --no-lint` would type-check everything a second time, so formatting runs alone.
 */
const chatView = "apps/web/src/components/ChatView.tsx";

const check = Task.make("static", {
  shell,
  setup: install,
  run: sh('vp fmt --check && effect-tsgo vp lint --threads=2 --ignore-pattern="$1"', chatView),
}).pipe(Step.timeout("30 minutes"));

const lintChatView = Task.make("lint-chat-view", {
  shell,
  setup: install,
  inputs: Files.union(
    Files.of(
      chatView,
      "oxlint-plugin-t3code",
      "tsconfig.base.json",
      "tsconfig.effect.json",
      "apps/web/tsconfig.json",
      // @shadcn/lint reads these: the stylesheet for known classes, the primitives for no-restyle.
      "apps/web/components.json",
      "apps/web/src/index.css",
    ),
    Files.glob("apps/web/src/components/ui/**"),
    Files.imports("vite.config.ts"),
    Files.imports([chatView], { aliases, types: true }),
  ),
  run: cmd`effect-tsgo vp lint ${chatView}`,
}).pipe(Step.timeout("15 minutes"));

/** Unused files, dependencies and exports. */
const knip = Task.make("knip", {
  shell,
  setup: install,
  run: cmd`vp run knip:check`,
}).pipe(Step.timeout("15 minutes"));

/** The generated GraphQL operations match their documents and schemas. */
const graphql = Task.make("graphql", {
  shell,
  setup: install,
  inputs: Files.union(
    Files.of(
      "packages/source-control-github/graphql.config.ts",
      "packages/source-control-github/schema",
      "apps/server/graphql.config.ts",
      "apps/server/schema",
    ),
    Files.glob(
      "packages/source-control-github/src/**/*.graphql",
      "packages/source-control-github/src/**/*.graphql.ts",
      "apps/server/src/device/**/*.graphql",
      "apps/server/src/device/**/*.graphql.ts",
    ),
  ),
  run: cmd`vp run --filter @t3tools/source-control-github --filter t3 generate --check`,
}).pipe(Step.timeout("10 minutes"));

/** The committed HTML preview scripts match their sources. */
const htmlRenderAssets = Task.make("html-render-assets", {
  shell,
  setup: install,
  inputs: Files.union(
    Files.of("packages/shared/src/htmlRender"),
    Files.imports("scripts/generate-html-render.ts"),
  ),
  run: cmd`vp run html-render:generate --check`,
}).pipe(Step.timeout("5 minutes"));

const nativeShell = flake.devShells["ci-native"];

const rustCrates = ["native/resource-monitor", "native/kde-snap-shot", "native/hyprland-snap-shot"];

/** Formatting and tests of the Rust helpers. Build output doesn't carry over, so a run compiles cold. */
const rust = Task.make("rust", {
  shell: nativeShell,
  inputs: Files.of(...rustCrates),
  run: sh(
    'set -e; for crate; do cargo fmt --manifest-path "$crate/Cargo.toml" -- --check; done; ' +
      'for crate; do cargo test --locked --manifest-path "$crate/Cargo.toml"; done',
    ...rustCrates,
  ),
}).pipe(Step.timeout("30 minutes"));

/**
 * SwiftLint, ktlint and detekt over the mobile app's native sources. Linux SwiftLint has no
 * SourceKit, so it skips the rules that need it.
 */
const lintMobile = Task.make("lint-mobile", {
  shell: nativeShell,
  setup: install,
  inputs: Files.union(
    Files.of("apps/mobile/.editorconfig", "apps/mobile/.swiftlint.yml", "apps/mobile/detekt.yml"),
    Files.glob("apps/mobile/**/*.swift", "apps/mobile/**/*.kt"),
    Files.optional(Files.glob("apps/mobile/**/*.kts")),
    Files.imports("scripts/mobile-native-static-check.ts"),
  ),
  run: cmd`vp run lint:mobile`,
}).pipe(Step.timeout("15 minutes"));

/** PR evidence belongs on the pull request, not in the repository. */
const prAssets = Task.make("pr-assets", {
  inputs: Files.optional(Files.of(".github/pr-assets")),
  run: sh(
    'if [ -e .github/pr-assets ]; then echo "PR evidence must be uploaded, not committed:" >&2; find .github/pr-assets -type f >&2; exit 1; fi',
  ),
}).pipe(Step.timeout("5 minutes"));

/** The workflow scripts' own tests. `relay-state-output.test.cjs` runs in `release-smoke`. */
const githubScripts = Task.make("github-scripts", {
  shell,
  inputs: Files.of(
    ".github/scripts",
    ".github/workflows/release.yml",
    ".github/workflows/web-preview.yml",
  ),
  run: sh(
    "python3 -B .github/scripts/stage-preview-bundle.test.py && node --test " +
      ".github/scripts/check-nightly-release.test.cjs " +
      ".github/scripts/vercel-deployment-output.test.cjs " +
      ".github/scripts/thread-transfer-report.test.cjs " +
      ".github/scripts/publish-release.test.cjs " +
      ".github/scripts/release-version.test.cjs",
  ),
}).pipe(Step.timeout("10 minutes"));

/** The setup files in vite.package.config.ts, which most packages' suites run with. */
const setupFiles = [
  "packages/shared/src/testing/longTempDir.ts",
  "packages/shared/src/testing/providerEnv.ts",
  "packages/shared/src/testing/gitEnv.ts",
];

/** Suites besides the server's leave room for the tasks running beside them. */
const workers = ["--maxWorkers", "3"];

/**
 * A package's Vitest suite runs file by file: a test file runs again only when it, what it imports
 * or the suite's `inputs` changed. `inputs` are Vitest configs and setup files. The shared configs are
 * listed as files, since following their imports would pull in all of apps/web/src through the `~`
 * alias. `args` repeat the flags of the package's test script.
 */
const suite = { shell, setup: install, vitest: ["vp", "test"], aliases };

const testServer = Vitest.files({
  ...suite,
  name: "test-server",
  dir: "apps/server",
  tests: ["**/*.test.ts", "**/*.story.ts"],
  inputs: Files.union(
    Files.of("vite.package.config.ts", "apps/server/vitest.config.ts"),
    Files.imports([
      ...setupFiles,
      "packages/shared/src/testing/isolatedTestFiles.ts",
      "apps/server/src/testUtils/gitConfig.setup.ts",
      "apps/server/src/testUtils/managedServiceEnv.setup.ts",
      "apps/server/src/testUtils/weightedShardSequencer.ts",
    ]),
  ),
  shards: 6,
}).pipe(Step.timeout("45 minutes"));

/**
 * The web suite's unit and browser projects run as separate steps. Together, three unit workers and
 * three Chromium sessions peaked at 4.8 GB on srv-2, over a Calder worker's 4.5 GB, and in run 281
 * a shard thrashed against that limit until it timed out. Run apart on one shard's files, they
 * peaked at 3.6 and 2.9 GB.
 */
const web = {
  ...suite,
  dir: "apps/web",
  inputs: Files.imports([
    "apps/web/vitest.config.ts",
    ...setupFiles,
    "apps/web/test/browserSetup.ts",
    "apps/web/test/browserWaitFor.ts",
  ]),
};

// `tests` can't leave out the browser files, so this step gets them too and runs none of their
// tests.
const testWeb = Vitest.files({
  ...web,
  name: "test-web",
  // Browser files belong to test-web-browser; naming only those leaves the config no unit project.
  tests: [
    "src/**/*.test.ts",
    "src/**/*.test.tsx",
    "!src/**/*.browser.test.ts",
    "!src/**/*.browser.test.tsx",
  ],
  shards: 2,
  args: ["--passWithNoTests", "--project", "unit*", ...workers],
}).pipe(Step.timeout("20 minutes"));

/**
 * The CI shell points the config at nixpkgs' headless Chromium. Most of a file's time goes to
 * setting up its browser session: a shard of 73 files took 20 minutes in run 281.
 */
const testWebBrowser = Vitest.files({
  ...web,
  name: "test-web-browser",
  tests: ["src/**/*.browser.test.ts", "src/**/*.browser.test.tsx"],
  shards: 3,
  args: ["--passWithNoTests", "--project", "browser", ...workers],
}).pipe(Step.timeout("30 minutes"));

const testMobile = Vitest.files({
  ...suite,
  name: "test-mobile",
  dir: "apps/mobile",
  tests: ["**/*.test.ts", "**/*.test.tsx"],
  // The Vitest config is listed as a file: following it would count all of apps/mobile/src, which it
  // names in a URL. It loads babel.config.js through `require`, which `Files.imports` doesn't follow.
  inputs: Files.union(
    Files.of("apps/mobile/babel.config.js", "apps/mobile/vitest.config.ts"),
    Files.imports([...setupFiles, "apps/mobile/src/i18n/testing.ts", aliases["expo-crypto"]]),
  ),
  // Calder splits by duration, so reactCompilerCoverage.test.ts, which takes minutes, gets a job of its
  // own. In one job with the rest it ran into the time limit on a busy host.
  shards: 3,
  args: ["--config", "vitest.config.ts", "--project", "unit", "--project", "react", ...workers],
}).pipe(Step.timeout("20 minutes"));

const testDesktop = Vitest.files({
  ...suite,
  name: "test-desktop",
  dir: "apps/desktop",
  tests: ["**/*.test.ts", "**/*.test.js", "**/*.test.mjs"],
  inputs: Files.imports(["apps/desktop/vite.config.ts", ...setupFiles]),
  args: ["--passWithNoTests", ...workers],
  before: ["node", "scripts/ensure-electron-runtime.mjs"],
}).pipe(Step.timeout("20 minutes"));

const testClientRuntime = Vitest.files({
  ...suite,
  name: "test-client-runtime",
  dir: "packages/client-runtime",
  tests: ["src/**/*.test.ts"],
  inputs: Files.imports(["packages/client-runtime/vite.config.ts", ...setupFiles]),
  // Upstream's own config keeps Vitest's 5 s default; the root config gives loaded workers 60 s.
  args: [...workers, "--testTimeout", "60000"],
}).pipe(Step.timeout("20 minutes"));

const testShared = Vitest.files({
  ...suite,
  name: "test-shared",
  dir: "packages/shared",
  tests: ["src/**/*.test.ts"],
  inputs: Files.union(
    Files.of("vite.package.config.ts", "packages/shared/vite.config.ts"),
    Files.imports(setupFiles),
  ),
  args: workers,
}).pipe(Step.timeout("20 minutes"));

/** Vite+ `--filter` arguments that select the packages in `dirs`. */
const filters = (dirs: ReadonlyArray<string>) => dirs.flatMap((dir) => ["--filter", `./${dir}`]);

/** One package per provider, per secret provider, per source-control host and per issue tracker. */
const integrationPackages = [
  "packages/issue-tracker-jira",
  "packages/issue-tracker-linear",
  "packages/provider-acp",
  "packages/provider-acp-registry",
  "packages/provider-copilot",
  "packages/provider-core",
  "packages/provider-cursor",
  "packages/provider-fx",
  "packages/provider-kiro",
  "packages/provider-muse",
  "packages/provider-opencode",
  "packages/provider-pi",
  "packages/provider-testing",
  "packages/secret-provider-core",
  "packages/secret-provider-definitions",
  "packages/secret-provider-onepassword",
  "packages/source-control-azure-devops",
  "packages/source-control-bitbucket",
  "packages/source-control-bitbucket-data-center",
  "packages/source-control-core",
  "packages/source-control-cursor-origin",
  "packages/source-control-definitions",
  "packages/source-control-forgejo",
  "packages/source-control-gitcafe",
  "packages/source-control-github",
  "packages/source-control-gitlab",
  "packages/source-control-tangled",
  "packages/source-control-tanstack-source",
  "packages/source-control-testing",
];

/** Packages with small suites run whole when they or anything their tests import changed. */
const packageSuites = (name: string, dirs: ReadonlyArray<string>) =>
  Task.make(name, {
    shell,
    setup: install,
    inputs: Files.union(
      Files.of("vite.package.config.ts", ...dirs),
      Files.imports([...dirs.map((dir) => `${dir}/**/*.test.ts`), ...setupFiles], { aliases }),
    ),
    // No `--cache`: the task-cache tests start their own `vp run`, which fails under a caching one.
    run: cmd`vp run --parallel --concurrency-limit 1 ${filters(dirs)} test ${workers}`,
  }).pipe(Step.timeout("20 minutes"));

const testPackages = packageSuites("test-packages", [
  "evals",
  "packages/contracts",
  "packages/effect-acp",
  "packages/effect-codex-app-server",
  "packages/ssh",
  "packages/tailscale",
  "infra/relay",
  "infra/status",
  "infra/task-cache",
  "oxlint-plugin-t3code",
]);

// The provider and source-control packages took the package step past 20 minutes on their own.
const testIntegrations = packageSuites(
  "test-integrations",
  // These packages have no tests of their own.
  integrationPackages.filter(
    (dir) =>
      ![
        "packages/provider-testing",
        "packages/secret-provider-definitions",
        "packages/source-control-definitions",
        "packages/source-control-testing",
      ].includes(dir),
  ),
);

/** The repository scripts' tests read manifests, lockfiles and configs all over the repository. */
const testScripts = Task.make("test-scripts", {
  shell,
  setup: install,
  // No `--cache`, as in `packageSuites`.
  run: cmd`vp run --filter ./scripts test ${workers}`,
}).pipe(Step.timeout("30 minutes"));

/** `astro check` of the marketing site, whose .astro files the lint pass doesn't type-check. */
const typecheckMarketing = Task.make("typecheck-marketing", {
  shell,
  setup: install,
  // Astro checks .astro files, whose imports aren't followed, so marketing counts as a whole.
  inputs: Files.imports(["apps/marketing/**/*"], { aliases, types: true }),
  run: cmd`vp run --filter ./apps/marketing typecheck`,
}).pipe(Step.timeout("15 minutes"));

/** Runs the release workflows' scripts against copies of the manifests, lockfile and patches. */
const releaseSmoke = Task.make("release-smoke", {
  shell,
  setup: install,
  inputs: Files.union(
    Files.of(".github/scripts"),
    Files.imports([
      "scripts/release-smoke.ts",
      "scripts/update-release-package-versions.ts",
      "scripts/merge-update-manifests.ts",
    ]),
  ),
  run: cmd`node scripts/release-smoke.ts`,
}).pipe(Step.timeout("10 minutes"));

/** pnpm resolves the manifests to exactly the committed lockfile. */
const forkLockfile = Task.make("fork-lockfile", {
  shell,
  setup: install,
  inputs: Files.of("scripts/fork-lockfile.ts"),
  run: cmd`node scripts/fork-lockfile.ts --check`,
}).pipe(Step.timeout("10 minutes"));

/** The production deploy lock matches the lockfile, formatted by Vite+. */
const deployLock = Task.make("deploy-lock", {
  shell,
  setup: install,
  inputs: Files.union(
    Files.of("pnpm-deploy-lock.yaml", "scripts/sync-pnpm-deploy-lock.mjs"),
    Files.imports("vite.config.ts"),
  ),
  run: cmd`node scripts/sync-pnpm-deploy-lock.mjs --check`,
}).pipe(Step.timeout("10 minutes"));

/** The update feed's manifest, which the OTA update and the TestFlight build agree on. */
const updatesUrl = "https://t3code-updates.schnau.dev/manifest";

/**
 * Dependencies on the Apple builder, from its own Node through corepack: this flake's pinned Node
 * and CocoaPods misbehave on macOS 27. The builder sits behind a slow home uplink, where pnpm's 60 s
 * default aborts large tarballs when many download at once.
 */
const appleInstall = Setup.make("apple-install", {
  platform: "aarch64-darwin",
  inputs: Files.glob(
    "**/package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ".pnpmfile.cjs",
    "patches/**/*.patch",
  ),
  run: cmd`corepack pnpm install --frozen-lockfile --trust-lockfile --network-concurrency 4`,
  env: { COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", pnpm_config_fetch_timeout: "600000" },
  keep: ["node_modules"],
  path: ["node_modules/.bin"],
});

/**
 * Development clients for the deployed revision's native fingerprint, built into m1's own client
 * cache so `vp run mobile:install` there installs in seconds. Fork hosts can't write upstream's
 * shared cache.
 */
const nativeClients = Task.make("native-clients", {
  platform: "aarch64-darwin",
  setup: appleInstall,
  inputs: Files.union(
    Files.glob("apps/mobile/**", "!apps/mobile/src/**"),
    Files.imports(["scripts/mobile-native-client.ts", "apps/mobile/app.config.ts"]),
  ),
  run: sh(
    "node scripts/mobile-native-client.ts ensure ios --prepare && node scripts/mobile-native-client.ts ensure android --prepare --abi arm64-v8a",
  ),
  // CocoaPods fails on non-UTF-8 locales, which launchd-started runners default to.
  env: { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" },
}).pipe(Step.timeout("60 minutes"));

const desktopLaunchInputs = Files.union(
  Files.workspace("apps/desktop", "apps/server", "apps/web"),
  // electron-builder loads the afterPack hooks by path, so the import walk starts at them too.
  Files.imports([
    "scripts/build-desktop-artifact.ts",
    "scripts/smoke-desktop-app.ts",
    "scripts/linux-after-pack.ts",
  ]),
  Files.of(
    "assets",
    "native",
    "scripts/fixtures/desktop-launch",
    // The web Vite config imports scripts/lib, which Files.workspace doesn't follow.
    "scripts/lib",
    // linux-after-pack.ts loads it through createRequire, which Files.imports doesn't follow.
    "scripts/prepare-server-compile-cache.cjs",
    "third-party-licenses",
    "third-party-licenses.config.json",
  ),
);

/**
 * Upstream's desktop launch check, on the packaged app: an unsigned macOS build opens a database an
 * older fork build wrote (`apps/server/scripts/desktop-launch-fixture.ts`), migrates it and shows
 * the seeded thread. The Calder agent runs in m1's GUI session, which Electron needs.
 */
const desktopLaunch = Task.make("desktop-launch", {
  platform: "aarch64-darwin",
  setup: appleInstall,
  inputs: desktopLaunchInputs,
  // Rust comes from the builder's own pinned nixpkgs registry entry.
  run: cmd`nix shell nixpkgs#cargo nixpkgs#rustc --command bash -c ${
    "set -euo pipefail; " +
    "node scripts/build-desktop-artifact.ts --platform mac --target dir --arch arm64 --output-dir desktop-launch-app; " +
    'app=$(echo "$PWD"/desktop-launch-app/mac-arm64/*.app); ' +
    'exe=$(/usr/libexec/PlistBuddy -c "Print :CFBundleExecutable" "$app/Contents/Info.plist"); ' +
    'node scripts/smoke-desktop-app.ts --executable "$app/Contents/MacOS/$exe"'
  }`,
  // iconutil needs LaunchServices, which m1's pull-request sandbox denies.
  env: { T3CODE_DESKTOP_ICNS_WITHOUT_ICONUTIL: "1" },
}).pipe(Step.timeout("30 minutes"));

/**
 * The same check on Linux, unpacked (`--target dir`) and under Xvfb. The packaging builds the web, server
 * and desktop bundles, so two checks of those run here too: the preload bundle exposes the desktop bridge
 * under Electron's sandbox, and the built web client boots in Chromium.
 * On Xvfb's default 640x480 screen the app collapses its sidebar and the check can't find the thread.
 */
const desktopLaunchLinux = Task.make("desktop-launch-linux", {
  shell: flake.devShells["ci-desktop"],
  setup: install,
  inputs: desktopLaunchInputs,
  run: sh(
    "set -euo pipefail; " +
      "desktop-fhs node scripts/build-desktop-artifact.ts --platform linux --target dir --output-dir desktop-launch-app; " +
      "node apps/desktop/scripts/verify-preload-bundle.mjs; " +
      "node apps/web/scripts/verify-built-boot.ts; " +
      'desktop-fhs xvfb-run -a -s "-screen 0 1280x1024x24" node scripts/smoke-desktop-app.ts ' +
      '--executable "$(echo "$PWD"/desktop-launch-app/linux*-unpacked/t3code)"',
  ),
  // node-pty compiles against the FHS environment's glibc, newer than upstream's Ubuntu ceiling.
  env: { T3CODE_DESKTOP_GLIBC_WITHOUT_CEILING: "1" },
}).pipe(Step.timeout("30 minutes"));

/**
 * The desktop and iOS apps ship from every deployed commit. Packaging, signing and TestFlight run on
 * the Apple builder (m1) in Hauke's GUI session, where Xcode and the signing keychain work; the
 * update feed lives on srv-2. A desktop or mobile failure never holds up the deploy.
 */
const apps = (promote: Step.Any) => {
  const release = "desktop-release";
  const desktopPackage = Task.make("desktop-package", {
    platform: "aarch64-darwin",
    setup: appleInstall,
    after: [promote],
    // Rust comes from the builder's own pinned nixpkgs registry entry.
    run: cmd`nix shell nixpkgs#cargo nixpkgs#rustc --command node scripts/desktop-package.ts --output-dir ${release}`,
    outputs: { release },
  }).pipe(Step.timeout("60 minutes"));
  // The update feed's directories exist on srv-2 only, so these two never move to an agent.
  const desktopPublish = Task.make("desktop-publish", {
    shell,
    setup: install,
    run: cmd`node scripts/desktop-publish.ts --artifacts-dir ${desktopPackage.outputs.release}`,
    offload: false,
  }).pipe(Step.timeout("15 minutes"));
  // hermes-compiler has no linux-arm64 hermesc, so an x86-64 agent builds the update, beside the checks.
  const update = "mobile-update";
  const mobileBuild = Task.make("mobile-build", {
    platform: "x86_64-linux",
    shell,
    setup: Setup.make("install-x86", { ...installOptions, platform: "x86_64-linux" }),
    run: cmd`node scripts/mobile-update.ts build --updates-url ${updatesUrl} --output-dir ${update}`,
    // TestFlight's Mac takes the runtime version alone, not the whole update.
    outputs: { update, runtime: `${update}/runtime-version` },
  }).pipe(Step.timeout("30 minutes"));
  const mobileUpdate = Task.make("mobile-update", {
    shell,
    setup: install,
    after: [promote],
    run: cmd`node scripts/mobile-update.ts publish --updates-url ${updatesUrl} --build-dir ${mobileBuild.outputs.update}`,
    offload: false,
  }).pipe(Step.timeout("15 minutes"));
  const testflight = Task.make("testflight", {
    platform: "aarch64-darwin",
    setup: appleInstall,
    after: [mobileUpdate],
    env: {
      APP_STORE_CONNECT_API_KEY_ID: "85N8Y9CZC4",
      APP_STORE_CONNECT_API_ISSUER_ID: "e4b59e5f-0f40-4b1b-996e-b7a01664676a",
    },
    secrets: { APP_STORE_CONNECT_API_KEY_PATH: Secret.file("app-store-connect") },
    run: cmd`node scripts/mobile-testflight.ts --updates-url ${updatesUrl} --runtime-version-file ${mobileBuild.outputs.runtime}`,
  }).pipe(Step.timeout("120 minutes"));
  return [desktopPublish, testflight, nativeClients];
};

const pipeline = Project.standard({
  flake,
  // Production runs the redesign bookmark: main plus Maria's redesign stack, refreshed by the weekly
  // upstream sync (.agents/skills/upstream-sync). Pull requests to main keep the checks no release
  // needs (`forRelease`); a push to main runs nothing. Back to main, here and in fleet's
  // legacy/hosts/srv-2/calder.nix, once upstream lands the redesign.
  defaultBranch: "redesign",
  // Every fleet host gets the Release built for its system: dev-hauke and the tower, and m1. `release`
  // is srv-1's and srv-2's, the controller's system.
  releaseSystems: ["x86_64-linux", "aarch64-darwin"],
  checks: [
    ...deps,
    ...bundles,
    check,
    lintChatView,
    knip,
    graphql,
    htmlRenderAssets,
    desktopLaunch,
    desktopLaunchLinux,
    rust,
    lintMobile,
    githubScripts,
    prAssets,
    typecheckMarketing,
    testServer,
    testWeb,
    testWebBrowser,
    testMobile,
    testDesktop,
    testClientRuntime,
    testShared,
    testPackages,
    testIntegrations,
    testScripts,
    releaseSmoke,
    forkLockfile,
    deployLock,
  ],
  placement: {
    shell,
    setup: Pnpm.install({ shell, dir: "deploy", name: "deploy-install" }),
    dir: "deploy",
    env: "cloudflare",
    secrets: { FLEET_TOKEN_FILE: "placement-token" },
  },
  afterDeploy: apps,
  // Runs every check from scratch, which also shows whether a test file's key misses something it reads.
  nightly: "0 3 * * *",
});

/**
 * What only a release needs: every Nix build, and the packaged app's launch on m1, whose Linux twin
 * stays. Nothing deploys main, so pull requests into it skip these. Fleet requires on main what this
 * pipeline runs for them (its stacks/gitea.ts).
 */
const forRelease = (step: Step.Any) => step.kind === "build" || step === desktopLaunch;

/**
 * m1's release. Every project shares the one Apple builder, and the push builds this release before
 * anything deploys, so pull requests leave it out.
 */
const isAppleRelease = (step: Step.Any) => step.name === "release-aarch64-darwin";

export default {
  ...pipeline,
  rules: pipeline.rules.flatMap((rule) =>
    rule.trigger._tag === "PullRequest"
      ? [
          {
            ...rule,
            trigger: { ...rule.trigger, notInto: "main" },
            targets: rule.targets.filter((step) => !isAppleRelease(step)),
          },
          { ...rule, targets: rule.targets.filter((step) => !forRelease(step)) },
        ]
      : [rule],
  ),
} satisfies Calder.Project;

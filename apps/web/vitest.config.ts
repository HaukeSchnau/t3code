import * as Hash from "effect/Hash";
import type { Plugin } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";
import {
  defineConfig,
  defineProject,
  mergeConfig,
  type TestProjectInlineConfiguration,
} from "vite-plus/test/config";
import "vite-plus/test/config";

import {
  isolatedTestFiles,
  vmIncompatibleTestFiles,
} from "../../packages/shared/src/testing/isolatedTestFiles.ts";
import { cliTestFiles } from "../../scripts/lib/cli-test-files.ts";
import viteConfig from "./vite.config";
import { testWorkerLimit } from "../../packages/shared/src/testing/workerLimit.ts";

const include = ["src/**/*.test.{ts,tsx}"];
// Anything that renders React or touches the DOM runs in headless Chromium instead.
const browserInclude = ["src/**/*.browser.test.{ts,tsx}"];
const isolated = isolatedTestFiles(import.meta.dirname, include, [
  // Leaves a Shiki shared highlighter alive, so later files in the worker can't get Highlights.
  "src/components/pullRequest/guide/GuideExcerpt.logic.test.ts",
]).filter((file) => !file.includes(".browser.test."));
const vmIncompatible = vmIncompatibleTestFiles(isolated, [
  // Expects the error Node's URL throws to be this context's TypeError.
  "src/environments/primary/bootstrap.test.ts",
  // Replaces URL.createObjectURL, which belongs to the worker process, and never restores it.
  "src/components/settings/AcpRegistryIcon.test.ts",
]);

// The web runtime suite exercises auth bootstrap, saved environments,
// and websocket subscription lifecycles. Under the full monorepo test
// run, those async tests can exceed Vitest's default 5s budget.
const timeouts = { hookTimeout: 15_000, testTimeout: 15_000 };
const unitResolve = { alias: [{ find: /^gt-react$/, replacement: "gt-react/testing" }] };
const unitSetupFiles = [
  "./test/i18n.ts",
  "../../packages/shared/src/testing/longTempDir.ts",
  "../../packages/shared/src/testing/providerEnv.ts",
  "../../packages/shared/src/testing/gitEnv.ts",
];
// Heavy diff and pull request views used a whole 15 s budget waiting on clicks on loaded Calder
// workers, and Playwright's click waits share that budget.
const browserTimeouts = { hookTimeout: 30_000, testTimeout: 30_000 };

// Starting the browser project costs several seconds; skip whichever project
// a run of named test files does not need.
const namedTestFiles = await cliTestFiles();
const namesBrowserTest = namedTestFiles?.some((file) => /\.browser\.test\.tsx?$/.test(file));
const namesUnitTest = namedTestFiles?.some((file) => !/\.browser\.test\.tsx?$/.test(file));

// Vitest's fixed browser API port (63315) collides when two checkouts run browser tests at once.
// Hash the checkout path like scripts/dev-runner.ts does, into 20000-23999. Stay below ephemeral
// ranges: Windows reserves Hyper-V/WSL blocks there and EACCES is not skipped.
const browserTestApiPort = 20_000 + ((Hash.string(import.meta.dirname) >>> 0) % 4_000);
// Playwright's downloaded browsers do not run on NixOS, so CI and NixOS hosts point this at a Nix
// build of Playwright's headless shell (flake.nix). Unset, Playwright launches its own build.
const chromiumExecutablePath = process.env.T3CODE_BROWSER_TEST_CHROMIUM?.trim() || undefined;
// Hosts resolve generic families differently (srv-2 has DejaVu, tower a CJK monospace with
// half-width Latin), so layout tests pass or fail by host. CI pins upstream CI's fonts (flake.nix).
const chromiumFontconfig = process.env.T3CODE_BROWSER_TEST_FONTCONFIG?.trim() || undefined;

// Requests under this path never answer, so a test can hold a download open without CDP Fetch
// interception (Fetch.enable can reply before the test frame's requests pass through it).
function pendingResponsePlugin(): Plugin {
  return {
    name: "t3code:test-pending-response",
    configureServer(server) {
      server.middlewares.use("/__test-pending/", () => {});
    },
  };
}

const browserTestProject = {
  extends: true,
  plugins: [pendingResponsePlugin()],
  // Pre-bundle lazy browser and worker dependencies to avoid mid-run reloads.
  optimizeDeps: {
    include: [
      "vite-plus/test/browser",
      "@base-ui/react/autocomplete",
      "@base-ui/react/number-field",
      "@effect/vitest",
      "@pierre/diffs/ssr",
      "@pierre/diffs/worker",
      "@pierre/trees/react",
      "effect",
      "effect/testing",
      "saxes",
      "@noble/ciphers/aes.js",
      "@noble/hashes/hmac.js",
      "@noble/hashes/legacy.js",
      "@noble/hashes/pbkdf2.js",
      "@noble/hashes/sha2.js",
      "@noble/hashes/utils.js",
      "@betteroffice/docx/editor",
      "@betteroffice/docx/layout",
      "@betteroffice/docx/layout/render",
      "@betteroffice/docx/yrs",
      "@betteroffice/fonts",
      "@betteroffice/pptx",
      "@betteroffice/xlsx",
      "@betteroffice/xlsx/headless",
      "fast-xml-parser",
      "parse5",
      "entities",
      "dompurify",
      "jsonc-parser",
      "jszip",
      "jszip/dist/jszip.min.js",
      "pdfjs-dist",
      "sql.js",
      "tiff",
    ],
  },
  test: {
    ...testWorkerLimit(),
    name: "browser",
    include: browserInclude,
    ...browserTimeouts,
    setupFiles: ["./test/browserSetup.ts", "./test/browserWaitFor.ts"],
    api: { port: browserTestApiPort, strictPort: false },
    browser: {
      enabled: true,
      headless: true,
      provider: playwright({
        launchOptions: {
          ...(chromiumExecutablePath === undefined
            ? {}
            : { executablePath: chromiumExecutablePath }),
          ...(chromiumFontconfig === undefined
            ? {}
            : { env: { ...process.env, FONTCONFIG_FILE: chromiumFontconfig } }),
        },
        // The headless shell follows the host's locale; tests expect English number formats.
        ...(chromiumExecutablePath === undefined ? {} : { contextOptions: { locale: "en-US" } }),
      }),
      instances: [{ browser: "chromium" }],
      screenshotFailures: false,
      // Sessions connect once dependency optimization finishes, which took over a minute
      // with several sessions on a loaded CI host; Vitest's default allows one.
      connectTimeout: 300_000,
      commands: {
        // Playwright's mouse outlives each test, so whatever mounts under its last
        // position starts hovered. test/browserSetup.ts parks it off the page before each test.
        resetPointer: async ({ page }) => {
          await page.mouse.move(-1, -1);
        },
        // A press held across a render: userEvent only offers whole clicks.
        pointerDown: async ({ page }) => {
          await page.mouse.down();
        },
        pointerUp: async ({ page }) => {
          await page.mouse.up();
        },
      },
    },
  },
} satisfies TestProjectInlineConfiguration;

const unitTestProjects = [
  // Most files share one module graph per worker: a fresh one per file took more CPU than
  // their tests.
  {
    extends: true,
    resolve: unitResolve,
    test: {
      name: "unit",
      include,
      exclude: [...isolated, ...browserInclude],
      isolate: false,
      setupFiles: unitSetupFiles,
      ...timeouts,
    },
  } satisfies TestProjectInlineConfiguration,
  // Files that mock or stub get a VM context each, in workers that run many files. A process
  // per file cost most of the suite's CPU.
  {
    extends: true,
    resolve: unitResolve,
    test: {
      name: "unit-vm",
      include: isolated,
      exclude: vmIncompatible,
      pool: "vmForks",
      setupFiles: unitSetupFiles,
      ...timeouts,
    },
  } satisfies TestProjectInlineConfiguration,
  {
    extends: true,
    resolve: unitResolve,
    test: {
      name: "unit-isolated",
      include: vmIncompatible,
      setupFiles: unitSetupFiles,
      ...timeouts,
    },
  } satisfies TestProjectInlineConfiguration,
];

export default defineConfig(async (configEnv) => {
  const resolvedViteConfig =
    typeof viteConfig === "function" ? await viteConfig(configEnv) : await viteConfig;

  return mergeConfig(resolvedViteConfig, {
    test: {
      // Transformed modules persist in node_modules/.vitest-cache between runs.
      fsModuleCache: true,
      // A VM worker's heap grows with every file. At the default limit three workers grew to 3.5 GB,
      // close to a Calder worker's 4.5 GB MemoryHigh. Replacing them at 512 MB cost no CPU.
      vmMemoryLimit: "512MB",
      projects: [
        ...(namesUnitTest === false ? [] : unitTestProjects),
        ...(namesBrowserTest === false ? [] : [defineProject(browserTestProject)]),
      ],
    },
  });
});

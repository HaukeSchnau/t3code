import * as NodeURL from "node:url";
import { defineConfig } from "vite-plus/test/config";
import "vite-plus/test/config";
import { cachedTestInclude } from "./scripts/lib/cached-tests.ts";
import { cliTestFiles } from "./scripts/lib/cli-test-files.ts";
import { testWorkerLimit } from "./packages/shared/src/testing/workerLimit.ts";

const TEST_EXCLUDE = [
  "**/.repos/**",
  "**/.t3/**",
  "**/node_modules/**",
  "**/dist/**",
  "**/dist-electron/**",
  "**/.{idea,git,cache,output,temp}/**",
];

// Directories whose tests belong to a package's own test config. desktop also
// owns the kde-snap-shot tests through its `include`.
const TEST_CONFIG_PACKAGES = [
  "apps/desktop",
  "apps/mobile",
  "apps/mobile-nitro",
  "apps/server",
  "apps/web",
  "packages/client-runtime",
];

// `vp test run <file>` from the repo root hands each file to its package's
// config. Packages that borrow this config (`--config ../../vitest.config.ts`) run
// from their own directory, as CI does, so they keep one plain project.
const isRepoRootTestRun = process.cwd() === import.meta.dirname;

// Setting up every package's project costs 5-20 s; a run that names test files
// only needs the projects that own them.
const ownedTestProjects = await (async () => {
  const files = isRepoRootTestRun ? await cliTestFiles() : undefined;
  if (!files) return undefined;
  const owner = (file: string) => {
    if (file.startsWith("native/kde-snap-shot/")) return "apps/desktop";
    return TEST_CONFIG_PACKAGES.find((dir) => file.startsWith(`${dir}/`)) ?? "root";
  };
  return new Set(files.map(owner));
})();
const includesTestProject = (project: string) => ownedTestProjects?.has(project) ?? true;
const cachedInclude = await cachedTestInclude();

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^expo-crypto$/,
        replacement: NodeURL.fileURLToPath(
          new URL("./apps/mobile/src/test-support/expo-crypto.ts", import.meta.url),
        ),
      },
      {
        find: "~",
        replacement: NodeURL.fileURLToPath(new URL("./apps/web/src", import.meta.url)),
      },
    ],
  },
  test: {
    ...testWorkerLimit(),
    environment: "node",
    // Fixture subprocesses must not inherit the outer task runner's cache policy.
    env: { VP_REMOTE_CACHE: "off", VP_REMOTE_CACHE_URL: "", T3_CACHED_TEST_INCLUDE: "" },
    include: cachedInclude ?? ["**/*.{test,spec,story}.?(c|m)[jt]s?(x)"],
    exclude: TEST_EXCLUDE,
    hookTimeout: 60_000,
    testTimeout: 60_000,
    allowOnly: !process.env.CI,
    // Flaky tests are fixed, not retried.
    retry: 0,
    fakeTimers: {
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "setImmediate",
        "clearImmediate",
        "Date",
        "performance",
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "requestIdleCallback",
        "cancelIdleCallback",
      ],
    },
    setupFiles: [
      NodeURL.fileURLToPath(
        new URL("./packages/shared/src/testing/longTempDir.ts", import.meta.url),
      ),
      NodeURL.fileURLToPath(
        new URL("./packages/shared/src/testing/providerEnv.ts", import.meta.url),
      ),
      NodeURL.fileURLToPath(new URL("./packages/shared/src/testing/gitEnv.ts", import.meta.url)),
      NodeURL.fileURLToPath(new URL("./packages/shared/src/testing/i18n.ts", import.meta.url)),
    ],
    ...(isRepoRootTestRun
      ? {
          projects: [
            ...TEST_CONFIG_PACKAGES.filter(includesTestProject),
            ...(includesTestProject("root")
              ? [
                  {
                    extends: true,
                    test: {
                      name: "root",
                      exclude: [
                        ...TEST_EXCLUDE,
                        ...TEST_CONFIG_PACKAGES.map((dir) => `${dir}/**`),
                        "native/kde-snap-shot/**",
                      ],
                    },
                  },
                ]
              : []),
          ],
        }
      : {}),
  },
});

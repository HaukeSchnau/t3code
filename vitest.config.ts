import "vite-plus/test/config";
import { defineConfig } from "vite-plus/test/config";
import { cliTestFiles } from "./scripts/lib/cli-test-files.ts";
import packageConfig from "./vite.package.config.ts";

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
// config. Other directories that load this config, such as apps/server, keep one
// plain project.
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

export default defineConfig({
  resolve: packageConfig.resolve!,
  test: {
    ...packageConfig.test,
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
                        ...packageConfig.test!.exclude!,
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

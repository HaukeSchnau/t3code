import { defineConfig, mergeConfig } from "vite-plus/test/config";
import "vite-plus/test/config";

import baseConfig from "../../vitest.config.ts";
import { isolatedTestFiles } from "../../packages/shared/src/testing/isolatedTestFiles.ts";
import { WeightedShardSequencer } from "./src/testUtils/weightedShardSequencer.ts";

// The root config's `projects` route repo-root runs to package configs,
// including this one. Inheriting them would make this config a container.
// Vitest appends a project's `include` to an inherited one, so with the root's in place `isolated`
// ran every file a second time.
const { projects: _rootTestProjects, include = [], ...baseTestConfig } = baseConfig.test ?? {};

const isolated = isolatedTestFiles(import.meta.dirname, include, []);

export default mergeConfig(
  { ...baseConfig, test: baseTestConfig },
  defineConfig({
    test: {
      // Parallel sqlite/git/worktree/orchestration tests introduce load-sensitive flakes.
      fileParallelism: false,
      sequence: { sequencer: WeightedShardSequencer },
      setupFiles: [
        "./src/testUtils/gitConfig.setup.ts",
        "./src/testUtils/managedServiceEnv.setup.ts",
      ],
      hookTimeout: 120_000,
      testTimeout: 120_000,
      // Most files share one module graph per worker: a fresh one per file took more CPU than
      // their tests. Transformed modules persist in node_modules/.vitest-cache between runs.
      fsModuleCache: true,
      projects: [
        { extends: true, test: { name: "isolated", include: isolated } },
        // Vitest groups projects by `groupOrder` and rejects a group whose projects' maxWorkers
        // differ, as one-worker `shared` and other packages' projects do in a repo-root run.
        {
          extends: true,
          test: {
            name: "shared",
            include,
            exclude: isolated,
            isolate: false,
            sequence: { groupOrder: 1 },
          },
        },
      ],
    },
  }),
);

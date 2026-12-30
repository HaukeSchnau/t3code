import { defineConfig, mergeConfig } from "vite-plus/test/config";
import "vite-plus/test/config";

import packageConfig from "../../vite.package.config.ts";
import { isolatedTestFiles } from "../../packages/shared/src/testing/isolatedTestFiles.ts";
import { WeightedShardSequencer } from "./src/testUtils/weightedShardSequencer.ts";

// Vitest appends a project's `include` to an inherited one, so with the shared one in place
// `isolated` ran every file a second time.
const { include = [], ...baseTestConfig } = packageConfig.test ?? {};

const isolated = isolatedTestFiles(import.meta.dirname, include, []);

export default mergeConfig(
  { resolve: packageConfig.resolve!, test: baseTestConfig },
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

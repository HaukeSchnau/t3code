import { defineConfig } from "vite-plus";

// Tests borrow the root vitest.config.ts; this file configures cached `vp run` tasks.
export default defineConfig({
  run: {
    tasks: {
      test: {
        command: "vp test run --config ../../vitest.config.ts --dir .",
        cache: {
          // Vitest reads and rewrites these caches while running otherwise unchanged tests.
          input: [{ auto: true }, "!**/node_modules/.vite/**", "!**/node_modules/.vitest-cache/**"],
          output: [],
          untrackedEnv: ["GITHUB_ACTIONS", "GITHUB_STEP_SUMMARY"],
        },
      },
    },
  },
});

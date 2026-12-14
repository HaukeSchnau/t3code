import { defineConfig } from "vite-plus";

export default defineConfig({
  run: {
    tasks: {
      test: {
        command: "vp test run",
        cache: {
          // Vitest reads and rewrites these caches while running otherwise unchanged tests.
          input: [{ auto: true }, "!**/node_modules/.vite/**", "!**/node_modules/.vitest-cache/**"],
          output: [],
        },
      },
    },
  },
});

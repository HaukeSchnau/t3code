import { defineConfig } from "vite-plus/test/config";
import "vite-plus/test/config";
import { testWorkerLimit } from "../../packages/shared/src/testing/workerLimit.ts";

export default defineConfig({
  test: {
    ...testWorkerLimit(),
    environment: "node",
    setupFiles: [
      "../../packages/shared/src/testing/i18n.ts",
      "../../packages/shared/src/testing/gitEnv.ts",
    ],
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
  },
});

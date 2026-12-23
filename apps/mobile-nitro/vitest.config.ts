import { defineConfig } from "vite-plus/test/config";
import "vite-plus/test/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: [
      "../../packages/shared/src/testing/i18n.ts",
      "../../packages/shared/src/testing/gitEnv.ts",
    ],
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
  },
});

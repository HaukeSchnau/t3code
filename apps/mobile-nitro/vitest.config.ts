import { defineConfig } from "vite-plus/test/config";
import "vite-plus/test/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
  },
});

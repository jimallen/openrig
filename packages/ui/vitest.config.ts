import "../../test/hermetic-relaunch.js";
import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    env: { TSX_DISABLE_CACHE: "1" },
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    // Fails the run on a todo, an it.fails or an unlisted skip (test/never-skip-reporter.ts).
    reporters: ["default", "../../test/never-skip-reporter.ts"],
    environment: "jsdom",
    globalSetup: ["../../test/hermetic-env.global.ts"],
    setupFiles: ["../../test/hermetic-env.setup.ts", "test/setup.ts"],
    css: true,
  },
});

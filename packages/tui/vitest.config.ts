import "../../test/hermetic-relaunch.js";
import { defineConfig } from "vitest/config";
import { LptVitestSequencer } from "../../scripts/vitest-lpt-sequencer.mjs";

export default defineConfig({
  test: {
    env: { TSX_DISABLE_CACHE: "1" },
    globalSetup: ["../../test/hermetic-env.global.ts"],
    setupFiles: ["../../test/hermetic-env.setup.ts"],
    include: ["test/**/*.test.ts"],
    sequence: { sequencer: LptVitestSequencer },
    // Fails the run on a todo, an it.fails or an unlisted skip (test/never-skip-reporter.ts).
    reporters: ["default", "../../test/never-skip-reporter.ts"],
  },
});

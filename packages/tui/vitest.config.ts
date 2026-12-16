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
    // workspaces-ikmp6: align TUI's default ceiling with daemon and cli (20 s). On vitest's 5 s default,
    // tui-harness.test.ts:85 asserts < 9 s while scaling a 1 s wait up to 4 s (hit 3,991 ms at load 74.73 in g86),
    // and opho-startup-shape-types.test.ts runs in-process tsc diagnostics (hit 3,356 ms and 2,925 ms at load 74.73).
    testTimeout: 20000,
    hookTimeout: 20000,
  },
});

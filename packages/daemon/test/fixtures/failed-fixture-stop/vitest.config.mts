// workspaces-bwl: the inner vitest run that failed-fixture-stop.test.ts starts. Its one file is not a *.test.ts, so the daemon
// suite's own include never collects it.
import { defineConfig, type ViteUserConfig } from "vitest/config";

const config: ViteUserConfig = defineConfig({
  test: {
    root: import.meta.dirname,
    include: ["*.fixture.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});

export default config;

// workspaces-q0ygw.5 (verify-sec N3): positional census in the daemon *census* sweep verifying
// that no Phase 1 Code Mode file under packages/daemon/src or packages/daemon/assets spawns git
// or invokes child_process outside the declared node-worker and read-only `rig` sites.
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DECLARED_CODE_MODE_CHILD_PROCESS_FILES,
  DECLARED_CODE_MODE_SPAWN_SITES,
  runCodeModeNoGitPositionalCensus,
} from "./helpers/code-mode-no-git-census.js";

describe("workspaces-q0ygw.5 positional no-git & child_process census (verify-sec N3)", () => {
  it("scans every file under packages/daemon/src and packages/daemon/assets: zero git spawns and zero child_process calls outside declared node-worker and rig sites", () => {
    const daemonRoot = path.resolve(import.meta.dirname, "..");
    const report = runCodeModeNoGitPositionalCensus(daemonRoot);

    console.info(
      `[code-mode-no-git-census] scanned=${String(report.scannedPopulationCount)} codeModeFiles=${String(report.codeModePopulation.length)} [${report.codeModePopulation.join(", ")}]`,
    );

    expect(report.scannedPopulationCount).toBeGreaterThan(1000);
    expect(report.codeModePopulation).toContain("src/adapters/code-mode-executor.ts");
    expect(report.codeModePopulation).toContain("src/adapters/code-mode-mcp-server.ts");
    expect(report.codeModePopulation).toContain("assets/plugins/openrig-core/hooks/scripts/code-mode-worker.cjs");
    expect(report.codeModePopulation).toContain("assets/plugins/openrig-core/pi/code-mode-extension.cjs");

    expect(report.gitReadReferencesAcrossDaemon).toEqual([]);
    expect(report.gitBinaryReferencesAcrossDaemon).toEqual([]);
    expect(report.gitEnvOrLiteralViolations).toEqual([]);
    expect(report.childProcessImportFiles).toEqual([...DECLARED_CODE_MODE_CHILD_PROCESS_FILES]);
    expect(report.spawnCallSites).toEqual([...DECLARED_CODE_MODE_SPAWN_SITES]);
  });
});

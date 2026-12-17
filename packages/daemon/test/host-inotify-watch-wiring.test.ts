import { requirePresent } from "./helpers/require-present.js";
// workspaces-rpg53: composition-root wiring: startup.ts builds HostInotifyWatchService on the real /proc reader, the shared
// owner lookup and queue sink, and index.ts starts it post-bind and stops it on shutdown.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDaemon } from "../src/startup.js";
import { censusTimeout } from "./helpers/wait-timeout.js";

// Same composition cost as host-memory-watch-wiring (createDaemon over an in-memory db): its measured 8.6 s CPU x 10.
vi.setConfig({ testTimeout: censusTimeout(8_600) });

const SRC = fileURLToPath(new URL("../src/", import.meta.url));

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("host inotify watch wiring (startup.ts & index.ts)", () => {
  it("index.ts starts hostInotifyWatch post-bind and stops it on shutdown", () => {
    const indexSrc = readFileSync(path.join(SRC, "index.ts"), "utf8");
    expect(indexSrc).toContain("deps.hostInotifyWatch?.start();");
    expect(indexSrc).toContain('["host-inotify-watch", () => deps.hostInotifyWatch?.stop()]');
  });

  it("createDaemon composes hostInotifyWatch and a real sweep reads this host's watches (Linux) or reports unsupported", async () => {
    const tempHome = mkdtempSync(path.join(tmpdir(), "rpg53-wire-"));
    try {
      vi.stubEnv("OPENRIG_HOME", tempHome);
      vi.stubEnv("OPENRIG_HOST_MEMORY_WATCH_KILL", "0");
      const { deps } = await createDaemon({ dbPath: ":memory:" });
      expect(deps.hostInotifyWatch).toBeDefined();
      const outcome = await requirePresent(deps.hostInotifyWatch).runOnce();
      expect(outcome.ran).toBe(true);
      if (!outcome.ran) return;
      if (process.platform !== "linux") {
        expect(outcome.report).toBeNull();
        return;
      }
      expect(outcome.report).not.toBeNull();
      if (outcome.report === null) return;
      expect(outcome.report.max).toBeGreaterThan(0);
      expect(Number.isInteger(outcome.report.max)).toBe(true);
      // The top holders are this host's real processes, ranked; together they never exceed the reported total.
      const ranked = outcome.report.topHolders.map((h) => h.watches);
      expect(ranked).toEqual([...ranked].sort((a, b) => b - a));
      expect(ranked.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(outcome.report.used);
      expect(outcome.report.pct).toBe(Math.round((outcome.report.used / outcome.report.max) * 1000) / 10);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});

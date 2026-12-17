// workspaces-goc1 U1: Composition-root wiring test proving startup.ts wires HostMemoryWatchService
// to the real ProcessTable, host memory reader, watch.jsonl log, and queue, and index.ts starts/stops it.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HOST_MEMORY_ALERT_STATE_FILE,
  HOST_MEMORY_WATCH_DIR,
  HOST_MEMORY_WATCH_LOG_FILE,
} from "../src/adapters/file-host-memory-watch-log.js";
import { createDaemon } from "../src/startup.js";

import { censusTimeout } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";
// workspaces-8or4: this census costs 8.6 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(8_600) });

const SRC = fileURLToPath(new URL("../src/", import.meta.url));

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("host memory watch wiring (startup.ts & index.ts)", () => {
  it("index.ts starts hostMemoryWatch post-bind and stops it on shutdown, and memory-watch ps columns omit argv/command", () => {
    const indexSrc = readFileSync(path.join(SRC, "index.ts"), "utf8");
    expect(indexSrc).toContain("deps.hostMemoryWatch?.start();");
    expect(indexSrc).toContain('["host-memory-watch", () => deps.hostMemoryWatch?.stop()]');
    const psAdapterSrc = readFileSync(path.join(SRC, "adapters", "node-process-table.ts"), "utf8");
    expect(psAdapterSrc).toContain('"memory-watch": "pid,ppid,uid,rss,ucomm,lstart"');
    expect(psAdapterSrc).not.toContain('"memory-watch": "pid,ppid,uid,rss,ucomm,lstart,command"');
  });

  it("createDaemon composes hostMemoryWatch and a real load sweep reads the host and writes watch.jsonl", async () => {
    const tempHome = mkdtempSync(path.join(tmpdir(), "goc1-wire-"));
    try {
      vi.stubEnv("OPENRIG_HOME", tempHome);
      vi.stubEnv("OPENRIG_HOST_MEMORY_WATCH_KILL", "0");

      const { deps } = await createDaemon({ dbPath: ":memory:" });
      expect(deps.hostMemoryWatch).toBeDefined();

      const outcome = await must(deps.hostMemoryWatch).runOnce("load");
      expect(outcome.ran).toBe(true);
      if (!outcome.ran) return;
      expect(outcome.report.trigger).toBe("load");
      expect(outcome.report.killMode).toBe("disabled_by_env");
      expect(outcome.report.memory.ok).toBe(true);
      expect(outcome.report.processTable.ok).toBe(true);
      if (outcome.report.processTable.ok) {
        expect(outcome.report.processTable.totalRows).toBeGreaterThan(0);
      }
      expect(outcome.report.top5Rss.length).toBeGreaterThan(0);

      const watchDir = path.join(tempHome, HOST_MEMORY_WATCH_DIR);
      const logFile = path.join(watchDir, HOST_MEMORY_WATCH_LOG_FILE);
      const alertFile = path.join(watchDir, HOST_MEMORY_ALERT_STATE_FILE);
      expect(existsSync(logFile)).toBe(true);
      expect(statSync(watchDir).mode & 0o777).toBe(0o700);
      expect(statSync(logFile).mode & 0o777).toBe(0o600);
      expect(statSync(alertFile).mode & 0o777).toBe(0o600);
      const lines = readFileSync(logFile, "utf8").trim().split("\n");
      expect(lines.length).toBeGreaterThanOrEqual(1);
      const parsed = JSON.parse(must(lines[lines.length - 1])) as { trigger: string; memory: { ok: boolean } };
      expect(parsed.trigger).toBe("load");
      expect(parsed.memory.ok).toBe(true);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});

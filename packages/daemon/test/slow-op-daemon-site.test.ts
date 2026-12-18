import { systemClock } from "../src/adapters/system-clock.js";
// workspaces-egy6.2: the recorder's behaviour is proved through its own port in slow-op-recorder.test.ts, which builds no daemon and no HTTP server.
// This file is the one case that boots the whole daemon (createDaemon) to see a real sync site recorded by it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDaemon } from "../src/startup.js";
import { SlowOpRecorder } from "../src/domain/slow-op-recorder.js";
import { SlowOpWorkerSink } from "../src/adapters/slow-op-worker-sink.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

const COLD_START_BOUND_MS = 60_000;
const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-slow-op-"));
  tempDirs.push(dir);
  return dir;
}
async function readRecords(logPath: string): Promise<Record<string, unknown>[]> {
  const text = await fs.promises.readFile(logPath, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// workspaces-xuy: test runs turn the plugin auto-fetch off (OPENRIG_NO_PLUGIN_FETCH=1), so startup asks for nothing; any
// request it makes is unexpected, and is recorded and refused here.
async function createTestDaemon(
  options: Parameters<typeof createDaemon>[0],
): Promise<Awaited<ReturnType<typeof createDaemon>>> {
  const originalFetch = globalThis.fetch;
  const fetchedUrls: string[] = [];
  globalThis.fetch = (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    fetchedUrls.push(url);
    return Promise.reject(new Error(`unexpected startup fetch: ${url}`));
  };
  try {
    const daemon = await createDaemon(options);
    expect(fetchedUrls).toEqual([]);
    return daemon;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

describe("SlowOpRecorder through a hermetic daemon", () => {
  it("exposes a degraded recorder through /healthz and the observation stream", async () => {
    const dir = tempDir();
    const degraded = new SlowOpRecorder({ sink: new SlowOpWorkerSink({ logPath: path.join(dir, "degraded.jsonl") }), clock: nodeMonotonicClock, wallClock: systemClock, barrierTimeoutMs: 0 });
    const oldNoKernel = process.env["OPENRIG_NO_KERNEL"];
    process.env["OPENRIG_NO_KERNEL"] = "1";
    const daemon = await createTestDaemon({
      dbPath: ":memory:",
      tmuxExec: () => Promise.resolve(""),
      slowOpRecorder: degraded,
    });
    try {
      expect(degraded.runSync("test.sync.degraded", () => "continued")).toBe("continued");
      const healthResponse = await daemon.app.request("/healthz");
      expect(await healthResponse.json()).toMatchObject({
        status: "ok",
        slowOperations: { healthy: false, reason: "begin_barrier_timeout" },
      });
      const observations = must(daemon.deps.streamStore).list();
      expect(observations).toHaveLength(1);
      expect(must(observations[0]).body).toContain("begin_barrier_timeout");
      expect(must(observations[0]).body).toContain("test.sync.degraded");
    } finally {
      daemon.eventLoopMonitor.stop();
      daemon.db.close();
      await degraded.close();
      if (oldNoKernel === undefined) delete process.env["OPENRIG_NO_KERNEL"];
      else process.env["OPENRIG_NO_KERNEL"] = oldNoKernel;
    }
  });

  it("drives the real tmux command-v spawnSync site through a hermetic daemon", async () => {
    const dir = tempDir();
    const logPath = path.join(dir, "slow-operations.jsonl");
    const recorder = new SlowOpRecorder({ sink: new SlowOpWorkerSink({ logPath }), clock: nodeMonotonicClock, wallClock: systemClock, barrierTimeoutMs: COLD_START_BOUND_MS });
    const oldNoKernel = process.env["OPENRIG_NO_KERNEL"];
    process.env["OPENRIG_NO_KERNEL"] = "1";
    const daemon = await createTestDaemon({
      dbPath: ":memory:",
      tmuxExec: () => Promise.resolve(""),
      slowOpRecorder: recorder,
      tmuxOptionPlatform: "linux",
    });
    try {
      await must(daemon.deps.tmuxOptionDefaults).applyToFreshSession(mintSessionName("instrumentation-control"));
      await recorder.flush();
      const records = await readRecords(logPath);
      expect(records.some((r) => r["site"] === "tmux_options.command_v" && r["phase"] === "end")).toBe(true);
    } finally {
      daemon.eventLoopMonitor.stop();
      daemon.db.close();
      await recorder.close();
      if (oldNoKernel === undefined) delete process.env["OPENRIG_NO_KERNEL"];
      else process.env["OPENRIG_NO_KERNEL"] = oldNoKernel;
    }
  });
});

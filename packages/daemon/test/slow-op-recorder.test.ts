import { systemClock } from "../src/adapters/system-clock.js";
import { spawn } from "node:child_process";
import { fixtureNumberText } from "./helpers/fixture-number-text.js";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  SlowOpRecorder,
  SlowOpRecorderTerminatedError,
  SlowOpRecorderWriteError,
  type SlowOpSink,
  type SlowOpSinkObserver,
  type SlowOpSyncBarrierOutcome,
} from "../src/domain/slow-op-recorder.js";
import { SlowOpWorkerSink } from "../src/adapters/slow-op-worker-sink.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import type { MonotonicClock } from "../src/domain/monotonic-clock.js";
import { instantOf } from "../src/domain/time-values.js";
import { scanImports } from "./helpers/fork-hexagonal-boundary.js";
import { waitBound, waitTimedOut, MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";

const expectedSites: Map<string, string[]> = new Map([
  ["adapters/codex-resume.ts", ["codex.resume.profile_preflight"]],
  ["adapters/codex-runtime-adapter.ts", ["codex.runtime.profile_preflight"]],
  // The Codex process-table read moved into the shared lineage module; the site name is kept.
  ["domain/native-process-lineage.ts", ["codex.runtime.list_processes"]],
  ["routes/rigspec.ts", ["rigspec.import.preflight"]],
  // The preflight runtime probes moved to the node adapter; the composition root names the site, the adapter wraps the sync call in it.
  ["startup.ts", ["bootstrap.plan.preflight"]],
  ["adapters/node-preflight-exec.ts", ["runSyncSite(site"]],
  ["domain/resume-metadata-refresher.ts", ["resume_metadata.list_processes"]],
  ["domain/codex-thread-id.ts", ["codex_thread_id.resolve_home"]],
  ["adapters/node-workspace-repository.ts", ["review.gather.git"]],
  // The `command -v` probe moved from tmux-option-defaults into the CliProbe adapter.
  ["adapters/node-cli-probe.ts", ["tmux_options.command_v"]],
]);

// The begin barrier is bounded in production (250 ms) so a wedged worker cannot stall the daemon. These rows are about
// what is DURABLE once a begin has been acknowledged, not about how fast a cold worker thread (or, in the crash row, a
// whole tsx child process) boots. Under full-suite load that boot has taken longer than 250 ms, and the child longer
// than 5 s ("child callback did not begin"), which timed the begin out (recorder degraded, record not yet on disk) or
// failed the wait. The barrier returns as soon as the worker acknowledges, and the waits below resolve on events, so
// a generous bound costs nothing when the machine is quiet and only a real hang waits it out.
const COLD_START_BOUND_MS = 60_000;

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-slow-op-"));
  tempDirs.push(dir);
  return dir;
}

type RecorderModule = typeof import("../src/domain/slow-op-recorder.js");

async function loadRecorderModule(): Promise<RecorderModule | null> {
  return import("../src/domain/slow-op-recorder.js").catch(() => null);
}

async function readRecords(logPath: string): Promise<Record<string, unknown>[]> {
  const text = await fs.promises.readFile(logPath, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("SlowOpRecorder locked instrumentation contract", () => {
  it("the domain recorder names no worker_threads, no node:fs, and no node:perf_hooks", () => {
    const recorderPath = path.resolve(import.meta.dirname, "../src/domain/slow-op-recorder.ts");
    const source = fs.readFileSync(recorderPath, "utf8");
    const { edges, unresolved } = scanImports("src/domain/slow-op-recorder.ts", source);
    expect(unresolved).toEqual([]);
    expect(
      edges.filter(
        (e) =>
          e.specifier === "node:worker_threads"
          || e.specifier === "worker_threads"
          || e.specifier === "node:fs"
          || e.specifier === "fs"
          || e.specifier === "node:perf_hooks"
          || e.specifier === "perf_hooks",
      ),
    ).toEqual([]);
    expect(source).not.toMatch(/require\(\s*["'](?:node:)?fs["']\s*\)/);
    expect(source).not.toMatch(/require\(\s*["'](?:node:)?worker_threads["']\s*\)/);
    expect(source).not.toMatch(/require\(\s*["'](?:node:)?perf_hooks["']\s*\)/);
  });

  it("pins the absolute boundary, rotation, filename, and secret-safe record contract", async () => {
    const mod = await loadRecorderModule();
    expect(mod, "slow-op-recorder production module is missing").not.toBeNull();
    if (!mod) return;

    expect(mod.SLOW_OPERATION_BARRIER_TIMEOUT_MS).toBe(250);
    expect(mod.SLOW_OPERATION_THRESHOLD_MS).toBe(250);
    expect(mod.SLOW_OPERATION_ROTATION_BYTES).toBe(1024 * 1024);
    expect(mod.SLOW_OPERATION_ROTATION_COUNT).toBe(3);
    expect(mod.SLOW_OPERATION_LOG_BASENAME).toBe("slow-operations.jsonl");

    const dir = tempDir();
    const logPath = path.join(dir, "slow-operations.jsonl");
    const recorder = new mod.SlowOpRecorder({ sink: new SlowOpWorkerSink({ logPath }), clock: nodeMonotonicClock, wallClock: systemClock, barrierTimeoutMs: COLD_START_BOUND_MS });
    const secret = "OPENRIG_TEST_SECRET_DO_NOT_RECORD";
    process.env["OPENRIG_TEST_SECRET"] = secret;
    try {
      const value = recorder.runSync("test.sync.boundary", () => {
        const records = fs.readFileSync(logPath, "utf8");
        expect(records).toContain('"phase":"begin"');
        expect(records).toContain('"site":"test.sync.boundary"');
        return 41;
      });
      expect(value).toBe(41);
      await recorder.flush();
      const records = await readRecords(logPath);
      expect(records.map((r) => r["phase"])).toEqual(["begin", "end"]);
      expect(records.every((r) => r["v"] === 1 && typeof r["ts"] === "string" && typeof r["spanId"] === "string")).toBe(true);
      expect(records[0]).not.toHaveProperty("durationMs");
      expect(records[0]).not.toHaveProperty("outcome");
      expect(records[1]).toMatchObject({ site: "test.sync.boundary", outcome: "ok" });
      expect(typeof must(records[1])["durationMs"]).toBe("number");
      expect(fs.readFileSync(logPath, "utf8")).not.toContain(secret);
      expect(fs.statSync(logPath).mode & 0o777).toBe(0o600);
    } finally {
      delete process.env["OPENRIG_TEST_SECRET"];
      await recorder.close();
    }
  });

  it("leaves a durable open span after the begin barrier and reports a timed-out barrier as degraded", async () => {
    const mod = await loadRecorderModule();
    expect(mod, "slow-op-recorder production module is missing").not.toBeNull();
    if (!mod) return;

    const dir = tempDir();
    const logPath = path.join(dir, "slow-operations.jsonl");
    const recorder = new mod.SlowOpRecorder({ sink: new SlowOpWorkerSink({ logPath }), clock: nodeMonotonicClock, wallClock: systemClock, barrierTimeoutMs: COLD_START_BOUND_MS });
    const span = recorder.beginSyncSpan("test.sync.wedge");
    expect(span).toBeTruthy();
    const records = await readRecords(logPath);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ phase: "begin", site: "test.sync.wedge" });
    expect(recorder.snapshot()).toMatchObject({ healthy: true });
    await recorder.close();

    const degraded = new mod.SlowOpRecorder({
      sink: new SlowOpWorkerSink({ logPath: path.join(dir, "degraded.jsonl") }),
      clock: nodeMonotonicClock, wallClock: systemClock,
      barrierTimeoutMs: 0,
    });
    try {
      expect(degraded.runSync("test.sync.degraded", () => "continued")).toBe("continued");
      expect(degraded.snapshot()).toMatchObject({
        healthy: false,
        reason: "begin_barrier_timeout",
      });
    } finally {
      await degraded.close();
    }
  });

  it("isolates a throwing degradation observer so wrapped work still proceeds", async () => {
    const mod = await loadRecorderModule();
    expect(mod, "slow-op-recorder production module is missing").not.toBeNull();
    if (!mod) return;

    // The log path is a directory, so the worker acknowledges the begin as FAILED ("begin_barrier_failed"); with the
    // default 250 ms bound a loaded machine timed the barrier out first ("begin_barrier_timeout") and the snapshot differed.
    const recorder = new mod.SlowOpRecorder({ sink: new SlowOpWorkerSink({ logPath: tempDir() }), clock: nodeMonotonicClock, wallClock: systemClock, barrierTimeoutMs: COLD_START_BOUND_MS });
    recorder.setDegradedHandler(() => {
      throw new Error("stream sink failed");
    });
    let ran = false;
    try {
      const value = recorder.runSync("test.sync.observer_failure", () => {
        ran = true;
        return "continued";
      });
      expect(value).toBe("continued");
      expect(ran).toBe(true);
      expect(recorder.snapshot()).toEqual({
        healthy: false,
        reason: "begin_barrier_failed",
        site: "test.sync.observer_failure",
      });
    } finally {
      // This recorder's log path is intentionally unwritable (to force the
      // begin-barrier failure above), so close() now correctly rejects on the
      // latched lost-write durability — tolerate it in teardown.
      await recorder.close().catch(() => { return; });
    }
  });

  it("durably records an open span before a main-thread sync wedge is killed", async () => {
    const dir = tempDir();
    const logPath = path.join(dir, "crash.jsonl");
    fs.writeFileSync(logPath, "", { mode: 0o600 });
    const moduleUrl = pathToFileURL(path.resolve(import.meta.dirname, "../src/domain/slow-op-recorder.ts")).href;
    const sinkUrl = pathToFileURL(path.resolve(import.meta.dirname, "../src/adapters/slow-op-worker-sink.ts")).href;
    const clockUrl = pathToFileURL(path.resolve(import.meta.dirname, "../src/adapters/node-monotonic-clock.ts")).href;
    const wallClockUrl = pathToFileURL(path.resolve(import.meta.dirname, "../src/adapters/system-clock.ts")).href;
    const childSource = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { isMainThread, threadId } from "node:worker_threads";
      for (const name of [
        "appendFileSync", "chmodSync", "fchmodSync", "fdatasyncSync", "fsyncSync",
        "ftruncateSync", "mkdirSync", "openSync", "renameSync", "rmSync", "rmdirSync",
        "truncateSync", "unlinkSync", "writeFileSync", "writeSync",
      ]) {
        fs[name] = () => { throw new Error("main-thread synchronous recorder I/O: " + name); };
      }
      syncBuiltinESMExports();
      const mod = await import(process.env.RECORDER_MODULE_URL);
      const sinkMod = await import(process.env.RECORDER_SINK_URL);
      const clockMod = await import(process.env.RECORDER_CLOCK_URL);
      const wallClockMod = await import(process.env.RECORDER_WALL_CLOCK_URL);
      const recorder = new mod.SlowOpRecorder({
        sink: new sinkMod.SlowOpWorkerSink({ logPath: process.env.RECORDER_LOG_PATH }),
        clock: clockMod.nodeMonotonicClock,
        wallClock: wallClockMod.systemClock,
        barrierTimeoutMs: Number(process.env.RECORDER_BARRIER_MS),
      });
      recorder.runSync("test.sync.crash", () => {
        process.stdout.write(JSON.stringify({ isMainThread, threadId }) + "\\n");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      });
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", childSource], {
      env: {
        ...process.env,
        RECORDER_LOG_PATH: logPath,
        RECORDER_MODULE_URL: moduleUrl,
        RECORDER_SINK_URL: sinkUrl,
        RECORDER_CLOCK_URL: clockUrl,
        RECORDER_WALL_CLOCK_URL: wallClockUrl,
        RECORDER_BARRIER_MS: String(COLD_START_BOUND_MS),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });

    try {
      const callbackEvidence = await new Promise<{ isMainThread: boolean; threadId: number }>((resolve, reject) => {
        let stdout = "";
        const bound = waitBound(COLD_START_BOUND_MS);
        const timeout = setTimeout(() => { reject(waitTimedOut(`child callback did not begin: ${stderr}`, bound)); }, bound.ms);
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
          const newline = stdout.indexOf("\n");
          if (newline < 0) return;
          clearTimeout(timeout);
          resolve(JSON.parse(stdout.slice(0, newline)) as { isMainThread: boolean; threadId: number });
        });
        child.once("exit", (code) => {
          clearTimeout(timeout);
          reject(new Error(`child exited before callback (code=${fixtureNumberText(code)}): ${stderr}`));
        });
      });
      expect(callbackEvidence).toEqual({ isMainThread: true, threadId: 0 });
      child.kill("SIGKILL");
      await once(child, "exit");

      const records = await readRecords(logPath);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ phase: "begin", site: "test.sync.crash" });
      expect(records[0]).not.toHaveProperty("durationMs");
      expect(records[0]).not.toHaveProperty("outcome");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }, (COLD_START_BOUND_MS + 30_000) * MAX_LOAD_SCALE);

  it("rotates at the exact cap and records the inclusive slow-request boundary", async () => {
    const mod = await loadRecorderModule();
    expect(mod, "slow-op-recorder production module is missing").not.toBeNull();
    if (!mod) return;

    const dir = tempDir();
    const logPath = path.join(dir, "slow-operations.jsonl");
    const recorder = new mod.SlowOpRecorder({
      sink: new SlowOpWorkerSink({
        logPath,
        maxBytes: 512,
        rotationCount: 3,
      }),
      clock: nodeMonotonicClock, wallClock: systemClock,
      slowThresholdMs: 250,
    });
    for (let i = 0; i < 30; i += 1) recorder.recordMeasurement(`test.measure.${String(i)}`, 300);
    recorder.recordRequest("GET /api/queue/:qitemId", 249);
    recorder.recordRequest("GET /api/queue/:qitemId", 250);
    await recorder.flush();
    const retained = [logPath, `${logPath}.1`, `${logPath}.2`, `${logPath}.3`];
    for (const retainedPath of retained) {
      expect(fs.existsSync(retainedPath), `${retainedPath} should exist`).toBe(true);
      expect(fs.statSync(retainedPath).mode & 0o777).toBe(0o600);
    }
    expect(fs.existsSync(`${logPath}.4`)).toBe(false);
    const all = retained
      .filter((p) => fs.existsSync(p))
      .map((p) => fs.readFileSync(p, "utf8"))
      .join("\n");
    expect(all).toContain('"site":"request:GET /api/queue/:qitemId"');
    expect(all).not.toContain('"durationMs":249');
    expect(all).toContain('"durationMs":250');
    await recorder.close();
  });

  it("wraps all nine accepted sync calls without moving them off the main thread", () => {
    const srcRoot = path.resolve(import.meta.dirname, "../src");
    for (const [relativePath, sites] of expectedSites) {
      const source = fs.readFileSync(path.join(srcRoot, relativePath), "utf8");
      for (const site of sites) expect(source, `${relativePath} missing ${site}`).toContain(site);
    }
  });

  it("degrades once and releases every pending waiter on an unexpected worker exit (code 0 counts)", async () => {
    const mod = await loadRecorderModule();
    expect(mod, "slow-op-recorder production module is missing").not.toBeNull();
    if (!mod) return;

    const dir = tempDir();
    const sink = new SlowOpWorkerSink({ logPath: path.join(dir, "exit.jsonl") });
    const recorder = new mod.SlowOpRecorder({ sink, clock: nodeMonotonicClock, wallClock: systemClock });
    let highUrgencyEmissions = 0;
    recorder.setDegradedHandler(() => { highUrgencyEmissions += 1; });
    const worker = Reflect.get(sink, "worker") as { postMessage: (m: unknown) => void; emit: (e: string, a: unknown) => boolean; terminate: () => Promise<number> };
    const pending = Reflect.get(recorder, "pending") as Map<unknown, unknown>;
    // Wedge the worker so posted records stay pending (no response arrives).
    worker.postMessage = () => { return; };
    const inflightFlush = recorder.flush();
    recorder.recordMeasurement("test.pending.a", 300);
    recorder.recordMeasurement("test.pending.b", 300);
    expect(pending.size).toBeGreaterThan(0);

    // Unexpected worker exit — even an exit code of 0 is a loss while open.
    worker.emit("exit", 0);

    await expect(inflightFlush).rejects.toBeInstanceOf(mod.SlowOpRecorderTerminatedError);
    expect(pending.size).toBe(0);
    expect(recorder.snapshot()).toMatchObject({ healthy: false });
    // Second terminal trigger must not re-emit the one-shot high-urgency signal.
    worker.emit("error", new Error("second"));
    expect(highUrgencyEmissions).toBe(1);
    await recorder.close().catch(() => { return; });
  });

  it("routes error, messageerror, and synchronous post failure through the same terminal transition", async () => {
    const mod = await loadRecorderModule();
    if (!mod) return;
    const dir = tempDir();

    for (const trigger of ["error", "messageerror"] as const) {
      const sink = new SlowOpWorkerSink({ logPath: path.join(dir, `${trigger}.jsonl`) });
      const recorder = new mod.SlowOpRecorder({ sink, clock: nodeMonotonicClock, wallClock: systemClock });
      const worker = Reflect.get(sink, "worker") as { postMessage: (m: unknown) => void; emit: (e: string, a: unknown) => boolean };
      worker.postMessage = () => { return; };
      const pending = recorder.flush();
      worker.emit(trigger, new Error(trigger));
      await expect(pending).rejects.toBeInstanceOf(mod.SlowOpRecorderTerminatedError);
      expect(recorder.snapshot()).toMatchObject({ healthy: false });
      await recorder.close().catch(() => { return; });
    }

    // Synchronous worker.postMessage failure is the same terminal transition;
    // fire-and-forget measurement must internalize it (no unhandled rejection).
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const sink = new SlowOpWorkerSink({ logPath: path.join(dir, "syncpost.jsonl") });
      const recorder = new mod.SlowOpRecorder({ sink, clock: nodeMonotonicClock, wallClock: systemClock });
      (Reflect.get(sink, "worker") as { postMessage: (m: unknown) => void }).postMessage = () => { throw new Error("posting to terminated worker"); };
      expect(() => { recorder.recordMeasurement("test.syncpost", 300); }).not.toThrow();
      await expect(recorder.flush()).rejects.toBeInstanceOf(mod.SlowOpRecorderTerminatedError);
      expect(recorder.snapshot()).toMatchObject({ healthy: false });
      await recorder.close().catch(() => { return; });
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("makes future flush finite + explicitly unsuccessful after a real worker termination", async () => {
    const mod = await loadRecorderModule();
    if (!mod) return;
    const sink = new SlowOpWorkerSink({ logPath: path.join(tempDir(), "realterm.jsonl") });
    const recorder = new mod.SlowOpRecorder({ sink, clock: nodeMonotonicClock, wallClock: systemClock });
    await (Reflect.get(sink, "worker") as { terminate: () => Promise<number> }).terminate(); // real, unexpected (not via close())
    await new Promise((r) => setImmediate(r));   // let the 'exit' handler run
    expect(recorder.snapshot()).toMatchObject({ healthy: false });
    await expect(recorder.flush()).rejects.toBeInstanceOf(mod.SlowOpRecorderTerminatedError);
    // wrapped value identity is authoritative even after terminal failure
    expect(recorder.runSync("test.after.terminal", () => 7)).toBe(7);
    await expect(recorder.runStage("test.after.stage", () => Promise.resolve("ok"))).resolves.toBe("ok");
    const boom = new Error("wrapped");
    await expect(recorder.runStage("test.after.throw", () => Promise.reject(boom))).rejects.toBe(boom);
    await recorder.close().catch(() => { return; });
  });

  it("treats a normal close() as expected termination — no degradation, no high-urgency event", async () => {
    const mod = await loadRecorderModule();
    if (!mod) return;
    const recorder = new mod.SlowOpRecorder({ sink: new SlowOpWorkerSink({ logPath: path.join(tempDir(), "normalclose.jsonl") }), clock: nodeMonotonicClock, wallClock: systemClock });
    let emissions = 0;
    recorder.setDegradedHandler(() => { emissions += 1; });
    recorder.recordMeasurement("test.normal", 300);
    await recorder.close();
    expect(recorder.snapshot()).toMatchObject({ healthy: true });
    expect(emissions).toBe(0);
  });

  it("reports its liveness as a time only while it can still persist records (OF-73): alive, then null after close, a lost Worker, or a failed write", async () => {
    const mod = await loadRecorderModule();
    expect(mod, "slow-op-recorder production module is missing").not.toBeNull();
    if (!mod) return;

    const live = new mod.SlowOpRecorder({ sink: new SlowOpWorkerSink({ logPath: path.join(tempDir(), "alive.jsonl") }), clock: nodeMonotonicClock, wallClock: systemClock });
    const before = Date.now();
    const aliveAt = live.lastAliveAt();
    expect(aliveAt).toBeGreaterThanOrEqual(before);
    expect(aliveAt).toBeLessThanOrEqual(Date.now());
    await live.close();
    expect(live.lastAliveAt()).toBeNull();

    const lostSink = new SlowOpWorkerSink({ logPath: path.join(tempDir(), "lost.jsonl") });
    const lost = new mod.SlowOpRecorder({ sink: lostSink, clock: nodeMonotonicClock, wallClock: systemClock });
    await (Reflect.get(lostSink, "worker") as { terminate: () => Promise<number> }).terminate();
    await new Promise((r) => setImmediate(r));
    expect(lost.lastAliveAt()).toBeNull();
    await lost.close().catch(() => { return; });

    const notADir = path.join(tempDir(), "regular-file");
    fs.writeFileSync(notADir, "x");
    const failed = new mod.SlowOpRecorder({ sink: new SlowOpWorkerSink({ logPath: path.join(notADir, "slow-operations.jsonl") }), clock: nodeMonotonicClock, wallClock: systemClock });
    failed.recordMeasurement("test.write.fail", 300);
    await expect(failed.flush()).rejects.toBeInstanceOf(mod.SlowOpRecorderWriteError);
    expect(failed.lastAliveAt()).toBeNull();
    await failed.close().catch(() => { return; });

    // snapshot() health is a sticky latch, not liveness: a recorder that degraded once but has
    // acknowledged every write (nothing pending) is caught up, so it is alive.
    const slow = new mod.SlowOpRecorder({ sink: new SlowOpWorkerSink({ logPath: path.join(tempDir(), "slow.jsonl") }), clock: nodeMonotonicClock, wallClock: systemClock });
    const markDegraded: unknown = Reflect.get(slow, "markDegraded");
    if (typeof markDegraded !== "function") throw new Error("missing markDegraded");
    Reflect.apply(markDegraded, slow, ["begin_barrier_timeout", "test.site"]);
    expect(slow.snapshot()).toMatchObject({ healthy: false });
    expect((Reflect.get(slow, "pending") as Map<unknown, unknown>).size).toBe(0);
    expect(slow.lastAliveAt()).not.toBeNull();
    await slow.close();
  });

  it("reports the post time of the oldest unacknowledged write while the Worker acknowledges nothing, and now again once it catches up (OF-73 F1)", async () => {
    const mod = await loadRecorderModule();
    expect(mod, "slow-op-recorder production module is missing").not.toBeNull();
    if (!mod) return;

    const sink = new SlowOpWorkerSink({ logPath: path.join(tempDir(), "stuck.jsonl") });
    const recorder = new mod.SlowOpRecorder({ sink, clock: nodeMonotonicClock, wallClock: systemClock });
    const posted: unknown[] = [];
    const worker = Reflect.get(sink, "worker") as { postMessage: (m: unknown) => void; emit: (e: string, a: unknown) => boolean; terminate: () => Promise<number> };
    // A Worker stuck in a syscall (a FIFO log path): it receives messages and never acknowledges one.
    worker.postMessage = (message: unknown) => { posted.push(message); };
    const before = Date.now();
    recorder.recordMeasurement("test.stuck.first", 300);
    const afterFirst = Date.now();
    await new Promise((r) => setTimeout(r, 40));
    recorder.recordMeasurement("test.stuck.second", 300);

    const stuckAt = recorder.lastAliveAt();
    expect(posted).toHaveLength(2);
    expect(stuckAt).toBeGreaterThanOrEqual(before);
    expect(stuckAt).toBeLessThanOrEqual(afterFirst);
    // It does not advance with the clock, nor with a later unacknowledged post.
    await new Promise((r) => setTimeout(r, 40));
    expect(recorder.lastAliveAt()).toBe(stuckAt);
    expect(recorder.snapshot()).toMatchObject({ healthy: true });

    // Caught up: acknowledge both writes, as a Worker that drained its queue would.
    for (const message of posted as { id: string }[]) {
      worker.emit("message", { id: message.id, ok: true });
    }
    expect((Reflect.get(recorder, "pending") as Map<unknown, unknown>).size).toBe(0);
    const caughtUp = recorder.lastAliveAt();
    expect(caughtUp).toBeGreaterThan(afterFirst + 40);
    await worker.terminate();
    await recorder.close().catch(() => { return; });
  });

  it("latches an acknowledged Worker write failure so flush/close cannot report a clean durable drain", async () => {
    const mod = await loadRecorderModule();
    expect(mod, "slow-op-recorder production module is missing").not.toBeNull();
    if (!mod) return;

    // Deterministic real Worker append rejection: the log's parent is a regular
    // file, so the Worker's mkdirSync(dirname) fails ENOTDIR-class -> ok:false.
    const dir = tempDir();
    const notADir = path.join(dir, "regular-file");
    fs.writeFileSync(notADir, "x");
    const recorder = new mod.SlowOpRecorder({ sink: new SlowOpWorkerSink({ logPath: path.join(notADir, "slow-operations.jsonl") }), clock: nodeMonotonicClock, wallClock: systemClock });
    let emissions = 0;
    recorder.setDegradedHandler(() => { emissions += 1; });
    recorder.recordMeasurement("test.write.fail", 300);

    // A known-lost write must make the drain non-clean: flush rejects with the
    // write-failure error (distinct from the worker-terminal error).
    await expect(recorder.flush()).rejects.toBeInstanceOf(mod.SlowOpRecorderWriteError);
    expect(recorder.snapshot()).toMatchObject({
      healthy: false,
      reason: "recorder_write_failed",
      site: "recorder.worker",
    });
    expect(emissions).toBe(1);
    // Wrapped operation identity is still authoritative after a write failure.
    expect(recorder.runSync("test.after.write", () => 7)).toBe(7);
    // close() preserves the drain failure (rejects) but still tears down finitely.
    await expect(recorder.close()).rejects.toBeInstanceOf(mod.SlowOpRecorderWriteError);
    expect(emissions).toBe(1);
  });

  it("resolves a relative logPath to an absolute path once at construction so a later chdir never writes into the new cwd (workspaces-pxrb)", async () => {
    const startedIn = fs.realpathSync(tempDir());
    const otherCwd = fs.realpathSync(tempDir());
    const savedCwd = process.cwd();
    let recorder: SlowOpRecorder | undefined;
    try {
      process.chdir(startedIn);
      recorder = new SlowOpRecorder({ sink: new SlowOpWorkerSink({ logPath: path.join("home-rel", "logs", "slow-operations.jsonl") }), clock: nodeMonotonicClock, wallClock: systemClock });
      process.chdir(otherCwd);
      recorder.recordDiagnostic({ phase: "event_loop_gap", gapMs: 500 });
      await recorder.close();
      recorder = undefined;

      expect(fs.existsSync(path.join(startedIn, "home-rel", "logs", "slow-operations.jsonl"))).toBe(true);
      expect(fs.existsSync(path.join(otherCwd, "home-rel"))).toBe(false);
    } finally {
      process.chdir(savedCwd);
      if (recorder) await recorder.close().catch(() => undefined);
    }
  });

  it("drives SlowOpRecorder purely through an in-memory SlowOpSink without any worker thread or disk I/O", async () => {
    const syncRecords: Record<string, unknown>[] = [];
    const asyncRecords: Record<string, unknown>[] = [];
    let observer: SlowOpSinkObserver | undefined;
    let nextSyncOutcome: SlowOpSyncBarrierOutcome = { kind: "ok" };
    let nextAsyncOutcome: "ok" | "failed" = "ok";
    let closed = false;

    const fakeSink: SlowOpSink = {
      maxBytes: 4096,
      rotationCount: 2,
      setObserver(obs) { observer = obs; },
      appendSync(record) {
        syncRecords.push(record);
        return nextSyncOutcome;
      },
      append(record, onSettled) {
        asyncRecords.push(record);
        onSettled?.(nextAsyncOutcome);
      },
      flush() { return Promise.resolve(); },
      close() { closed = true; return Promise.resolve(); },
    };

    let fakeNowMs = 1_000;
    const fakeClock: MonotonicClock = { nowMs: () => fakeNowMs };
    const recordedAt = "2001-02-03T04:05:06.000Z";
    const wallClock = { now: () => instantOf(new Date(recordedAt)) };

    const recorder = new SlowOpRecorder({ sink: fakeSink, clock: fakeClock, wallClock, slowThresholdMs: 100 });
    expect(recorder.lastAliveAt()).toBe(Date.parse(recordedAt));
    expect(recorder.runSync("mem.sync.ok", () => { fakeNowMs += 37; return 123; })).toBe(123);
    expect(syncRecords).toHaveLength(1);
    expect(syncRecords[0]).toMatchObject({ phase: "begin", site: "mem.sync.ok", ts: recordedAt });
    expect(asyncRecords).toHaveLength(1);
    expect(asyncRecords[0]).toMatchObject({ phase: "end", site: "mem.sync.ok", durationMs: 37, outcome: "ok", ts: recordedAt });
    recorder.recordMeasurement("mem.explicit", 12);
    expect(asyncRecords[1]).toMatchObject({ site: "mem.explicit", ts: recordedAt });
    const recorderObserver = observer;
    const pendingRecorder = new SlowOpRecorder({ sink: { ...fakeSink, append: () => { return; } }, clock: fakeClock, wallClock });
    pendingRecorder.recordMeasurement("mem.pending", 100);
    expect(pendingRecorder.lastAliveAt()).toBe(Date.parse(recordedAt));
    await pendingRecorder.close();
    observer = recorderObserver;

    // Backwards clock samples clamp durationMs to 0; runStage uses the same injected MonotonicClock.
    expect(recorder.runSync("mem.sync.backwards", () => { fakeNowMs -= 15; return 456; })).toBe(456);
    expect(asyncRecords.at(-1)).toMatchObject({ phase: "end", site: "mem.sync.backwards", durationMs: 0, outcome: "ok" });

    expect(await recorder.runStage("mem.stage.fast", () => { fakeNowMs += 99; return Promise.resolve("fast"); })).toBe("fast");
    expect(asyncRecords.some((r) => r["site"] === "mem.stage.fast")).toBe(false);

    expect(await recorder.runStage("mem.stage.slow", () => { fakeNowMs += 100; return Promise.resolve("slow"); })).toBe("slow");
    expect(asyncRecords.at(-1)).toMatchObject({ phase: "end", site: "mem.stage.slow", durationMs: 100, outcome: "ok" });

    await expect(
      recorder.runStage("mem.stage.throw", () => { fakeNowMs += 12; return Promise.reject(new Error("boom")); }),
    ).rejects.toThrow("boom");
    expect(asyncRecords.at(-1)).toMatchObject({ phase: "end", site: "mem.stage.throw", durationMs: 12, outcome: "failed" });

    recorder.recordRequest("GET /fast", 99);
    recorder.recordRequest("GET /slow", 100);
    expect(asyncRecords.map((r) => r["site"])).toEqual([
      "mem.sync.ok",
      "mem.explicit",
      "mem.sync.backwards",
      "mem.stage.slow",
      "mem.stage.throw",
      "request:GET /slow",
    ]);

    expect(recorder.recordDiagnostic({ phase: "diag" })).toBe(true);
    expect(asyncRecords.at(-1)?.["coverage"]).toMatchObject({ maxBytes: 4096, rotationCount: 2, offered: 1, enqueued: 0 });

    nextSyncOutcome = { kind: "timed_out" };
    recorder.beginSyncSpan("mem.sync.slow");
    expect(recorder.snapshot()).toEqual({ healthy: false, reason: "begin_barrier_timeout", site: "mem.sync.slow" });

    nextAsyncOutcome = "failed";
    recorder.recordMeasurement("mem.write.fail", 200);
    await expect(recorder.flush()).rejects.toBeInstanceOf(SlowOpRecorderWriteError);
    expect(recorder.lastAliveAt()).toBeNull();

    observer?.onTerminated("synthetic_loss");
    await expect(recorder.close()).rejects.toBeInstanceOf(SlowOpRecorderTerminatedError);
    expect(closed).toBe(true);

    // Pin the remaining SlowOpSyncBarrierOutcome variants ("failed" and "terminated" with site propagation).
    const failedBarrierRecorder = new SlowOpRecorder({
      sink: {
        appendSync: () => ({ kind: "failed" }),
        append: (_r, onSettled) => { onSettled?.("ok"); },
        flush: () => Promise.resolve(),
        close: () => Promise.resolve(),
      },
      clock: fakeClock,
      wallClock,
    });
    failedBarrierRecorder.beginSyncSpan("mem.sync.failed");
    expect(failedBarrierRecorder.snapshot()).toEqual({ healthy: false, reason: "begin_barrier_failed", site: "mem.sync.failed" });
    await failedBarrierRecorder.close();

    const terminatedBarrierRecorder = new SlowOpRecorder({
      sink: {
        appendSync: () => ({ kind: "terminated", reason: "recorder_post_failed" }),
        append: () => { return; },
        flush: () => Promise.resolve(),
        close: () => Promise.resolve(),
      },
      clock: fakeClock,
      wallClock,
    });
    terminatedBarrierRecorder.beginSyncSpan("mem.sync.terminated");
    expect(terminatedBarrierRecorder.snapshot()).toEqual({ healthy: false, reason: "recorder_post_failed", site: "mem.sync.terminated" });
    await expect(terminatedBarrierRecorder.flush()).rejects.toBeInstanceOf(SlowOpRecorderTerminatedError);
    await expect(terminatedBarrierRecorder.close()).rejects.toBeInstanceOf(SlowOpRecorderTerminatedError);
  });

  it("takes diagnostic coverage maxBytes and rotationCount solely from the sink (one source of truth)", async () => {
    const dir = tempDir();
    const logPath = path.join(dir, "coverage-sink.jsonl");
    const sink = new SlowOpWorkerSink({ logPath, maxBytes: 2048, rotationCount: 5 });
    // Even if a caller slips shadow options at runtime, the sink's real rotation settings win.
    const opts = Object.assign({ sink, clock: nodeMonotonicClock, wallClock: systemClock }, { maxBytes: 999_999, rotationCount: 99 });
    const recorder = new SlowOpRecorder(opts);
    try {
      expect(recorder.recordDiagnostic({ phase: "sink_source_of_truth" })).toBe(true);
      await recorder.flush();
      const records = await readRecords(logPath);
      expect(records).toHaveLength(1);
      expect(records[0]?.["coverage"]).toMatchObject({ maxBytes: 2048, rotationCount: 5 });
    } finally {
      await recorder.close();
    }

    const defaultRecords: Record<string, unknown>[] = [];
    const minimalSink: SlowOpSink = {
      appendSync: () => ({ kind: "ok" }),
      append: (record, onSettled) => { defaultRecords.push(record); onSettled?.("ok"); },
      flush: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const fallbackRecorder = new SlowOpRecorder({ sink: minimalSink, clock: nodeMonotonicClock, wallClock: systemClock });
    expect(fallbackRecorder.recordDiagnostic({ phase: "default_bounds" })).toBe(true);
    expect(defaultRecords[0]?.["coverage"]).toMatchObject({ maxBytes: 1024 * 1024, rotationCount: 3 });
    await fallbackRecorder.close();
  });
});

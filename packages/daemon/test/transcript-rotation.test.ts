import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { c5MonotonicClock } from "./helpers/c5-real-clocks.js";
// V1 pre-release CLI/daemon Item 1 — transcript rotation contract.
//
// Covers the new capture-pane periodic-overwrite mechanism that replaced
// the legacy pipe-pane infinite-growth file pattern.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  TranscriptRotator,
  DEFAULT_TRANSCRIPT_LINES,
  DEFAULT_TRANSCRIPT_POLL_INTERVAL_MS,
  type TranscriptHost,
} from "../src/domain/transcript-rotation.js";
import { nodeTranscriptFiles } from "../src/adapters/node-transcript-files.js";
import { nodeTimerPort } from "../src/adapters/node-timer.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";

/** Rotation takes a TranscriptHost, which a plain object with capturePaneContent already is: no cast needed (workspaces-o9o.129). A plain
 *  object, not a TmuxAdapter, because rotation batches whenever the host also has capturePanesContent. */
function makeFakeAdapter(captureValue: string | null = "captured-content") {
  return { capturePaneContent: vi.fn<TranscriptHost["capturePaneContent"]>(() => Promise.resolve(captureValue)) } satisfies TranscriptHost;
}

let tmpDir: string;
let rotator: TranscriptRotator;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-rotation-"));
  rotator = new TranscriptRotator({ timers: nodeTimerPort });
});

afterEach(() => {
  rotator.stopAll();
  vi.useRealTimers();
  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  // Clear env var overrides set by individual tests.
  delete process.env["OPENRIG_TRANSCRIPTS_LINES"];
  delete process.env["OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS"];
});

describe("startTranscriptRotation — capture-pane invocation contract", () => {
  it("measures capture duration through the supplied monotonic clock", async () => {
    let elapsedMs = 100;
    const adapter: TranscriptHost = {
      capturePaneContent: vi.fn(() => {
        elapsedMs = 140;
        return Promise.resolve("captured");
      }),
    };
    rotator.startTranscriptRotation(nodeTranscriptFiles(), adapter, "timed@rig", path.join(tmpDir, "timed.log"),
      { lines: 1000, pollIntervalMs: 60_000 }, nodeLoopYield, transcriptTestClock, undefined,
      { pid: 4321, now: () => 1_000 }, { nowMs: () => elapsedMs });
    await new Promise((resolve) => setImmediate(resolve));
    expect(rotator.getCaptureStats().captureDurationMs).toBe(40);
  });

  it("uses the supplied time for capture cadence and unchanged-content freshness", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    let clock = 1_000;
    let elapsedMs = 0;
    const readAllSessionWindowActivity = vi.fn(() => Promise.resolve(new Map([["fixed@rig", 7]])));
    const adapter = { ...makeFakeAdapter("unchanged"), readAllSessionWindowActivity };
    const output = path.join(tmpDir, "rig", "cadence.log");
    rotator.startTranscriptRotation(nodeTranscriptFiles(), adapter, "fixed@rig", output,
      { lines: 1000, pollIntervalMs: 100 }, nodeLoopYield, transcriptTestClock, undefined, { pid: 4321, now: () => clock }, { nowMs: () => elapsedMs });
    await new Promise((resolve) => setImmediate(resolve));
    expect(adapter.capturePaneContent).toHaveBeenCalledTimes(1);
    expect(rotator.getLastCaptureAt("fixed@rig")).toBe(1_000);

    await vi.advanceTimersByTimeAsync(100);
    expect(adapter.capturePaneContent).toHaveBeenCalledTimes(1);
    expect(readAllSessionWindowActivity).toHaveBeenCalledTimes(1);
    elapsedMs = 100;
    clock = 1_100;
    await vi.advanceTimersByTimeAsync(100);
    expect(adapter.capturePaneContent).toHaveBeenCalledTimes(2);
    expect(readAllSessionWindowActivity).toHaveBeenCalledTimes(2);
    expect(rotator.getLastCaptureAt("fixed@rig")).toBe(1_100);
    clock = 1_200;
    await vi.advanceTimersByTimeAsync(100);
    expect(adapter.capturePaneContent).toHaveBeenCalledTimes(2);
    clock = 1_300;
    await vi.advanceTimersByTimeAsync(100);
    expect(adapter.capturePaneContent).toHaveBeenCalledTimes(3);
    expect(rotator.getLastCaptureAt("fixed@rig")).toBe(1_300);
  });

  it("uses the supplied process and time for a successful capture", async () => {
    const files = nodeTranscriptFiles();
    const write = vi.spyOn(files, "write");
    const output = path.join(tmpDir, "rig", "session.log");
    rotator.startTranscriptRotation(files, makeFakeAdapter("capture"), "fixed@rig", output,
      { lines: 1000, pollIntervalMs: 60_000 }, nodeLoopYield, transcriptTestClock, undefined, { pid: 4321, now: () => 1000 }, c5MonotonicClock);
    await new Promise((resolve) => setImmediate(resolve));
    expect(write).toHaveBeenCalledWith(`${output}.tmp.4321`, "capture", 0o600);
    expect(rotator.getLastCaptureAt("fixed@rig")).toBe(1000);
    rotator.stop("fixed@rig");
  });

  it("calls tmuxAdapter.capturePaneContent with sessionName + lines on first tick", async () => {
    const adapter = makeFakeAdapter("hello\nworld\n");
    const outputPath = path.join(tmpDir, "rig", "session.log");
    rotator.startTranscriptRotation(
      nodeTranscriptFiles(),
      adapter,
      "session@rig",
      outputPath,
      { lines: 500, pollIntervalMs: 60_000 },
      nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() },
     c5MonotonicClock);
    // First tick is async; allow microtasks to flush.
    await new Promise((r) => setImmediate(r));
    expect(adapter.capturePaneContent).toHaveBeenCalledWith("session@rig", 500, { joinWrappedLines: true });
    rotator.stop("session@rig");
  });

  it("writes the captured content to the output path atomically", async () => {
    const adapter = makeFakeAdapter("line1\nline2\nline3\n");
    const outputPath = path.join(tmpDir, "rig", "session.log");
    rotator.startTranscriptRotation(
      nodeTranscriptFiles(),
      adapter,
      "session@rig",
      outputPath,
      { lines: 1000, pollIntervalMs: 60_000 },
      nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() },
     c5MonotonicClock);
    await new Promise((r) => setImmediate(r));
    expect(fs.existsSync(outputPath)).toBe(true);
    expect(fs.readFileSync(outputPath, "utf8")).toBe("line1\nline2\nline3\n");
    // Partial-write tmp file must NOT remain after rename.
    const dirEntries = fs.readdirSync(path.dirname(outputPath));
    expect(dirEntries.filter((e) => e.includes(".tmp."))).toEqual([]);
    rotator.stop("session@rig");
  });

  it("overwrites the file each tick rather than appending (bounded size)", async () => {
    const adapter = makeFakeAdapter("first-tick");
    const outputPath = path.join(tmpDir, "rig", "session.log");
    rotator.startTranscriptRotation(
      nodeTranscriptFiles(),
      adapter,
      "session@rig",
      outputPath,
      { lines: 1000, pollIntervalMs: 60_000 },
      nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() },
     c5MonotonicClock);
    await new Promise((r) => setImmediate(r));
    // Swap the adapter return value and trigger a fresh start (idempotent
    // replace). The rewrite path must replace, not append.
    adapter.capturePaneContent.mockResolvedValueOnce("second-tick");
    rotator.startTranscriptRotation(
      nodeTranscriptFiles(),
      adapter,
      "session@rig",
      outputPath,
      { lines: 1000, pollIntervalMs: 60_000 },
      nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() },
     c5MonotonicClock);
    await new Promise((r) => setImmediate(r));
    // File holds the second tick's content only — no concatenation of
    // first + second.
    expect(fs.readFileSync(outputPath, "utf8")).toBe("second-tick");
    rotator.stop("session@rig");
  });

  it("silently skips the write when capturePaneContent returns null", async () => {
    const adapter = makeFakeAdapter(null);
    const outputPath = path.join(tmpDir, "rig", "session.log");
    rotator.startTranscriptRotation(
      nodeTranscriptFiles(),
      adapter,
      "session@rig",
      outputPath,
      { lines: 1000, pollIntervalMs: 60_000 },
      nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() },
     c5MonotonicClock);
    await new Promise((r) => setImmediate(r));
    expect(fs.existsSync(outputPath)).toBe(false);
    rotator.stop("session@rig");
  });
});

describe("startTranscriptRotation — unchanged-content write suppression (hotfix qitem-20260822222746-3a64ae43)", () => {
  // The 2s-cadence tick rewrote the transcript file unconditionally on every
  // tick; across hundreds of live seats macOS amplifies each rename through
  // fseventsd into a host CPU/RSS storm. Two byte-identical captures must
  // perform NO second temp-write/rename. Observed via inode stability: the
  // atomic rename replaces the file's inode, so an unchanged inode proves no
  // rewrite occurred — no fs mocking required.
  it("does NOT temp-write/rename when two successive captures are byte-identical (inode stable)", async () => {
    const adapter = makeFakeAdapter("stable-1\nstable-2\n");
    const outputPath = path.join(tmpDir, "rig", "session.log");

    rotator.startTranscriptRotation(
      nodeTranscriptFiles(),
      adapter,
      "session@rig",
      outputPath,
      { lines: 1000, pollIntervalMs: 60_000 },
      nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() },
     c5MonotonicClock);
    await new Promise((r) => setImmediate(r));
    expect(fs.readFileSync(outputPath, "utf8")).toBe("stable-1\nstable-2\n");
    const inoAfterFirst = fs.statSync(outputPath).ino;

    // Second immediate tick captures identical content (idempotent replace).
    rotator.startTranscriptRotation(
      nodeTranscriptFiles(),
      adapter,
      "session@rig",
      outputPath,
      { lines: 1000, pollIntervalMs: 60_000 },
      nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() },
     c5MonotonicClock);
    await new Promise((r) => setImmediate(r));

    // Bounded output preserved ...
    expect(fs.readFileSync(outputPath, "utf8")).toBe("stable-1\nstable-2\n");
    // ... and NO second temp-write/rename occurred (inode unchanged, no tmp litter).
    expect(fs.statSync(outputPath).ino).toBe(inoAfterFirst);
    expect(
      fs.readdirSync(path.dirname(outputPath)).filter((e) => e.includes(".tmp.")),
    ).toEqual([]);

    rotator.stop("session@rig");
  });

  it("STILL rewrites when the capture content genuinely changes (no over-suppression)", async () => {
    const adapter = makeFakeAdapter("first\n");
    const outputPath = path.join(tmpDir, "rig", "session.log");
    rotator.startTranscriptRotation(
      nodeTranscriptFiles(),
      adapter,
      "session@rig",
      outputPath,
      { lines: 1000, pollIntervalMs: 60_000 },
      nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() },
     c5MonotonicClock);
    await new Promise((r) => setImmediate(r));
    const inoAfterFirst = fs.statSync(outputPath).ino;

    adapter.capturePaneContent.mockResolvedValue("second\n");
    rotator.startTranscriptRotation(
      nodeTranscriptFiles(),
      adapter,
      "session@rig",
      outputPath,
      { lines: 1000, pollIntervalMs: 60_000 },
      nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() },
     c5MonotonicClock);
    await new Promise((r) => setImmediate(r));

    expect(fs.readFileSync(outputPath, "utf8")).toBe("second\n");
    expect(fs.statSync(outputPath).ino).not.toBe(inoAfterFirst);
    rotator.stop("session@rig");
  });

  it("preserves the SESSION BOUNDARY header while suppressing an unchanged rewrite", async () => {
    const adapter = makeFakeAdapter("scrollback-A\n");
    const outputPath = path.join(tmpDir, "rig", "session.log");
    // Restore orchestrator seeds a boundary line before launch.
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, "--- SESSION BOUNDARY: 2026-08-22 restore\n");

    rotator.startTranscriptRotation(
      nodeTranscriptFiles(),
      adapter,
      "session@rig",
      outputPath,
      { lines: 1000, pollIntervalMs: 60_000 },
      nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() },
     c5MonotonicClock);
    await new Promise((r) => setImmediate(r));
    expect(fs.readFileSync(outputPath, "utf8")).toBe(
      "--- SESSION BOUNDARY: 2026-08-22 restore\nscrollback-A\n",
    );
    const inoAfterFirst = fs.statSync(outputPath).ino;

    // Identical second tick: boundary + body byte-identical → suppressed.
    rotator.startTranscriptRotation(
      nodeTranscriptFiles(),
      adapter,
      "session@rig",
      outputPath,
      { lines: 1000, pollIntervalMs: 60_000 },
      nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() },
     c5MonotonicClock);
    await new Promise((r) => setImmediate(r));
    expect(fs.readFileSync(outputPath, "utf8")).toBe(
      "--- SESSION BOUNDARY: 2026-08-22 restore\nscrollback-A\n",
    );
    expect(fs.statSync(outputPath).ino).toBe(inoAfterFirst);
    rotator.stop("session@rig");
  });
});

describe("startTranscriptRotation — timer lifecycle", () => {
  it("registers exactly one active timer per session and replaces on second start", () => {
    const adapter = makeFakeAdapter();
    const outputPath = path.join(tmpDir, "rig", "session.log");
    expect(rotator.getActiveCount()).toBe(0);
    rotator.startTranscriptRotation(
      nodeTranscriptFiles(),
      adapter,
      "session@rig",
      outputPath,
      { lines: 1000, pollIntervalMs: 60_000 },
      nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() },
     c5MonotonicClock);
    expect(rotator.getActiveCount()).toBe(1);
    rotator.startTranscriptRotation(
      nodeTranscriptFiles(),
      adapter,
      "session@rig",
      outputPath,
      { lines: 1000, pollIntervalMs: 60_000 },
      nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() },
     c5MonotonicClock);
    expect(rotator.getActiveCount()).toBe(1);
    rotator.stop("session@rig");
    expect(rotator.getActiveCount()).toBe(0);
  });

  it("stopTranscriptRotation is a safe no-op when no timer is registered", () => {
    expect(rotator.getActiveCount()).toBe(0);
    rotator.stop("never-started@rig");
    expect(rotator.getActiveCount()).toBe(0);
  });

  it("tracks separate timers for separate sessions", () => {
    const adapter = makeFakeAdapter();
    rotator.startTranscriptRotation(
      nodeTranscriptFiles(),
      adapter,
      "a@rig",
      path.join(tmpDir, "a.log"),
      { lines: 1000, pollIntervalMs: 60_000 },
      nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() },
     c5MonotonicClock);
    rotator.startTranscriptRotation(
      nodeTranscriptFiles(),
      adapter,
      "b@rig",
      path.join(tmpDir, "b.log"),
      { lines: 1000, pollIntervalMs: 60_000 },
      nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() },
     c5MonotonicClock);
    expect(rotator.getActiveCount()).toBe(2);
    rotator.stop("a@rig");
    expect(rotator.getActiveCount()).toBe(1);
    rotator.stop("b@rig");
    expect(rotator.getActiveCount()).toBe(0);
  });
});

describe("getTranscriptRotationOptionsFromEnv — env override + defaults", () => {
  it("returns the documented defaults when no env vars are set", () => {
    const opts = rotator.getOptionsFromEnv(openSettingsStore(), c5MonotonicClock);
    expect(opts.lines).toBe(DEFAULT_TRANSCRIPT_LINES);
    expect(opts.pollIntervalMs).toBe(DEFAULT_TRANSCRIPT_POLL_INTERVAL_MS);
    expect(opts.lines).toBe(1000);
    expect(opts.pollIntervalMs).toBe(2000);
  });

  it("honors OPENRIG_TRANSCRIPTS_LINES + OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS overrides", () => {
    process.env["OPENRIG_TRANSCRIPTS_LINES"] = "500";
    process.env["OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS"] = "5";
    const opts = rotator.getOptionsFromEnv(openSettingsStore(), c5MonotonicClock);
    expect(opts.lines).toBe(500);
    expect(opts.pollIntervalMs).toBe(5000);
  });

  it("rejects non-positive / non-numeric values and uses defaults", () => {
    process.env["OPENRIG_TRANSCRIPTS_LINES"] = "0";
    process.env["OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS"] = "not-a-number";
    const opts = rotator.getOptionsFromEnv(openSettingsStore(), c5MonotonicClock);
    expect(opts.lines).toBe(DEFAULT_TRANSCRIPT_LINES);
    expect(opts.pollIntervalMs).toBe(DEFAULT_TRANSCRIPT_POLL_INTERVAL_MS);
  });
});

describe("startTranscriptRotation — generation guard (r2 HIGH-2: in-flight tick after stop)", () => {
  it("does NOT resurrect liveness or write when a tick is in-flight during stop", async () => {
    let resolveCapture!: (v: string) => void;
    const deferred: Promise<string> = new Promise((res) => {
      resolveCapture = res;
    });
    const adapter = { capturePaneContent: vi.fn(() => deferred) };
    const outputPath = path.join(tmpDir, "rig", "session.log");

    rotator.startTranscriptRotation(
      nodeTranscriptFiles(),
      adapter,
      "s@rig",
      outputPath,
      { lines: 1000, pollIntervalMs: 60_000 },
      nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() },
     c5MonotonicClock);
    // The immediate first tick is now awaiting the deferred capture.
    rotator.stop("s@rig"); // invalidates the generation
    resolveCapture("late-content\n"); // capture resolves AFTER stop
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    expect(rotator.getLastCaptureAt("s@rig")).toBeUndefined(); // no resurrection
    expect(fs.existsSync(outputPath)).toBe(false); // no write after stop
  });

  it("a replaced start waits for the old capture to settle and never publishes its stale bytes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    let release!: (v: string) => void;
    const firstCapture: Promise<string> = new Promise((resolve) => { release = resolve; });
    const adapterA = { capturePaneContent: vi.fn(() => firstCapture) };
    const adapterB = makeFakeAdapter("new-gen\n");
    const outputPath = path.join(tmpDir, "s.log");
    const opts = { lines: 1000, pollIntervalMs: 100 };
    rotator.startTranscriptRotation(nodeTranscriptFiles(), adapterA, "s@rig", outputPath, opts, nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() }, c5MonotonicClock);
    rotator.startTranscriptRotation(nodeTranscriptFiles(), adapterB, "s@rig", outputPath, opts, nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() }, c5MonotonicClock);
    try {
      await vi.advanceTimersByTimeAsync(1000);
      expect(adapterA.capturePaneContent).toHaveBeenCalledTimes(1);
      expect(adapterB.capturePaneContent).not.toHaveBeenCalled();
      expect(rotator.getLastCaptureAt("s@rig")).toBeUndefined();
      expect(fs.existsSync(outputPath)).toBe(false);
      release("old-gen\n");
      await new Promise((resolve) => setImmediate(resolve));
      expect(rotator.getLastCaptureAt("s@rig")).toBeUndefined();
      expect(fs.existsSync(outputPath)).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(adapterB.capturePaneContent).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(outputPath, "utf8")).toBe("new-gen\n");
      expect(rotator.getLastCaptureAt("s@rig")).toBe(Date.now());
    } finally {
      rotator.stop("s@rig"); release("old-gen\n");
      await new Promise((resolve) => setImmediate(resolve));
    }
  });
});

describe("startTranscriptRotation — bounded polling", () => {
  it("holds at most one capture per delayed session without blocking another session", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    let release!: () => void;
    const gate: Promise<void> = new Promise((resolve) => { release = resolve; });
    const adapter = { capturePaneContent: vi.fn(async (session: string) => {
      if (session !== "fast@rig") await gate;
      return session;
    }) };
    const opts = { lines: 1000, pollIntervalMs: 100 };
    for (const session of ["a@rig", "b@rig", "fast@rig"]) {
      rotator.startTranscriptRotation(nodeTranscriptFiles(), adapter, session, path.join(tmpDir, session), opts, nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() }, c5MonotonicClock);
    }
    try {
      await vi.advanceTimersByTimeAsync(2000);
      for (const session of ["a@rig", "b@rig"]) {
        expect(adapter.capturePaneContent.mock.calls.filter(([s]) => s === session)).toHaveLength(1);
        expect(rotator.getLastCaptureAt(session)).toBeUndefined();
      }
      expect(adapter.capturePaneContent.mock.calls.filter(([s]) => s === "fast@rig")).toHaveLength(21);
      release();
      await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(100);
      for (const session of ["a@rig", "b@rig"]) {
        expect(adapter.capturePaneContent.mock.calls.filter(([s]) => s === session)).toHaveLength(2);
        expect(fs.readFileSync(path.join(tmpDir, session), "utf8")).toBe(session);
      }
    } finally {
      rotator.stopAll(); release();
      await new Promise((resolve) => setImmediate(resolve));
    }
  });

  it("does not advance freshness on capture or persistence failure; later unchanged success stays fresh", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const adapter = makeFakeAdapter("first");
    const outputPath = path.join(tmpDir, "s.log");
    const tmpPath = `${outputPath}.tmp.${String(process.pid)}`;
    fs.writeFileSync(outputPath, "--- SESSION BOUNDARY: test\n");
    rotator.startTranscriptRotation(nodeTranscriptFiles(), adapter, "s@rig", outputPath, { lines: 1000, pollIntervalMs: 100 }, nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() }, c5MonotonicClock);
    await new Promise((resolve) => setImmediate(resolve));
    const firstFreshness = rotator.getLastCaptureAt("s@rig");
    expect(firstFreshness).toBe(Date.now());
    adapter.capturePaneContent.mockRejectedValueOnce(new Error("capture failed"));
    await vi.advanceTimersByTimeAsync(100);
    expect(rotator.getLastCaptureAt("s@rig")).toBe(firstFreshness);
    adapter.capturePaneContent.mockResolvedValueOnce(null);
    await vi.advanceTimersByTimeAsync(100);
    expect(rotator.getLastCaptureAt("s@rig")).toBe(firstFreshness);
    // A directory at the temp-file path forces actual persistence to fail.
    fs.mkdirSync(tmpPath);
    adapter.capturePaneContent.mockResolvedValue("second");
    await vi.advanceTimersByTimeAsync(100);
    expect(rotator.getLastCaptureAt("s@rig")).toBe(firstFreshness);
    expect(fs.readFileSync(outputPath, "utf8")).toBe("--- SESSION BOUNDARY: test\nfirst");
    fs.rmdirSync(tmpPath);
    await vi.advanceTimersByTimeAsync(100);
    expect(rotator.getLastCaptureAt("s@rig")).toBe(Date.now());
    expect(fs.readFileSync(outputPath, "utf8")).toBe("--- SESSION BOUNDARY: test\nsecond");
    const inode = fs.statSync(outputPath).ino;
    await vi.advanceTimersByTimeAsync(100);
    expect(rotator.getLastCaptureAt("s@rig")).toBe(Date.now());
    expect(fs.statSync(outputPath).ino).toBe(inode);
  });
});

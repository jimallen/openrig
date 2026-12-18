import { nodeProcessIdentity } from "../src/adapters/node-process-identity.js";
import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { c5FakeTimerMonotonicClock } from "./helpers/c5-real-clocks.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { TranscriptRotator } from "../src/domain/transcript-rotation.js";
import { nodeTimerPort } from "../src/adapters/node-timer.js";
import { nodeTranscriptFiles } from "../src/adapters/node-transcript-files.js";
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { must } from "./helpers/must.js";

let root: string;
let rotator: TranscriptRotator;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "adaptive-capture-")); rotator = new TranscriptRotator({ timers: nodeTimerPort }); vi.useFakeTimers(); });
afterEach(async () => { rotator.stopAll(); await vi.advanceTimersByTimeAsync(2000); vi.useRealTimers(); fs.rmSync(root, { recursive: true, force: true }); });

function fixture() {
  let hint = 1;
  let text = "first\n";
  const adapter = {
    capturePaneContent: vi.fn((): Promise<string | null> => Promise.resolve(text)),
    readAllSessionWindowActivity: vi.fn(() => Promise.resolve(new Map([["seat", hint], ["other", hint]]))),
  };
  return { adapter, activity: (value: number, content: string) => { hint = value; text = content; } };
}

function start(adapter: object, session = "seat", resolve?: () => { lines: number; pollIntervalMs: number }) {
  const file = path.join(root, session);
  rotator.startTranscriptRotation(nodeTranscriptFiles(), adapter as TmuxAdapter, session, file, { lines: 1000, pollIntervalMs: 2000 }, nodeLoopYield, transcriptTestClock, resolve, { pid: process.pid, now: () => Date.now() }, c5FakeTimerMonotonicClock);
  return file;
}

describe("adaptive capture", () => {
  it("backs off unchanged output, shares hints across seats, and reconciles without a changed hint", async () => {
    const { adapter, activity } = fixture();
    const options = () => ({ lines: 1000, pollIntervalMs: 2000 });
    const file = start(adapter, "seat", options); start(adapter, "other", options);
    await vi.advanceTimersByTimeAsync(16_000);
    // Idle captures at 0, 2, 5, 8, 11 and 14s fit the freshness budget.
    expect(adapter.capturePaneContent).toHaveBeenCalledTimes(12);
    expect(adapter.readAllSessionWindowActivity).toHaveBeenCalledTimes(17);
    expect(rotator.getCaptureStats().idleSeats).toBe(2);
    expect(Date.now() - must(rotator.getLastCaptureAt("seat"))).toBe(2000);
    activity(1, "same-second output not reflected by the hint\n");
    await vi.advanceTimersByTimeAsync(6000);
    expect(fs.readFileSync(file, "utf8")).toBe("same-second output not reflected by the hint\n");
  });

  it("returns to active cadence on an activity hint and preserves boundary headers", async () => {
    const { adapter, activity } = fixture();
    const file = path.join(root, "seat");
    fs.writeFileSync(file, "--- SESSION BOUNDARY: fixture\nfirst\n");
    start(adapter);
    await vi.advanceTimersByTimeAsync(8000);
    activity(2, "burst αβ\nlast line\n");
    await vi.advanceTimersByTimeAsync(2000);
    expect(fs.readFileSync(file, "utf8")).toBe("--- SESSION BOUNDARY: fixture\nburst αβ\nlast line\n");
    expect(rotator.getCaptureStats().idleSeats).toBe(0);
  });

  it("does not infer idle when hints are missing or unavailable", async () => {
    const { adapter } = fixture();
    adapter.readAllSessionWindowActivity.mockResolvedValue(new Map());
    start(adapter);
    await vi.advanceTimersByTimeAsync(8000);
    expect(adapter.capturePaneContent).toHaveBeenCalledTimes(5);
    expect(rotator.getCaptureStats().idleSeats).toBe(0);
  });

  it("restores configured cadence when an established idle hint becomes unavailable", async () => {
    const { adapter } = fixture();
    start(adapter, "seat", () => ({ lines: 1000, pollIntervalMs: 2000 }));
    await vi.advanceTimersByTimeAsync(6000);
    const captures = adapter.capturePaneContent.mock.calls.length;
    adapter.readAllSessionWindowActivity.mockResolvedValue(new Map());
    await vi.advanceTimersByTimeAsync(1000);
    expect(adapter.capturePaneContent).toHaveBeenCalledTimes(captures + 1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(adapter.capturePaneContent).toHaveBeenCalledTimes(captures + 1);
    expect(rotator.getCaptureStats().idleSeats).toBe(0);
  });

  it("falls back to full captures without overlapping probes while a shared hint read is stalled", async () => {
    const { adapter } = fixture();
    let release!: (value: Map<string, number>) => void;
    adapter.readAllSessionWindowActivity.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    start(adapter); start(adapter, "other");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(adapter.readAllSessionWindowActivity).toHaveBeenCalledTimes(1);
    // Both seats keep capturing at configured cadence after the 1s hint deadline.
    expect(adapter.capturePaneContent).toHaveBeenCalledTimes(12);
    expect(rotator.getCaptureStats().idleSeats).toBe(0);
    release(new Map([["seat", 1], ["other", 1]]));
    await vi.advanceTimersByTimeAsync(2000);
    expect(adapter.readAllSessionWindowActivity).toHaveBeenCalledTimes(2);
    expect(adapter.capturePaneContent).toHaveBeenCalledTimes(14);
  });

  it("applies live intervals and line counts while keeping pending captures exclusive", async () => {
    const { adapter } = fixture();
    let options = { lines: 1000, pollIntervalMs: 2000 };
    start(adapter, "seat", () => options);
    await vi.advanceTimersByTimeAsync(6000);
    options = { lines: 40, pollIntervalMs: 1000 };
    await vi.advanceTimersByTimeAsync(1000);
    expect(adapter.capturePaneContent).toHaveBeenLastCalledWith("seat", 40, { joinWrappedLines: true });
    expect(rotator.getCaptureStats().activeIntervalMs).toBe(1000);
    let release!: (value: string) => void;
    adapter.capturePaneContent.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await vi.advanceTimersByTimeAsync(2000);
    const count = adapter.capturePaneContent.mock.calls.length;
    options = { lines: 20, pollIntervalMs: 2000 };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(adapter.capturePaneContent).toHaveBeenCalledTimes(count);
    release("last\n");
    await vi.advanceTimersByTimeAsync(2000);
    expect(adapter.capturePaneContent).toHaveBeenLastCalledWith("seat", 20, { joinWrappedLines: true });
  });

  it("keeps the idle ceiling below transcript staleness with slow activity hints", async () => {
    const { adapter } = fixture();
    adapter.readAllSessionWindowActivity.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 900));
      return new Map([["seat", 1]]);
    });
    adapter.capturePaneContent.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1300));
      return "unchanged\n";
    });
    start(adapter, "seat", () => ({ lines: 1000, pollIntervalMs: 2000 }));
    await vi.advanceTimersByTimeAsync(8000);
    expect(rotator.getCaptureStats().idleSeats).toBe(1);
    expect(rotator.getCaptureStats().maxIdleIntervalMs).toBe(3000);
    // Includes tick spacing, a slow hint and capture, after backoff reaches its ceiling.
    for (let n = 0; n < 250; n++) {
      await vi.advanceTimersByTimeAsync(100);
      expect(Date.now() - must(rotator.getLastCaptureAt("seat"))).toBeLessThan(10_000);
    }
  });

  it("keeps actual ingest health fresh when one ordinary idle capture takes 4.2s", async () => {
    const { adapter } = fixture();
    let calls = 0;
    adapter.capturePaneContent.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, ++calls === 5 ? 4200 : 10));
      return "unchanged\n";
    });
    const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5FakeTimerMonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: root, rotator });
    const file = store.getTranscriptPath("rig", "seat");
    rotator.startTranscriptRotation(nodeTranscriptFiles(), stubOf<TmuxAdapter>(adapter), "seat", file, { lines: 1000, pollIntervalMs: 2000 }, nodeLoopYield, transcriptTestClock, () => ({ lines: 1000, pollIntervalMs: 2000 }), { pid: process.pid, now: () => Date.now() }, c5FakeTimerMonotonicClock);
    await vi.advanceTimersByTimeAsync(8000);
    for (let n = 0; n < 300; n++) {
      await vi.advanceTimersByTimeAsync(100);
      expect(store.getIngestHealth("rig", "seat")).toMatchObject({ state: "live", reason: "capture_fresh" });
    }
  });

  it("does not refresh or overlap a capture that outlives its deadline", async () => {
    const { adapter } = fixture();
    start(adapter, "seat", () => ({ lines: 1000, pollIntervalMs: 2000 }));
    await vi.advanceTimersByTimeAsync(0);
    const first = rotator.getLastCaptureAt("seat");
    let release!: (value: string) => void;
    adapter.capturePaneContent.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await vi.advanceTimersByTimeAsync(2000);
    const count = adapter.capturePaneContent.mock.calls.length;
    try {
      await vi.advanceTimersByTimeAsync(12_000);
      expect(rotator.getLastCaptureAt("seat")).toBe(first);
      expect(adapter.capturePaneContent).toHaveBeenCalledTimes(count);
      expect(rotator.getCaptureStats().failures).toBe(1);
    } finally {
      release("late output must not persist\n");
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(fs.readFileSync(path.join(root, "seat"), "utf8")).toBe("first\n");
    expect(rotator.getLastCaptureAt("seat")).toBe(first);
    await vi.advanceTimersByTimeAsync(1000);
    expect(adapter.capturePaneContent.mock.calls.length).toBeGreaterThan(count);
    expect(rotator.getLastCaptureAt("seat")).toBeGreaterThan(must(first));
  });

  it("retains active tick cadence despite nonzero capture duration and a normal stop", async () => {
    const { adapter, activity } = fixture();
    adapter.readAllSessionWindowActivity.mockImplementation(() => Promise.resolve(new Map([["seat", Date.now()]])));
    const starts: number[] = [];
    const began = Date.now();
    adapter.capturePaneContent.mockImplementation(async () => {
      starts.push(Date.now() - began);
      const content = must(starts.at(-1)) >= 3100 ? "last output\n" : "first\n";
      await new Promise((resolve) => setTimeout(resolve, 100));
      return content;
    });
    const file = start(adapter, "seat", () => ({ lines: 1000, pollIntervalMs: 2000 }));
    await vi.advanceTimersByTimeAsync(3100);
    activity(2, "last output\n");
    await vi.advanceTimersByTimeAsync(1100);
    rotator.stopAll();
    expect(starts).toEqual([0, 2000, 4000]);
    expect(fs.readFileSync(file, "utf8")).toBe("last output\n");
  });

  it("reports UTF8 byte cost and failures without manufacturing capture freshness", async () => {
    const { adapter, activity } = fixture(); activity(1, "α\n");
    start(adapter); await vi.advanceTimersByTimeAsync(0);
    const first = rotator.getLastCaptureAt("seat");
    adapter.capturePaneContent.mockResolvedValueOnce(null);
    await vi.advanceTimersByTimeAsync(2000);
    expect(rotator.getLastCaptureAt("seat")).toBe(first);
    expect(rotator.getCaptureStats()).toMatchObject({ captures: 2, failures: 1, capturedBytes: 3 });
  });
});

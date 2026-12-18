import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { c5MonotonicClock } from "./helpers/c5-real-clocks.js";
// workspaces-o9o.28 review (1): every capture transcript rotation makes asks for soft-wrapped rows joined, including the one
// a real tmux cannot easily drive: a session the batch's listing lacked is read on its own from then on (the unlisted
// path). The real-tmux rows (transcript-rotation-soft-wrap.real.test.ts) cover the batch, a single session and a host
// that cannot batch; this row drives the unlisted path through a fake host and records what each call asked for.
import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CAPTURE_BATCH, type PaneCapture } from "../src/domain/seat-terminal.js";
import { TranscriptRotator, type TranscriptHost } from "../src/domain/transcript-rotation.js";
import { nodeTimerPort } from "../src/adapters/node-timer.js";
import { nodeTranscriptFiles } from "../src/adapters/node-transcript-files.js";
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";

const rotator = new TranscriptRotator({ timers: nodeTimerPort });

const waitFor = async (cond: () => boolean) => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
};

// workspaces-pocg.2 (2c): CAPTURE_BATCH is the domain's number now (domain/seat-terminal.ts). Rotation reads at most that many sessions in one
// chained capture; a session left over from a full chunk reads on its own.
describe("transcript rotation: one batch reads at most CAPTURE_BATCH sessions", () => {
  afterEach(() => { rotator.stopAll(); });

  it("CAPTURE_BATCH + 1 sessions in one tick: one full batch, and the odd one out read alone", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocg2-batch-"));
    const batchSizes: number[] = [];
    const single: string[] = [];
    const host: TranscriptHost = {
      capturePaneContent: (name) => { single.push(name); return Promise.resolve("pane text\n"); },
      capturePanesContent: (targets) => {
        batchSizes.push(targets.length);
        return Promise.resolve(new Map<string, PaneCapture>(targets.map((t) => [t, { text: "pane text\n", capturedAt: new Date() }])));
      },
      readsInCaptureBatch: () => true,
    };
    try {
      const opts = { lines: 50, pollIntervalMs: 60_000 }; // one tick each: the first
      for (let i = 0; i < CAPTURE_BATCH + 1; i += 1) rotator.startTranscriptRotation(nodeTranscriptFiles(), host, `pocg2-b${String(i)}`, path.join(dir, `b${String(i)}.log`), opts, nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() }, c5MonotonicClock);
      await waitFor(() => batchSizes.length >= 1 && single.length >= 1);
      expect(CAPTURE_BATCH).toBe(24);
      expect(batchSizes).toEqual([CAPTURE_BATCH]);
      expect(single).toHaveLength(1);
    } finally {
      rotator.stopAll();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("transcript rotation: the unlisted per-target read joins wrapped rows too", () => {
  afterEach(() => { rotator.stopAll(); });

  it("a session the batch marked missing is read alone next time, with joinWrappedLines", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "o9o28-join-"));
    const batched: ({ joinWrappedLines?: boolean } | undefined)[] = [];
    const single: { name: string; opts: { joinWrappedLines?: boolean } | undefined }[] = [];
    const host: TranscriptHost = {
      capturePaneContent: (name, _lines, opts) => { single.push({ name, opts }); return Promise.resolve("pane text\n"); },
      capturePanesContent: (targets, _lines, _now, opts) => {
        batched.push(opts);
        return Promise.resolve(new Map<string, PaneCapture>(targets.map((t) => [t, { text: null, capturedAt: new Date(), missing: true }])));
      },
      readsInCaptureBatch: () => true,
    };
    try {
      // A short cadence and no stop: stopping a rotation clears its unlisted mark (stopTranscriptRotation), so only the
      // NEXT tick of a rotation still running takes the unlisted path.
      const opts = { lines: 50, pollIntervalMs: 20 };
      // Two sessions in one tick share a batch, which marks both missing.
      rotator.startTranscriptRotation(nodeTranscriptFiles(), host, "o9o28-x", path.join(dir, "x.log"), opts, nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() }, c5MonotonicClock);
      rotator.startTranscriptRotation(nodeTranscriptFiles(), host, "o9o28-y", path.join(dir, "y.log"), opts, nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() }, c5MonotonicClock);
      await waitFor(() => batched.length >= 1);
      expect(single).toEqual([]);

      // Their next ticks read each one alone: the unlisted path, not the batch's own per-target read.
      await waitFor(() => new Set(single.map((c) => c.name)).size === 2);
      expect(batched[0]).toEqual({ joinWrappedLines: true });
      expect(new Set(single.map((c) => c.name))).toEqual(new Set(["o9o28-x", "o9o28-y"]));
      for (const call of single) expect(call.opts, call.name).toEqual({ joinWrappedLines: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// workspaces-43k2.55 (F423): which targets a batch can read is the host's answer (readsInCaptureBatch), not the domain's
// reading of a target's grammar. The domain asks per target and reads alone every target the host says it cannot batch.
describe("transcript rotation asks the host which targets a batch can read", () => {
  afterEach(() => { rotator.stopAll(); });

  it("a target the host answers false for is read alone; the rest share the batch", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "43k2-55-batch-"));
    const batched: string[][] = [];
    const single: string[] = [];
    const asked: string[] = [];
    const host: TranscriptHost = {
      capturePaneContent: (name) => { single.push(name); return Promise.resolve("pane text\n"); },
      capturePanesContent: (targets) => {
        batched.push([...targets]);
        return Promise.resolve(new Map<string, PaneCapture>(targets.map((t) => [t, { text: "pane text\n", capturedAt: new Date() }])));
      },
      readsInCaptureBatch: (target) => { asked.push(target); return target !== "43k2-55-alone"; },
    };
    try {
      const opts = { lines: 50, pollIntervalMs: 60_000 };
      for (const name of ["43k2-55-a", "43k2-55-alone", "43k2-55-b"]) rotator.startTranscriptRotation(nodeTranscriptFiles(), host, name, path.join(dir, `${name}.log`), opts, nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() }, c5MonotonicClock);
      await waitFor(() => batched.length >= 1 && single.length >= 1);
      expect(new Set(asked)).toEqual(new Set(["43k2-55-a", "43k2-55-alone", "43k2-55-b"]));
      expect(single).toEqual(["43k2-55-alone"]);
      expect(batched.map((t) => [...t].sort())).toEqual([["43k2-55-a", "43k2-55-b"]]);
    } finally {
      rotator.stopAll();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

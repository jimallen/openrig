import { nodeProcessIdentity } from "../src/adapters/node-process-identity.js";
import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { c5MonotonicClock } from "./helpers/c5-real-clocks.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import { HcAdapter } from "../src/adapters/hc-adapter.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { HcClient } from "../src/adapters/hc-client.js";
import { hcTerminalName, SEAT_LABEL } from "../src/adapters/hc-host.js";
import { TranscriptRotator } from "../src/domain/transcript-rotation.js";
import { nodeTimerPort } from "../src/adapters/node-timer.js";
import { findHc, startHcScratch, type HcScratch } from "./helpers/hc-scratch.js";
import { nodeTranscriptFiles } from "../src/adapters/node-transcript-files.js";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The real client to the private core. It counts reads, notes when each began, and can hold chosen reads back (a slow capture). */
class ReadWatchingClient extends HcClient {
  starts: number[] = [];
  slowestMs = 0;
  /** Extra time to hold the nth read (1-based, over the client's life) before answering. */
  hold: (nth: number) => number = () => 0;
  override async call<T>(method: string, params: Record<string, unknown> = {}, options: { timeoutMs?: number } = {}): Promise<T> {
    if (method !== "terminal.read") return super.call<T>(method, params, options);
    this.starts.push(Date.now());
    const nth = this.starts.length;
    const began = performance.now();
    const result = await super.call<T>(method, params, options);
    this.slowestMs = Math.max(this.slowestMs, performance.now() - began);
    const held = this.hold(nth);
    if (held > 0) await wait(held);
    return result;
  }
}

describe.skipIf(!findHc())("hc transcript capture against a private core", () => {
  let scratch: HcScratch;
  let activeScratch: HcScratch | undefined;
  beforeAll(() => { activeScratch = startHcScratch(); scratch = activeScratch; }, 60_000);
  afterAll(() => { activeScratch?.cleanup(); });

  /** A seat that echoes what it is sent (`cat` on the terminal's tty), so a sent line shows twice: typed, then printed. */
  async function catSeat(name: string): Promise<void> {
    await scratch.client().call("terminal.run", {
      argv: ["cat"], name: hcTerminalName(name), labels: { [SEAT_LABEL]: name }, cwd: scratch.root, no_parent: true, no_notify: true, outlive_parent: true,
    });
  }
  const say = (name: string, text: string) => scratch.client().call("terminal.send", { terminal: hcTerminalName(name), text });
  const until = async (f: () => boolean, what: string) => {
    const bound = waitBound(30_000);
    while (!f()) {
      if (bound.expired()) throw waitTimedOut(`timed out waiting for ${what}`, bound);
      await wait(25);
    }
  };

  it("preserves the exact trailing buffer of the pane and recovers an idle pane on output", async () => {
    const root = mkdtempSync(join(tmpdir(), "capture-hc-"));
    const client = new ReadWatchingClient(scratch.socketPath);
    const adapter = new HcAdapter(client, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const rotator = new TranscriptRotator({ timers: nodeTimerPort });
    const file = join(root, "seat.log");
    try {
      await catSeat("seat-a");
      await say("seat-a", "seed αβ");
      await wait(100);
      rotator.startTranscriptRotation(nodeTranscriptFiles(), adapter, "seat-a", file, { lines: 1000, pollIntervalMs: 200 }, nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() }, c5MonotonicClock);
      // workspaces-cvt: the window scales with the measured load. The rotation never overlaps captures, so a read slower than the poll
      // (full-suite load) leaves fewer ticks in a fixed window: 9 of 10 was seen. Idle, it is the 2.4 s it names.
      const window = waitBound(2_400);
      while (client.starts.length < 10) {
        if (window.expired()) throw waitTimedOut(`timed out waiting for 10 reads at a 200 ms poll (${String(client.starts.length)} so far)`, window);
        await wait(50);
      }
      // hc has no activity clock (hc-identity.ts), so an idle pane gives no signal to back off on and the transcript keeps its full
      // cadence: a 200 ms poll reads at least 10 times in this window. tmux read fewer than 10 here, by backing off on an unchanged
      // `window_activity`. Whether hc should back off (observer, or hook state) is a product call; this pins what it does.
      expect(client.starts.length).toBeGreaterThanOrEqual(10);
      await say("seat-a", "new output γδ");
      const landedBound = waitBound(9_000);
      // The line lands twice: the tty echoes it as typed, then cat prints it after Enter. Wait for both, or a capture taken between
      // them leaves the transcript one line behind the pane.
      const landed = () => readFileSync(file, "utf8").split("new output γδ").length - 1 >= 2;
      while (!landed()) {
        if (landedBound.expired()) throw waitTimedOut("timed out waiting for the new output to land twice in the transcript", landedBound);
        await wait(50);
      }
      rotator.stop("seat-a");
      const expected = await adapter.capturePaneContent("seat-a", 1000);
      expect(readFileSync(file, "utf8")).toBe(expected);
      expect(expected).toContain("new output γδ");
      expect(expected).toContain("seed αβ");
    } finally {
      rotator.stopAll();
      await adapter.killSession("seat-a");
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000 * MAX_LOAD_SCALE);

  it("retains active output before a normal stop despite capture latency", async () => {
    const root = mkdtempSync(join(tmpdir(), "capture-cadence-hc-"));
    const client = new ReadWatchingClient(scratch.socketPath);
    // Exercise a nonzero capture duration, retaining the actual bytes.
    client.hold = () => 100;
    const adapter = new HcAdapter(client, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const rotator = new TranscriptRotator({ timers: nodeTimerPort });
    const file = join(root, "seat.log");
    const transcriptHas = (text: string) => { try { return readFileSync(file, "utf8").includes(text); } catch { return false; } };
    try {
      await catSeat("seat-b");
      rotator.startTranscriptRotation(nodeTranscriptFiles(), adapter, "seat-b", file, { lines: 1000, pollIntervalMs: 2000 }, nodeLoopYield, transcriptTestClock, () => ({ lines: 1000, pollIntervalMs: 2000 }), { pid: process.pid, now: () => Date.now() }, c5MonotonicClock);
      await until(() => client.starts.length > 0, "the first capture");
      await say("seat-b", "first activity");
      // Send the final output just after a capture has landed, so the next capture is a full cadence step away. A fixed schedule of
      // waits drifts on a loaded host until the send falls on the wrong side of a capture.
      await until(() => transcriptHas("first activity"), "a capture of the first activity");
      await say("seat-b", "final active output αβ");
      await until(() => transcriptHas("final active output αβ"), "the final output in the transcript");
      rotator.stop("seat-b");
      // The capture that landed it is the latest to have started. Starts are one 2000 ms cadence step apart, quantized to the 1000 ms
      // timer step; the capture's own latency must not stretch that. The allowance beyond the step is the slowest read this host took,
      // three times over.
      const [previousStart, landingStart] = client.starts.slice(-2) as [number, number];
      expect(landingStart - previousStart).toBeLessThanOrEqual(2000 + 1000 + 3 * (client.slowestMs + 100));
      expect(readFileSync(file, "utf8")).toContain("final active output αβ");
    } finally {
      rotator.stopAll();
      await adapter.killSession("seat-b");
      rmSync(root, { recursive: true, force: true });
    }
  }, 45_000 * MAX_LOAD_SCALE);

  it("keeps real idle transcript health fresh across a variable 4.2s capture", async () => {
    const root = mkdtempSync(join(tmpdir(), "capture-fresh-hc-"));
    const client = new ReadWatchingClient(scratch.socketPath);
    let slowCompleted = false;
    client.hold = (nth) => {
      if (nth !== 5) return 0;
      setTimeout(() => { slowCompleted = true; }, 4200);
      return 4200;
    };
    const adapter = new HcAdapter(client, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const rotator = new TranscriptRotator({ timers: nodeTimerPort });
    const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: root, rotator });
    const file = store.getTranscriptPath("rig", "seat");
    try {
      await catSeat("seat");
      await say("seat", "idle seed αβ");
      await wait(100);
      rotator.startTranscriptRotation(nodeTranscriptFiles(), adapter, "seat", file, { lines: 1000, pollIntervalMs: 2000 }, nodeLoopYield, transcriptTestClock, () => ({ lines: 1000, pollIntervalMs: 2000 }), { pid: process.pid, now: () => Date.now() }, c5MonotonicClock);
      // The first capture runs a read and a write before the transcript exists (until then health reads capture_missing). Wait for that
      // condition, not a fixed time: a loaded runner can take well over 200 ms.
      const firstBy = waitBound(10_000);
      let first = store.getIngestHealth("rig", "seat");
      while (first.reason !== "capture_fresh") {
        if (firstBy.expired()) throw waitTimedOut("timed out waiting for the first capture to land", firstBy, JSON.stringify(first));
        await wait(50);
        first = store.getIngestHealth("rig", "seat");
      }
      expect(first, "the first capture landed").toMatchObject({ state: "live", reason: "capture_fresh" });
      const until = Date.now() + 25_000;
      while (Date.now() < until) {
        expect(store.getIngestHealth("rig", "seat")).toMatchObject({ state: "live", reason: "capture_fresh" });
        await wait(100);
      }
      expect(slowCompleted).toBe(true);
      rotator.stop("seat");
      expect(readFileSync(file, "utf8")).toBe(await adapter.capturePaneContent("seat", 1000));
    } finally {
      rotator.stopAll();
      await adapter.killSession("seat");
      rmSync(root, { recursive: true, force: true });
    }
  }, 10_000 * MAX_LOAD_SCALE + 35_000);   // the first capture's bound at the load ceiling, then the fixed 25 s observation window
});

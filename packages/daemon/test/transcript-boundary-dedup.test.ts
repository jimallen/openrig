import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { c5MonotonicClock } from "./helpers/c5-real-clocks.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

/** The real client to the private core, counting the reads a capture makes. */
class CountingClient extends HcClient {
  reads = 0;
  override async call<T>(method: string, params: Record<string, unknown> = {}, options: { timeoutMs?: number } = {}): Promise<T> {
    if (method === "terminal.read") this.reads += 1;
    return super.call<T>(method, params, options);
  }
}

describe.skipIf(!findHc())("hc transcript boundary replay", () => {
  let scratch: HcScratch;
  let activeScratch: HcScratch | undefined;
  beforeAll(() => { activeScratch = startHcScratch(); scratch = activeScratch; }, 60_000);
  afterAll(() => { activeScratch?.cleanup(); });

  it("does not accumulate a boundary line echoed in unchanged pane scrollback", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "boundary-replay-"));
    const outputPath = path.join(temp, "transcript.log");
    const sessionName = "boundary@fixture";
    const oldBoundary = "--- SESSION BOUNDARY: prior restore";
    const echoedBoundary = "--- SESSION BOUNDARY: latest restore";
    const client = new CountingClient(scratch.socketPath);
    const adapter = new HcAdapter(client, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const rotator = new TranscriptRotator({ timers: nodeTimerPort });
    try {
      await scratch.client().call("terminal.run", {
        argv: ["sh", "-c", `printf '%s\\n' '${echoedBoundary}' 'stable terminal output'; sleep 60`], name: hcTerminalName(sessionName),
        labels: { [SEAT_LABEL]: sessionName }, cwd: temp, no_parent: true, no_notify: true, outlive_parent: true,
      });
      const ready = waitBound(5_000);
      while (!(await adapter.capturePaneContent(sessionName, 20))?.includes("stable terminal output")) {
        if (ready.expired()) throw waitTimedOut("timed out waiting for the terminal to print its output", ready, await adapter.capturePaneContent(sessionName, 20) ?? "no pane");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(await adapter.capturePaneContent(sessionName, 20)).toContain(echoedBoundary);
      fs.writeFileSync(outputPath, `${oldBoundary}\n${echoedBoundary}\n`);
      client.reads = 0;
      rotator.startTranscriptRotation(nodeTranscriptFiles(), adapter, sessionName, outputPath, { lines: 20, pollIntervalMs: 30 }, nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() }, c5MonotonicClock);
      const captured = waitBound(5_000);
      while (client.reads < 4) {
        if (captured.expired()) throw waitTimedOut(`timed out waiting for 4 transcript reads (${String(client.reads)} so far)`, captured);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      rotator.stop(sessionName);
      const lines = fs.readFileSync(outputPath, "utf8").split("\n");
      expect(lines.filter((line) => line === oldBoundary)).toHaveLength(1);
      // One retained structural header and one unmodified terminal-scrollback line.
      expect(lines.filter((line) => line === echoedBoundary)).toHaveLength(2);
      expect(lines).toContain("stable terminal output");
    } finally {
      rotator.stopAll();
      await adapter.killSession(sessionName);
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }, 20_000 * MAX_LOAD_SCALE);
});

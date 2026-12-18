import { nodeProcessIdentity } from "../src/adapters/node-process-identity.js";
import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { c5MonotonicClock } from "./helpers/c5-real-clocks.js";
import { afterEach, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import { TranscriptRotator } from "../src/domain/transcript-rotation.js";
import { nodeTimerPort } from "../src/adapters/node-timer.js";
import { nodeTranscriptFiles } from "../src/adapters/node-transcript-files.js";
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
let root: string | undefined;
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); root = undefined; });
it.each([1, 16 * 1024 + 10])("finishes tailing native log files with %s malformed continuation bytes", (count) => {
  root = mkdtempSync(join(tmpdir(), "openrig-tail-malformed-"));
  const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: root, rotator: new TranscriptRotator({ timers: nodeTimerPort }) });
  store.ensureTranscriptDir("fixture");
  writeFileSync(store.getTranscriptPath("fixture", "dev@fixture"), Buffer.concat([
    Buffer.alloc(count, 0x80), Buffer.from("\nfinal evidence\n"),
  ]));
  const result = store.readTail("fixture", "dev@fixture", 50);
  expect(result).toContain("final evidence");
  expect(result).toContain("\uFFFD");
});
it.each(["é", "界", "🙂"])("preserves a valid %s character split across the backward read boundary", (character) => {
  root = mkdtempSync(join(tmpdir(), "openrig-tail-valid-"));
  const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: root, rotator: new TranscriptRotator({ timers: nodeTimerPort }) });
  store.ensureTranscriptDir("fixture");
  // 16 KiB - 1 single-byte characters on one line. Hyphen-broken, so the tail's redaction (workspaces-o9o.47: its
  // 40+ character run rule) leaves the line as written and the assertion stays about the multibyte boundary.
  const suffix = ("abc-".repeat(4096)).slice(0, 16 * 1024 - 1);
  writeFileSync(store.getTranscriptPath("fixture", "dev@fixture"), character + suffix);
  expect(store.readTail("fixture", "dev@fixture", 50)).toBe(character + suffix + "\n");
});

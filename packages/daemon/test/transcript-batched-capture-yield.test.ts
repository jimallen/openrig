import { nodeProcessIdentity } from "../src/adapters/node-process-identity.js";
import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { c5MonotonicClock } from "./helpers/c5-real-clocks.js";
import { requirePresent } from "./helpers/require-present.js";
// #161: a batch's sessions write their transcripts in separate event-loop turns, so one chunk's 24 read, compare,
// write and rename steps never run back to back in one task. Real timers: the yield is to the real loop.
import { afterEach, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { TranscriptRotator } from "../src/domain/transcript-rotation.js";
import { nodeTimerPort } from "../src/adapters/node-timer.js";
import { startTmuxTranscriptCapture } from "../src/domain/transcript-capture.js";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import type { TranscriptFiles } from "../src/domain/transcript-files.js";
import type { LoopYield } from "../src/domain/loop-yield.js";
import type { PaneObservation } from "../src/domain/seat-terminal.js";
import { nodeTranscriptFiles } from "../src/adapters/node-transcript-files.js";
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { createDaemon } from "../src/startup.js";
import { scanImports } from "./helpers/fork-hexagonal-boundary.js";
import { stubOf } from "./helpers/tmux-stub.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "batched-yield-"));
const rotator = new TranscriptRotator({ timers: nodeTimerPort });
afterEach(() => { rotator.stopAll(); fs.rmSync(root, { recursive: true, force: true }); });

function captureFixture(names: readonly string[], argv: readonly string[]): string {
  const remaining = names.values();
  return argv.filter((a) => a.startsWith("__openrig_capture_")).map((m) => {
    const next = remaining.next();
    if (next.done) throw new Error("capture session missing");
    return `${m}\n${next.value} text\n`;
  }).join("");
}

it("the domain transcript-rotation module names no node:timers/promises", () => {
  const rotationPath = path.resolve(import.meta.dirname, "../src/domain/transcript-rotation.ts");
  const source = fs.readFileSync(rotationPath, "utf8");
  const { edges, unresolved } = scanImports("src/domain/transcript-rotation.ts", source);
  expect(unresolved).toEqual([]);
  expect(edges.filter((e) => e.specifier === "node:timers/promises" || e.specifier === "timers/promises")).toEqual([]);
  expect(source).not.toMatch(/require\(\s*["'](?:node:)?timers\/promises["']\s*\)/);
});

it("writes one batched transcript per event-loop turn", async () => {
  const names = Array.from({ length: 6 }, (_, i) => `y${String(i)}@rig`);
  const adapter = new TmuxAdapter(() => Promise.reject(new Error("shell path unused")), undefined, (argv) => {
    if (argv[1] === "list-sessions") return Promise.resolve(names.join("\n") + "\n");
    // Each chained pane: its marker line, then its text.
    return Promise.resolve(captureFixture(names, argv));
  });
  for (const n of names) {
    rotator.startTranscriptRotation(
      nodeTranscriptFiles(),
      adapter,
      n,
      path.join(root, n),
      { lines: 20, pollIntervalMs: 60_000 },
      nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() },
     c5MonotonicClock);
  }
  const written = () => names.filter((n) => fs.existsSync(path.join(root, n))).length;
  const perTurn: number[] = [];
  for (let turn = 0; turn < 50 && written() < names.length; turn++) {
    const before = written();
    await new Promise((resolve) => setImmediate(resolve));
    perTurn.push(written() - before);
  }
  expect(written()).toBe(names.length);
  expect(Math.max(...perTurn)).toBe(1);
});

it("gates each batched pane write behind the injected in-memory LoopYield port (including via TranscriptStore)", async () => {
  const filesMap: Map<string, string> = new Map();
  const writtenOrder: string[] = [];
  const memoryFiles: TranscriptFiles = {
    exists: (p) => filesMap.has(p),
    stat: (p) => ({ size: Buffer.byteLength(filesMap.get(p) ?? "", "utf8"), mtimeMs: 1_000 }),
    makeFolder: () => { return; },
    append: (p, text) => { filesMap.set(p, (filesMap.get(p) ?? "") + text); },
    readText: (p) => filesMap.get(p) ?? "",
    write: (p, text) => { filesMap.set(p, text); },
    rename: (from, to) => {
      filesMap.set(to, filesMap.get(from) ?? "");
      filesMap.delete(from);
      writtenOrder.push(path.basename(to, ".log"));
    },
    openRead: () => { throw new Error("unused in rotation write test"); },
  };

  const gates: (() => void)[] = [];
  const fakeLoopYield: LoopYield = {
    yieldToLoop: () => new Promise<void>((resolve) => { gates.push(resolve); }),
  };

  const names = ["mem0@rig", "mem1@rig", "mem2@rig"];
  const host = stubOf<PaneObservation>({
    readsInCaptureBatch: () => true,
    capturePaneContent: () => Promise.reject(new Error("single-pane path unused")),
    capturePanesContent: (targets: string[], _lines, clock) => {
      expect(clock).toBe(transcriptTestClock);
      return Promise.resolve(new Map(targets.map((n) => [n, { text: `${n} text\n`, capturedAt: new Date("2026-01-01T00:00:00.000Z") }])));
    },
  });

  const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, files: memoryFiles, transcriptsRoot: "/mem-transcripts", loopYield: fakeLoopYield, rotator });
  // Start all seats synchronously in the same microtask turn so captureSoon coalesces them into one batch.
  await Promise.all(names.map((n) => startTmuxTranscriptCapture(host, store, "rig", n)));

  // Drain microtasks so the batch capture resolves and writes ONLY the first seat before blocking on gate 0.
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(writtenOrder).toEqual(["mem0@rig"]);
  expect(gates).toHaveLength(1);

  requirePresent(gates.shift())();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(writtenOrder).toEqual(["mem0@rig", "mem1@rig"]);
  expect(gates).toHaveLength(1);

  requirePresent(gates.shift())();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(writtenOrder).toEqual(["mem0@rig", "mem1@rig", "mem2@rig"]);
  expect(gates).toHaveLength(1);

  requirePresent(gates.shift())();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(gates).toHaveLength(0);
});

it("wires nodeLoopYield into transcriptStore at the composition root (createDaemon)", async () => {
  const oldNoKernel = process.env["OPENRIG_NO_KERNEL"];
  process.env["OPENRIG_NO_KERNEL"] = "1";
  const daemon = await createDaemon({
    dbPath: ":memory:",
    tmuxExec: () => Promise.resolve(""),
  });
  try {
    expect(daemon.deps.transcriptStore?.loopYield).toBe(nodeLoopYield);
  } finally {
    daemon.eventLoopMonitor.stop();
    daemon.contextMonitor.stop();
    daemon.db.close();
    if (oldNoKernel === undefined) delete process.env["OPENRIG_NO_KERNEL"];
    else process.env["OPENRIG_NO_KERNEL"] = oldNoKernel;
  }
});

it("refuses a fake capture with more markers than sessions", () => {
  expect(captureFixture(["seat"], ["__openrig_capture_one"])).toBe("__openrig_capture_one\nseat text\n");
  expect(() => captureFixture(["seat"], ["__openrig_capture_one", "__openrig_capture_two"])).toThrow("capture session missing");
});

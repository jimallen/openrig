// #161: a batch's sessions write their transcripts in separate event-loop turns, so one chunk's 24 read, compare,
// write and rename steps never run back to back in one task. Real timers: the yield is to the real loop.
import { afterEach, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { startTranscriptRotation, clearAllTranscriptRotationsForTest } from "../src/domain/transcript-rotation.js";
import { nodeTranscriptFiles } from "../src/adapters/node-transcript-files.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "batched-yield-"));
afterEach(() => { clearAllTranscriptRotationsForTest(); fs.rmSync(root, { recursive: true, force: true }); });

function captureFixture(names: readonly string[], argv: readonly string[]): string {
  const remaining = names.values();
  return argv.filter((a) => a.startsWith("__openrig_capture_")).map((m) => {
    const next = remaining.next();
    if (next.done) throw new Error("capture session missing");
    return `${m}\n${next.value} text\n`;
  }).join("");
}

it("writes one batched transcript per event-loop turn", async () => {
  const names = Array.from({ length: 6 }, (_, i) => `y${String(i)}@rig`);
  const adapter = new TmuxAdapter(() => Promise.reject(new Error("shell path unused")), undefined, (argv) => {
    if (argv[1] === "list-sessions") return Promise.resolve(names.join("\n") + "\n");
    // Each chained pane: its marker line, then its text.
    return Promise.resolve(captureFixture(names, argv));
  });
  for (const n of names) startTranscriptRotation(nodeTranscriptFiles(), adapter, n, path.join(root, n), { lines: 20, pollIntervalMs: 60_000 });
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

it("refuses a fake capture with more markers than sessions", () => {
  expect(captureFixture(["seat"], ["__openrig_capture_one"])).toBe("__openrig_capture_one\nseat text\n");
  expect(() => captureFixture(["seat"], ["__openrig_capture_one", "__openrig_capture_two"])).toThrow("capture session missing");
});

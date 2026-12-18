import { systemClock } from "../src/adapters/system-clock.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SlowOpRecorder } from "../src/domain/slow-op-recorder.js";
import { SlowOpWorkerSink, type SlowOpWorkerSinkOptions } from "../src/adapters/slow-op-worker-sink.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const p of dirs.splice(0)) fs.rmSync(p, { force: true, recursive: true }); });
function fixture(options: Partial<Omit<SlowOpWorkerSinkOptions, "logPath">> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "request-records-"));
  dirs.push(dir);
  const file = path.join(dir, "slow.jsonl");
  const sink = new SlowOpWorkerSink({ logPath: file, ...options });
  return { dir, file, sink, recorder: new SlowOpRecorder({ sink, clock: nodeMonotonicClock, wallClock: systemClock }) };
}
interface DiagnosticRow {
  coverage?: { offered: number; enqueued: number; dropped: number; acknowledged: number; pending: number };
}
function rows(file: string): DiagnosticRow[] {
  return fs.readFileSync(file, "utf8").trim().split("\n").map(s => JSON.parse(s) as DiagnosticRow);
}
// Every wait below is a Worker round trip (flush/close) resolving on its own; the ceiling only bounds a
// genuine hang. The vitest default of 20 s was overrun by Worker start-up and 1025 queued writes on a
// heavily loaded host.
const WORKER_ROUND_TRIP_CEILING_MS = 120_000;
it("writes fast diagnostic events asynchronously with bounded backlog, explicit drops and private rotation", async () => {
  const { recorder, file, dir } = fixture({ maxBytes: 1000 });
  const wait = vi.spyOn(Atomics, "wait");
  try {
    expect(recorder.recordDiagnostic({ schema: "openrig.request-phase/v1", seq: 1, phase: "node_arrival" })).toBe(true);
    expect(recorder.recordDiagnostic({ field: "x".repeat(1025) })).toBe(false);
    await recorder.flush();
    recorder.recordDiagnostic({ schema: "openrig.request-phase/v1", seq: 3, phase: "response_finish", status: 200 });
    await recorder.flush();
    expect(rows(file).at(-1)?.coverage).toMatchObject({ offered: 3, enqueued: 1, dropped: 1, acknowledged: 1, pending: 0 });
    for (let i = 0; i < 1025; i++) recorder.recordDiagnostic({ seq: i + 4, phase: "test" });
    await recorder.flush(); recorder.recordDiagnostic({ phase: "tail" }); await recorder.flush();
    expect(rows(file).at(-1)?.coverage?.dropped).toBe(2);
    expect(wait).not.toHaveBeenCalled();
    const files = fs.readdirSync(dir); expect(files.length).toBeLessThanOrEqual(4);
    for (const name of files) { const stat = fs.statSync(path.join(dir, name)); expect(stat.size).toBeLessThanOrEqual(1000); expect(stat.mode & 0o777).toBe(0o600); }
  } finally { await recorder.close(); }
}, WORKER_ROUND_TRIP_CEILING_MS);
it("retains write-failure and worker-loss drain refusal", async () => {
  const { recorder, file } = fixture();
  try {
    fs.mkdirSync(file); recorder.recordDiagnostic({ phase: "write_failure" });
    await expect(recorder.flush()).rejects.toThrow("recorder_write_failed");
  } finally { await recorder.close().catch(() => { return; }); }
  expect(recorder.recordDiagnostic({ phase: "after_close" })).toBe(false);
  const second = fixture();
  await (Reflect.get(second.sink, "worker") as { terminate(): Promise<number> }).terminate();
  expect(second.recorder.recordDiagnostic({ phase: "lost" })).toBe(false);
  await expect(second.recorder.flush()).rejects.toThrow("terminated");
  await second.recorder.close().catch(() => { return; });
}, WORKER_ROUND_TRIP_CEILING_MS);

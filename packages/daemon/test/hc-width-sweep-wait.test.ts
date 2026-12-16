// workspaces-7ra: the width probe's result is taken only when it is complete. runner-pane-width.real.test.ts failed once under
// full-suite load (build-arch, c2w review at 54e63903b): the helper waited for the result file to EXIST, and the probe wrote it in
// place (writeFileSync creates the file, then writes 1.1 MB), so a reader could take a file still being written. These rows write a
// result in two halves, 200 ms apart, and need the whole of it back; a wait that takes the first half fails them.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isCompleteSequences, isCompleteSweep, waitForProbeResult } from "./helpers/hc-width-sweep.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const outFile = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "7ra-probe-")); dirs.push(d); return path.join(d, "out.bin"); };

describe("workspaces-7ra: the width probe's result is waited for until it is complete", () => {
  it("a sweep result written in two halves is returned whole (0x110000 bytes), never the first half", async () => {
    const out = outFile();
    const full = Buffer.alloc(0x110000, 1);
    fs.writeFileSync(out, full.subarray(0, 0x88000));
    expect(fs.readFileSync(out).length, "premise: the file exists and holds half the result").toBe(0x88000);
    setTimeout(() => { fs.writeFileSync(out, full); }, 200);
    const got = await waitForProbeResult(out, isCompleteSweep, "the sweep", 5_000);
    expect(got.length).toBe(0x110000);
  });

  it("a sequence result whose JSON is cut short is waited for until it parses with one width per sequence", async () => {
    const out = outFile();
    fs.writeFileSync(out, "[2,2,");
    setTimeout(() => { fs.writeFileSync(out, "[2,2,6]"); }, 200);
    const got = await waitForProbeResult(out, isCompleteSequences(3), "the sequences", 5_000);
    expect(JSON.parse(got.toString("utf8"))).toEqual([2, 2, 6]);
  });

  it("a result that never completes is refused after the bound, naming what it waited for", async () => {
    const out = outFile();
    fs.writeFileSync(out, Buffer.alloc(10));
    await expect(waitForProbeResult(out, isCompleteSweep, "the stuck sweep", 300)).rejects.toThrow(/the stuck sweep/);
  });
});

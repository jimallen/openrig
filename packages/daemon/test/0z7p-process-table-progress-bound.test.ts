// workspaces-0z7p unit 1: the process-table read's bound counts only time in which `ps` printed nothing.
// Measured on stu (2026-12-04): a Claude launch failed after 300 s while the daemon log showed `ps -A -ww ... was killed (SIGKILL)`
// at 10,031 ms, and the daemon's event loop had gaps of up to 12.5 s. By hand the same ps took 0.09 s for 727 KB. Reproduced on
// Sparky with this reader (evidence/0z7p/probe.out): a listing bigger than one pipe buffer blocks `ps` until the daemon reads it; when
// the loop resumes after a stall, Node runs the expired timer before it reads the pipe, so `ps` was killed while it was still printing.
// These rows drive the REAL reader against a hermetic `ps` on PATH. A stall is made with Atomics.wait: the thread sleeps, no CPU load.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readProcessTable } from "../src/adapters/node-process-table.js";

const LISTING_BYTES = 744 * 1024; // stu's listing (exec-cos@eztrack, 2026-12-04): larger than any default pipe buffer
const BOUND_MS = 300;

let root: string | undefined;
beforeAll(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "0z7p-progress-bound-")); });
afterAll(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); root = undefined; });
afterEach(() => { vi.unstubAllEnvs(); });

/** A `ps` on an otherwise empty PATH that runs `body` (sh). Its pid goes to the returned file. */
function installPs(name: string, body: string[]): { pidFile: string; dir: string } {
  if (root === undefined) throw new Error("0z7p: the file root is made in beforeAll");
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  const pidFile = path.join(dir, "ps.pid");
  fs.writeFileSync(path.join(dir, "ps"), ["#!/bin/sh", `echo $$ > '${pidFile}'`, ...body, ""].join("\n"), { mode: 0o755 });
  vi.stubEnv("PATH", dir);
  return { pidFile, dir };
}

/** `bytes` of ps-like rows; the last row names pid 999999, so a read that has it read the whole listing. */
function listing(bytes: number): string {
  const row = (pid: number) => `${String(pid)} 1 /Applications/Simulator.app/Contents/MacOS/launchd_sim --flag ${"x".repeat(200)}\n`;
  const parts: string[] = [];
  let size = 0;
  for (let pid = 1000; size < bytes; pid++) { const r = row(pid); parts.push(r); size += r.length; }
  parts.push(row(999_999));
  return parts.join("");
}

function stallEventLoop(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

async function gone(pidFile: string): Promise<void> {
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  await vi.waitFor(() => { expect(() => process.kill(pid, 0)).toThrow(); }, { timeout: 5_000 });
}

describe("0z7p: a stalled event loop does not kill a ps that is still printing", () => {
  it("R1: the loop stalls past the bound while ps writes a listing larger than the pipe: the whole listing is read", async () => {
    const text = listing(LISTING_BYTES);
    const { dir } = installPs("r1", []);
    fs.writeFileSync(path.join(dir, "table.txt"), text);
    fs.appendFileSync(path.join(dir, "ps"), `/bin/cat '${path.join(dir, "table.txt")}'\n`);
    const read = readProcessTable(["-A", "-ww", "-o", "pid=,ppid=,args="], { timeoutMs: BOUND_MS }).then((out) => out, (e: unknown) => e);
    stallEventLoop(3 * BOUND_MS);
    const out = await read;
    expect(out instanceof Error ? out.message : null).toBeNull();
    expect(out).toBe(text);
  });

  it("R2: a ps that keeps printing for longer than the bound, never quiet for as long as the bound, is read whole", async () => {
    const chunk = "1 1 /bin/sleep " + "y".repeat(8 * 1024) + "\n";
    const { dir } = installPs("r2", []);
    fs.writeFileSync(path.join(dir, "chunk.txt"), chunk);
    // 12 chunks, 0.1 s apart: about 1.2 s in all, four times the bound, and never quiet for the bound.
    fs.appendFileSync(path.join(dir, "ps"), `i=0; while [ $i -lt 12 ]; do /bin/cat '${path.join(dir, "chunk.txt")}'; /bin/sleep 0.1; i=$((i+1)); done\n`);
    const started = Date.now();
    const out = await readProcessTable(["-A"], { timeoutMs: BOUND_MS }).then((o) => o, (e: unknown) => e);
    expect(out instanceof Error ? out.message : null).toBeNull();
    expect(out).toBe(chunk.repeat(12));
    expect(Date.now() - started).toBeGreaterThan(BOUND_MS);
  });
});

describe("0z7p controls: a ps that stops printing is still stopped by the bound", () => {
  it("C1: a ps that prints nothing and hangs is killed with SIGKILL, and the read fails naming it", async () => {
    const { pidFile } = installPs("c1", ["exec /bin/sleep 30"]);
    const started = Date.now();
    const err = await readProcessTable(["-A"], { timeoutMs: BOUND_MS }).then(() => null, (e: unknown) => e);
    expect((err as Error | null)?.message).toMatch(/^ps -A was killed \(SIGKILL\)/);
    expect(Date.now() - started).toBeLessThan(5_000);
    await gone(pidFile);
  });

  it("C2: a ps that prints part of its listing and then hangs is killed, and nothing partial is returned", async () => {
    const { pidFile } = installPs("c2", ["echo '1 1 /bin/sleep partial'", "exec /bin/sleep 30"]);
    const started = Date.now();
    const err = await readProcessTable(["-A"], { timeoutMs: BOUND_MS }).then((o) => o, (e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/^ps -A was killed \(SIGKILL\)/);
    expect(Date.now() - started).toBeLessThan(5_000);
    await gone(pidFile);
  });

  // workspaces-bvrf (verify-qa on 7a8fe1ce0): each chunk starts the bound again, so quiet time never exceeds one bound. Before, a chunk only
  // set a flag and the running timer kept its deadline: a ps that printed at once and then hung was killed after two bounds of quiet.
  it("C3: a ps that prints at once and then hangs is killed after one bound of quiet, not two", async () => {
    const bound = 2_000;
    const { pidFile } = installPs("c3", ["echo '1 1 /bin/sleep partial'", "exec /bin/sleep 30"]);
    const started = Date.now();
    const err = await readProcessTable(["-A"], { timeoutMs: bound }).then((o) => o, (e: unknown) => e);
    const elapsed = Date.now() - started;
    expect((err as Error).message).toMatch(/^ps -A was killed \(SIGKILL\)/);
    expect(elapsed).toBeGreaterThanOrEqual(bound);
    expect(elapsed).toBeLessThan(1.5 * bound);
    await gone(pidFile);
  });
});

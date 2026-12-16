// workspaces-cvt: the owner-death reaper reads the Chrome identity its scanner handed over, even when its first look already finds the
// scanner gone. Under load the reaper (node with tsx's loader) can finish booting after the scanner was SIGKILLed; its first look then
// reaped at once, before reading the "chrome <pid> <start>" line already in its stdin, so a Chrome process carrying no profile flag was
// never signalled (twin-a11y-scan-cleanup's SIGKILL row, seen under full-suite load). Here the owner is dead before the reaper starts.
import assert from "node:assert/strict";
import { afterEach, describe, expect, it } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startToken } from "../twin/capture/owned-chrome.js";
import { MAX_LOAD_SCALE, waitBound } from "../../daemon/test/helpers/wait-timeout.js";

const UI = path.resolve(__dirname, "..");
const REAPER = path.join(UI, "twin", "capture", "owned-chrome.ts");

const started: ChildProcess[] = [];
const dirs: string[] = [];
afterEach(() => {
  // Only children this test spawned and Node has not yet reaped (no exitCode, no signalCode): an unreaped child keeps its pid, so the
  // signal cannot reach a reused one (workspaces-cvt, verify-qa2: no raw signal to a recorded pid).
  for (const c of started.splice(0)) {
    if (c.pid && c.exitCode === null && c.signalCode === null) { try { process.kill(c.pid, "SIGKILL"); } catch { /* gone */ } }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** An owner that has already exited: its pid and the start token it had, which no live process now matches. */
function deadOwner(): { pid: number; start: string } {
  const r = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  const pid = Number(r.stdout);
  // A start token that cannot be this pid's now: the owner is gone, whatever process the pid later names.
  return { pid, start: "proc:0" };
}

describe("the owner-death reaper (owned-chrome.ts reap-when-gone)", () => {
  it("an owner already gone at the first look: the handed-over Chrome identity is still read and signalled, and the profile removed", async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "owned-chrome-reaper-"));
    dirs.push(tmpRoot);
    const profile = mkdtempSync(path.join(tmpRoot, "twin-a11y-"));
    mkdirSync(path.join(profile, "Default"));
    // The stand-in Chrome carries no profile flag: only the identity on stdin names it.
    const chrome = spawn("sleep", ["120"], { stdio: "ignore" });
    started.push(chrome);
    const exited: Promise<string | null> = new Promise((resolve) => chrome.once("exit", (_c, sig) => { resolve(sig); }));
    assert(chrome.pid !== undefined, "the stand-in chrome started");
    const chromeStart = startToken(chrome.pid);
    expect(chromeStart, "positive control: the stand-in's start token is readable").not.toBe("");
    const owner = deadOwner();

    const reaper = spawn(process.execPath, ["--import", "tsx", REAPER, "reap-when-gone", String(owner.pid), owner.start, profile, tmpRoot],
      { cwd: UI, stdio: ["pipe", "ignore", "pipe"] });
    started.push(reaper);
    let stderr = "";
    reaper.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
    // The scanner's handover, already in the pipe before the reaper reads anything; then the scanner's end closes, as at its death.
    reaper.stdin.end(`chrome ${String(chrome.pid)} ${chromeStart}\n`);
    const reaperExit = await new Promise<number | null>((resolve) => reaper.once("exit", (code) => { resolve(code); }));

    expect(reaperExit, `the reaper exits 0 once it has reaped; stderr: ${stderr}`).toBe(0);
    // reap() TERMs, waits a second, KILLs: by its exit the stand-in has had its signal; its exit event follows.
    const bound = waitBound(2_000);
    const signal = await Promise.race([exited, sleep(bound.ms).then(() => "still running")]);
    expect(signal, "the stand-in Chrome named only on stdin was signalled").toBe("SIGTERM");
    expect(existsSync(profile), "the profile is removed").toBe(false);
  }, 30_000 * MAX_LOAD_SCALE);
});

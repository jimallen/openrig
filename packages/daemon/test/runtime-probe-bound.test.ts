import { systemClock } from "../src/adapters/system-clock.js";
import { SqliteRuntimeVerifications } from "../src/adapters/sqlite-runtime-verifications.js";
// A hung runtime `--version` / `--help` probe must not hold up its caller (daemon startup awaits the Codex probe
// before it listens): boundedProbeExec ends the probe's process group after its bound, and RuntimeVerifier runs
// its version/help probes through it when given one. Fake binaries only; nothing real is started.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { requiredFixturePid } from "./helpers/required-fixture-pid.js";
import { fixturePath } from "./helpers/fixture-path.js";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { boundedProbeExec, ProbeTimeoutError, RUNTIME_PROBE_TIMEOUT_MS } from "../src/adapters/bounded-probe-exec.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RuntimeVerifier, probeTimeoutOutcome } from "../src/domain/runtime-verifier.js";
import { keepTemp, mkTemp, trackedTemps } from "./helpers/temp-roots.js";
import { stopAndRelease, stopEveryFixture } from "./helpers/fixture-cleanup.js";
import { hostLoad, loadScale, MAX_LOAD_SCALE, waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { hasProcFs, startToken } from "./helpers/orphan-reaper.js";
import { armFixtureDirGuard, type FixtureDirGuard } from "./helpers/fixture-dir-guard.js";
import { must } from "./helpers/must.js";

/**
 * workspaces-cvt: every fixture directory a row makes. After each row, whatever happened in it, the processes the row's fixtures started
 * are stopped. A row that failed before its own last lines (the load-only TypeError on `pids` did) otherwise left a TERM-ignoring
 * descendant running for good: two were found live on Sparky, hours after their rows.
 */
const fixtureDirs: string[] = [];
/** workspaces-2l5: each fixture directory's owner-death guard. A worker killed outright runs no afterEach; the guard then stops what the
 *  directory's processes left, with the same proof as the after-row cleanup (test/helpers/fixture-dir-guard.ts). */
const fixtureGuards: Map<string, FixtureDirGuard> = new Map();
function fixtureDir(prefix: string): string {
  const dir = mkTemp(path.join(os.tmpdir(), prefix));
  fixtureDirs.push(dir);
  fixtureGuards.set(dir, armFixtureDirGuard(dir));
  return dir;
}
const TOKEN_SOURCE = hasProcFs() ? "proc" : "ps";
/** A process's start identity now ("" when gone): orphan-reaper's startToken. Injectable, so a row can present a pid as reused. */
type TokenReader = (pid: number) => string;
const realToken: TokenReader = (pid) => startToken(pid, TOKEN_SOURCE);

/** Script text for a fixture: `record(pid)` appends `<pid> <start token>` to <dir>/ids, read exactly as startToken reads it, at spawn. */
const recordJs = (dir: string): string => `
const __ids = ${JSON.stringify(path.join(dir, "ids"))};
const __tok = (pid) => {
  try { const s = require("node:fs").readFileSync("/proc/" + pid + "/stat", "utf8"); const f = s.slice(s.lastIndexOf(")") + 2).split(" ")[19] || ""; return /^\\d+$/.test(f) ? f : ""; }
  catch { try { return require("node:child_process").execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C" } }).toString().trim().replace(/\\s+/g, " "); } catch { return ""; } }
};
const record = (pid) => { const t = __tok(pid); if (t) require("node:fs").appendFileSync(__ids, pid + " " + t + "\\n"); };
`;

/** The identities a fixture directory's processes recorded at spawn. */
function recordedIdentities(dir: string): { pid: number; token: string }[] {
  let text: string;
  try { text = fs.readFileSync(path.join(dir, "ids"), "utf8"); } catch { return []; }
  return text.split("\n").map((l) => /^(\d+) (.+)$/.exec(l)).filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), token: must(m[2]) }));
}
/** Whether a process's argument string names `dir`: the directory itself, or a path under it, as a whole argument (a mkTemp path has no
 *  spaces). A fixture's children are passed `dir` itself; a fake's own path and its ready file are under it. */
const namesDir = (args: string, dir: string): boolean => {
  const d = dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|\\s)${d}(/\\S*)?(\\s|$)`).test(args);
};
const argsOf = (pid: number): string => {
  const r = spawnSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "";
};

/**
 * Signal `pid` only with proof that a fixture in `dir` started it, read right before the signal (verify-qa2, cvt review: no raw signal to
 * a recorded pid). Proof is either (a) `dir` recorded `pid` at spawn with a start token equal to the token read now, or (b) the process's
 * own arguments name `dir` (a unique mkTemp path) and it has a start token. `expectToken`, when given (the cleanup's token from its
 * selection), must also still be the token now. Never this process. True when the signal was sent.
 * Accepted residuals (verify-qa2): (1) the window between this check and the signal: Node has no pidfd, so a pid that exits and is reused
 * inside that window could be signalled; (2) on the `ps` fallback (no /proc), a start token is `ps -o lstart=`, whole seconds, so a pid
 * reused within the same second as the recorded process has an equal token. On Linux the token is the start tick (1/100 s).
 */
function signalIfProven(dir: string, pid: number, signal: NodeJS.Signals = "SIGKILL", readToken: TokenReader = realToken, expectToken?: string): boolean {
  if (pid === process.pid || !Number.isInteger(pid) || pid <= 0) return false;
  const now = readToken(pid);
  if (!now || (expectToken !== undefined && now !== expectToken)) return false;
  const recorded = recordedIdentities(dir).some((r) => r.pid === pid && r.token === now);
  if (!recorded && !namesDir(argsOf(pid), dir)) return false;
  try { process.kill(pid, signal); return true; } catch { return false; }
}

/**
 * workspaces-n4p: every process's pid and arguments. ps shows up to 128 KiB of one process's arguments and a watchdog's script alone is
 * 5.5 KiB, so on a busy host the listing passes execFileSync's 1 MiB default buffer; the cleanup then threw ENOBUFS before it signalled
 * anything, and a TERM-proof fixture child outlived its run. The buffer is sized for the listing, not the default.
 */
const PS_LISTING_MAX_BYTES = 256 * 1024 * 1024;
const processArgs = (): { pid: number; args: string }[] =>
  execFileSync("ps", ["-A", "-o", "pid=,args="], { maxBuffer: PS_LISTING_MAX_BYTES }).toString().split("\n")
    .map((l) => /^\s*(\d+)\s+(.*)$/.exec(l)).filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), args: must(m[2]) }));

/** workspaces-n4p: the most passes the cleanup makes over one directory (each finds only what a killed fixture started before it died). */
const STOP_PASSES = 20;

/**
 * Stop what a fixture directory's processes left, each only with proof that it is one of them (verify-qa2, cvt review: a bare pid or
 * group number is no proof, since a reused one would be signalled):
 *  - a recorded identity: the pid's start token now equals the token the fixture recorded when it started it;
 *  - or the process's own arguments name the directory (a unique mkTemp path; the fake, its shell, and every child, which is passed the
 *    directory: these exist even when a fake was ended before it recorded anything).
 * Right before each SIGKILL the token is read again and must be unchanged, and a process selected by its arguments must still name the
 * directory. Never this process. workspaces-n4p: a fixture can start a child between the listing and its own SIGKILL, so the cleanup
 * passes again, with the same proof, until a pass selects no pid an earlier pass did not (at most STOP_PASSES). A pid an earlier pass
 * selected is never selected again, signalled or refused: a refusal stands. Returns the pids signalled, each once.
 */
function stopFixtureProcesses(dir: string, readToken: TokenReader = realToken): number[] {
  const signalled: Set<number> = new Set();
  const seen: Set<number> = new Set();
  for (let pass = 0; pass < STOP_PASSES; pass++) {
    const selected: Map<number, { token: string; recorded: boolean }> = new Map();
    for (const { pid, token } of recordedIdentities(dir)) {
      if (pid !== process.pid && !seen.has(pid) && readToken(pid) === token) selected.set(pid, { token, recorded: true });
    }
    for (const { pid, args } of processArgs()) {
      if (pid === process.pid || seen.has(pid) || selected.has(pid) || !namesDir(args, dir)) continue;
      const token = readToken(pid);
      if (token) selected.set(pid, { token, recorded: false });
    }
    if (selected.size === 0) break;
    for (const [pid, { token }] of selected) {
      seen.add(pid);
      if (signalIfProven(dir, pid, "SIGKILL", readToken, token)) signalled.add(pid);
    }
  }
  return [...signalled];
}

afterEach(() => {
  stopAndRelease(fixtureDirs.splice(0), fixtureGuards, stopFixtureProcesses);
});

// A fake runtime: logs each start's pid and process group, then per mode for --version and --help.
// "hang" ignores stdin, HUP and TERM and leaves a child in its group that ignores them too.
type Mode = "ok" | "fail" | "hang";
function fakeRuntime(name: string, version: Mode, help: Mode): { dir: string; log: string } {
  const dir = fixtureDir("runtime-probe-bound-");
  const log = path.join(dir, "starts.log");
  fs.writeFileSync(path.join(dir, name), `#!${process.execPath}
${recordJs(dir)}
record(process.pid);
const fs = require("node:fs");
const { spawn, execFileSync } = require("node:child_process");
const arg = process.argv[2];
const mode = arg === "--version" ? ${JSON.stringify(version)} : arg === "--help" ? ${JSON.stringify(help)} : "fail";
const pgid = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)]).toString().trim());
if (mode === "hang") {
  process.on("SIGTERM", () => {});
  process.on("SIGHUP", () => {});
  const ready = ${JSON.stringify(dir)} + "/ready-" + process.pid;
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});process.on('SIGHUP',()=>{});require('node:fs').writeFileSync(process.argv[1],'');setInterval(()=>{},1000)", ready], { stdio: "ignore" });
  record(child.pid);
  child.unref();
  const until = Date.now() + 5000;
  while (!fs.existsSync(ready) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ arg, pids: [process.pid, child.pid], pgid }) + "\\n");
  setInterval(() => {}, 1000);
} else {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ arg, pids: [process.pid], pgid }) + "\\n");
  if (mode === "ok") { process.stdout.write(arg === "--version" ? "${name} 1.2.3\\n" : "Usage: ${name}\\n"); process.exit(0); }
  process.exit(1);
}
`, { mode: 0o755 });
  return { dir, log };
}
/** workspaces-cvt: the bound a fake runtime is probed with. A hanging fake must boot node, read its group and start a child before it records its
 *  start; under full-suite load that took longer than a fixed 800 ms, the probe was ended first, and the row read an empty start log (a
 *  TypeError on `pids`). The bound scales with the measured load like every test wait (o9o.174); idle, it is the 800 ms it names. */
const fakeProbeBoundMs = (): number => waitBound(800).ms;
/** workspaces-4kk1: the room an elapsed assertion leaves for process startup and teardown on top of the bound and stopGroup's steps (the product's own part,
 *  exact). A fixed 1 s read as a failure at a load of 22 to 30 (9 942 ms against 4 500); it takes the host's load as it is when the assertion runs, never past
 *  the shared cap, so an idle machine keeps 1 s. */
const overheadMs = (): number => 1_000 * loadScale(hostLoad());
/** The probe's own wording of a bound, as ProbeTimeoutError writes it. */
const withinText = (ms: number): string => `${String(Math.round(ms / 1000))} s`;

const starts = (log: string): { arg: string; pids: number[]; pgid: number }[] =>
  fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { arg: string; pids: number[]; pgid: number }) : [];

// A killed process keeps its pid until it is reaped (orphans by init, or launchd on macOS): every recorded pid and
// group must be gone within REAP_BOUND_MS; anything left is named with its ps state.
const REAP_BOUND_MS = 2_000;
const exists = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const psRows = () => execFileSync("ps", ["-A", "-o", "pid=,pgid=,stat="]).toString().trim().split("\n")
  .map((l) => l.trim().split(/\s+/)).map(([pid, pgid, stat]) => ({ pid: Number(pid), pgid: Number(pgid), stat: stat ?? "" }));
async function leftAfterReapBound(s: { pids: number[]; pgid: number }) {
  const reaped = waitBound(REAP_BOUND_MS);
  while (s.pids.some(exists) || psRows().some((r) => r.pgid === s.pgid)) {
    if (reaped.expired()) {
      throw waitTimedOut(`pids ${s.pids.join(",")} group ${String(s.pgid)} outlived the reap bound`, reaped,
        JSON.stringify(psRows().filter((r) => s.pids.includes(r.pid) || r.pgid === s.pgid)));
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return psRows().filter((r) => s.pids.includes(r.pid) || r.pgid === s.pgid);
}

describe("boundedProbeExec", () => {
  it("answers with stdout on exit 0, and rejects a failing command as before (not as a timeout)", async () => {
    const exec = boundedProbeExec(5_000, 500);
    expect(await exec("printf 'codex-cli 0.200.0\\n'")).toBe("codex-cli 0.200.0\n");
    const failed: unknown = await exec("printf oops >&2; exit 3").catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(Error);
    expect(failed).not.toBeInstanceOf(ProbeTimeoutError);
    expect((failed as Error).message).toContain("exit 3");
    expect((failed as Error).message).toContain("oops");
  });

  it("closes stdin: a probe that waits for input reads EOF instead of hanging", async () => {
    expect(await boundedProbeExec(5_000, 500)(`${JSON.stringify(process.execPath)} -e "process.stdin.resume();process.stdin.on('end',()=>{console.log('eof');})"`)).toBe("eof\n");
  });

  it("a hung probe rejects within its bound and its whole process group is ended, even when it ignores TERM", async () => {
    const fake = fakeRuntime("hangy", "hang", "ok");
    const bound = fakeProbeBoundMs();
    const started = performance.now();
    const err: unknown = await boundedProbeExec(bound, 300)(`${path.join(fake.dir, "hangy")} --version`).catch((e: unknown) => e);
    const ms = performance.now() - started;
    expect(err).toBeInstanceOf(ProbeTimeoutError);
    expect(err).toMatchObject({ name: "ProbeTimeoutError" });  // workspaces-pocg.3: the name a log line and a stack show
    expect((err as Error).message).toBe(`${path.join(fake.dir, "hangy")} --version did not answer within ${withinText(bound)}; the probe was ended`);
    // The bound, plus stopGroup's steps (a moment, TERM, KILL, reap wait; 300 ms each at most).
    expect(ms).toBeLessThan(bound + 4 * 300 + overheadMs());
    const [s] = starts(fake.log);
    expect(s, `the fake recorded its start within the ${String(bound)} ms bound`).toBeDefined();
    if (s === undefined) throw new Error("probe start record missing");
    expect(s.pids).toHaveLength(2);
    expect(await leftAfterReapBound(s), `pids ${s.pids.join(",")} group ${String(s.pgid)}`).toEqual([]);
  });
});

describe("boundedProbeExec where a process group can't be signalled, and with a descendant holding the output", () => {
  it("Windows-like: the group stop reaches nothing, so the probe process itself is killed", async () => {
    const fake = fakeRuntime("hangy", "hang", "ok");
    // A group stop that kills nothing, as on Windows where kill(-pid) throws and stopGroup gives up.
    const noGroupKill = async () => { await Promise.resolve(); };
    const bound = fakeProbeBoundMs();
    const started = performance.now();
    // exec, so the probe process is the fake itself, not a shell around it.
    const err: unknown = await boundedProbeExec(bound, 300, { stopGroup: noGroupKill })(`exec ${path.join(fake.dir, "hangy")} --version`).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProbeTimeoutError);
    expect(performance.now() - started).toBeLessThan(bound + 300 + overheadMs());
    const [s] = starts(fake.log);
    expect(s, `the fake recorded its start within the ${String(bound)} ms bound`).toBeDefined();
    if (s === undefined) throw new Error("probe start record missing");
    const [firstPid, secondPid] = s.pids;
    const probePid = requiredFixturePid(firstPid, "probe process ids missing");
    const childPid = requiredFixturePid(secondPid, "probe process ids missing");
    // The probe itself is gone (killed, and reaped by the runner's bounded wait); its descendant survives, as on Windows.
    expect(exists(probePid), `probe ${String(probePid)}`).toBe(false);
    expect(exists(childPid), `descendant ${String(childPid)}`).toBe(true);
    // The descendant is stopped through the proven-identity helper, never by signalling the recorded group number.
    expect(stopFixtureProcesses(fake.dir), "the descendant, by its recorded identity").toEqual([childPid]);
    expect(await leftAfterReapBound(s)).toEqual([]);
  });

  it("a probe that prints and exits 0 while a descendant keeps its output open answers at once; the descendant is ended", async () => {
    const dir = fixtureDir("runtime-probe-bound-holder-");
    const log = path.join(dir, "pids");
    const script = path.join(dir, "holder");
    // Prints its version, leaves a child (same group, inheriting stdout) that ignores TERM, and exits 0.
    fs.writeFileSync(script, `#!${process.execPath}
${recordJs(dir)}
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)", ${JSON.stringify(dir)}], { stdio: ["ignore", "inherit", "inherit"] });
record(process.pid); record(child.pid);
require("node:fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, child: child.pid }));
process.stdout.write("holder 4.5.6\\n", () => process.exit(0));
`, { mode: 0o755 });
    const started = performance.now();
    // workspaces-4kk1: "did not wait for the lingering holder" is told by the call returning long before the BOUND, not by a fixed 3 s: with a 20 s bound a
    // wait on the holder would last the whole 20 s, while a loaded host stretching a 0.3 s call to several seconds still passes.
    expect(await boundedProbeExec(20_000, 300)(`${script} --version`)).toBe("holder 4.5.6\n");
    expect(performance.now() - started).toBeLessThan(10_000);
    const { child } = JSON.parse(fs.readFileSync(log, "utf8")) as { child: number };
    const childReaped = waitBound(REAP_BOUND_MS);
    while (exists(child)) {
      if (childReaped.expired()) throw waitTimedOut(`descendant ${String(child)} outlived the reap bound`, childReaped);
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(exists(child), `descendant ${String(child)}`).toBe(false);
  });
});

describe("boundedProbeExec reads everything the probe wrote before closing the pipes", () => {
  it("a probe that writes a large version output just before exiting, while a descendant holds stdout, is read in full", async () => {
    const dir = fixtureDir("runtime-probe-bound-late-");
    const log = path.join(dir, "pids");
    const script = path.join(dir, "late");
    const SIZE = 300_000; // larger than a pipe buffer: much of it is still in the pipe when the probe exits
    fs.writeFileSync(script, `#!${process.execPath}
${recordJs(dir)}
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)", ${JSON.stringify(dir)}], { stdio: ["ignore", "inherit", "inherit"] });
record(process.pid); record(child.pid);
require("node:fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify({ child: child.pid }));
process.stdout.write("late 1.0.0 " + "x".repeat(${String(SIZE)}) + "\\n", () => process.exit(0));
`, { mode: 0o755 });
    const out = await boundedProbeExec(5_000, 300)(`${script} --version`);
    expect(out.length).toBe("late 1.0.0 ".length + SIZE + 1);
    expect(out.startsWith("late 1.0.0 ")).toBe(true);
    const { child } = JSON.parse(fs.readFileSync(log, "utf8")) as { child: number };
    const childReaped = waitBound(REAP_BOUND_MS);
    while (exists(child)) {
      if (childReaped.expired()) throw waitTimedOut(`descendant ${String(child)} outlived the reap bound`, childReaped);
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(exists(child), `descendant ${String(child)}`).toBe(false);
  });

  it("output written in the last instant before the pipes close (a descendant's final line on TERM) is still read", async () => {
    const dir = fixtureDir("runtime-probe-bound-tail-");
    const script = path.join(dir, "tail");
    // The probe prints its version and exits 0; its descendant holds stdout, and on TERM writes a final line and exits.
    fs.writeFileSync(script, `#!${process.execPath}
${recordJs(dir)}
const { spawn } = require("node:child_process");
const tailChild = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{process.stdout.write('TAIL ' + 'y'.repeat(200000) + '\\\\n',()=>process.exit(0))});setInterval(()=>{},1000)", ${JSON.stringify(dir)}], { stdio: ["ignore", "inherit", "inherit"] });
record(process.pid); record(tailChild.pid);
process.stdout.write("tail 2.0.0\\n", () => process.exit(0));
`, { mode: 0o755 });
    const out = await boundedProbeExec(5_000, 300)(`${script} --version`);
    expect(out.startsWith("tail 2.0.0\n")).toBe(true);
    expect(out.endsWith("y\n"), `got ${String(out.length)} bytes`).toBe(true);
  });
});

describe("every fixture directory is guarded against its worker's death (workspaces-2l5)", () => {
  it("fixtureDir arms one owner-death guard for the directory, owned by this worker; its arguments never name the directory", () => {
    const dir = fixtureDir("runtime-probe-bound-guarded-");
    const guard = fixtureGuards.get(dir);
    expect(guard, "fixtureDir armed a guard").toBeDefined();
    expect(realToken(must(guard).pid), "the guard runs").not.toBe("");
    expect(argsOf(must(guard).pid), "positive control: ps shows the guard's arguments").not.toBe("");
    expect(namesDir(argsOf(must(guard).pid), dir), "the guard is not selected by the directory's own cleanup").toBe(false);
  });
});

describe("a directory whose cleanup failed keeps its guard armed (workspaces-2l5, verify-sec2 F2)", () => {
  it("the guard of a directory whose stop threw stays armed; the next directory's is disarmed; the failure is still thrown", async () => {
    const failing = mkTemp(path.join(os.tmpdir(), "runtime-probe-bound-keep-"));
    const passing = mkTemp(path.join(os.tmpdir(), "runtime-probe-bound-drop-"));
    const guards: Map<string, FixtureDirGuard> = new Map([[failing, armFixtureDirGuard(failing)], [passing, armFixtureDirGuard(passing)]]);
    const kept = { pid: must(guards.get(failing)).pid, token: realToken(must(guards.get(failing)).pid) };
    const dropped = { pid: must(guards.get(passing)).pid, token: realToken(must(guards.get(passing)).pid) };
    try {
      expect(kept.token !== "" && dropped.token !== "", "positive control: both guards run").toBe(true);
      const failFirst = (dir: string) => { if (dir === failing) throw new Error("ps failed"); return stopFixtureProcesses(dir); };
      // verify-sec2 F3: the failed directory is kept (left out of temp-roots' afterAll removal) and named in the error. The spy keeps
      // it tracked, so this row's own root is still removed at afterAll; keepTemp itself is pinned in the row below.
      const keptDirs: string[] = [];
      let thrown: unknown;
      try { stopAndRelease([failing, passing], guards, failFirst, (dir) => { keptDirs.push(dir); return true; }); } catch (error) { thrown = error; }
      expect(thrown).toBeInstanceOf(AggregateError);
      expect(keptDirs, "only the failed directory is kept for its guard").toEqual([failing]);
      expect((thrown as AggregateError).message).toContain(`kept on disk for their armed owner-death guards: ${failing}`);
      expect(fs.existsSync(path.join(failing)), "the kept directory is still there").toBe(true);
      const bound = waitBound(5_000);
      while (realToken(dropped.pid) === dropped.token) {
        if (bound.expired()) throw waitTimedOut("the disarmed guard is still running", bound);
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(realToken(kept.pid), "the failed directory's guard is still armed").toBe(kept.token);
      expect([...guards.keys()], "only the failed directory keeps its guard").toEqual([failing]);
    } finally {
      for (const g of guards.values()) g.disarm();
    }
  }, 30_000 * MAX_LOAD_SCALE);

  it("keepTemp leaves a root this file minted out of afterAll's removal and leftover check; any other path is refused", () => {
    const root = mkTemp(path.join(os.tmpdir(), "runtime-probe-bound-kept-"));
    expect(trackedTemps(), "positive control: mkTemp tracks it").toContain(root);
    expect(keepTemp(root)).toBe(true);
    expect(trackedTemps()).not.toContain(root);
    expect(keepTemp(root), "kept once").toBe(false);
    expect(keepTemp(os.tmpdir()), "a path this file did not mint").toBe(false);
    fs.rmdirSync(root); // empty and no longer tracked: this row removes its own kept root
  });
});

describe("a row that fails before its own last lines still leaves nothing behind (workspaces-cvt)", () => {
  it("the after-row cleanup stops a hanging fake and its descendant found only by their arguments, with the start log and the identity records gone", async () => {
    const fake = fakeRuntime("hangy", "hang", "ok");
    const named = () => execFileSync("ps", ["-A", "-o", "pid=,args="], { maxBuffer: PS_LISTING_MAX_BYTES }).toString().split("\n").filter((l) => l.includes(`${fake.dir}/`));
    // The fake hangs in its own process group, as boundedProbeExec starts one; the row then stops early, as a failing row does.
    const probe = spawn(path.join(fake.dir, "hangy"), ["--version"], { detached: true, stdio: "ignore" });
    const started = waitBound(10_000);
    while (starts(fake.log).length === 0) {
      if (started.expired()) throw waitTimedOut("timed out waiting for the fake to record its start", started);
      await new Promise((r) => setTimeout(r, 25));
    }
    const [s] = starts(fake.log);
    expect(s, "positive control: the fake recorded its start").toBeDefined();
    if (s === undefined) throw new Error("probe start record missing");
    expect(s.pids.filter(exists), "positive control: the fake and its TERM-ignoring descendant are running").toEqual(s.pids);
    expect(s.pids).toContain(probe.pid);
    // The leak's case: the fake was ended before it wrote anything (here: its records removed), so only the processes' own arguments name them.
    expect(recordedIdentities(fake.dir).map((r) => r.pid).sort(), "positive control: the fake recorded both identities at spawn").toEqual([...s.pids].sort());
    expect(recordedIdentities(fake.dir).filter((r) => realToken(r.pid) !== r.token), "each recorded token is the one startToken reads").toEqual([]);
    fs.rmSync(fake.log);
    fs.rmSync(path.join(fake.dir, "ids"));
    expect(fixtureDirs, "the fixture directory is registered for the after-row cleanup").toContain(fake.dir);
    expect(stopFixtureProcesses(fake.dir).sort(), "it signals exactly the fake and its descendant").toEqual([...s.pids].sort());
    expect(await leftAfterReapBound(s), `pids ${s.pids.join(",")} group ${String(s.pgid)}`).toEqual([]);
    expect(named()).toEqual([]);
  }, 20_000 * MAX_LOAD_SCALE);

  it("a recorded pid whose start identity no longer matches (a reused pid) is left alone; with its own identity it is stopped", async () => {
    const dir = fixtureDir("runtime-probe-bound-reuse-");
    // A process that does not name the directory: only its record could select it.
    const other = spawn("sleep", ["60"], { stdio: "ignore" });
    const exited: Promise<string | null> = new Promise((resolve) => other.once("exit", (_code, signal) => { resolve(signal); }));
    const otherPid = requiredFixturePid(other.pid, "fixture process did not start");
    const token = realToken(otherPid);
    expect(token, "positive control: its start token is readable").not.toBe("");
    fs.writeFileSync(path.join(dir, "ids"), `${String(otherPid)} ${token}\n`);
    // An injected reader presents the recorded pid as reused: the same number, another start.
    const reused: TokenReader = (pid) => (pid === other.pid ? `${token}-reused` : realToken(pid));
    expect(stopFixtureProcesses(dir, reused), "a pid whose start identity changed is never signalled").toEqual([]);
    expect(signalIfProven(dir, otherPid, "SIGKILL", reused), "nor by the helper directly").toBe(false);
    expect(exists(otherPid), "the process the reused pid names is still running").toBe(true);
    expect(stopFixtureProcesses(dir), "with its recorded identity it is stopped").toEqual([other.pid]);
    expect(await exited).toBe("SIGKILL");
  });

  it("a process whose start identity changes between selection and signal (reused in between) is left alone", async () => {
    const dir = fixtureDir("runtime-probe-bound-flip-");
    // Named by its arguments (the directory), not recorded: only the check right before the signal can refuse it.
    const named = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", dir], { stdio: "ignore" });
    const exited: Promise<string | null> = new Promise((resolve) => named.once("exit", (_code, signal) => { resolve(signal); }));
    const token = realToken(must(named.pid));
    expect(token, "positive control: its start token is readable").not.toBe("");
    let reads = 0;
    // The first read (selection) sees it as it is; every later read (right before the signal) sees another start.
    const flips: TokenReader = (pid) => (pid === named.pid ? (reads++ === 0 ? token : `${token}-reused`) : realToken(pid));
    expect(stopFixtureProcesses(dir, flips), "re-checked right before the signal: not signalled").toEqual([]);
    expect(exists(must(named.pid))).toBe(true);
    expect(stopFixtureProcesses(dir), "with an unchanged identity it is stopped").toEqual([named.pid]);
    expect(await exited).toBe("SIGKILL");
  });
});

describe("boundedProbeExec leaves a descendant that closed its stdio alone, as main does", () => {
  it("a probe that exits 0 leaving a descendant with its stdio closed answers at once, and the descendant keeps running", async () => {
    const dir = fixtureDir("runtime-probe-bound-bg-");
    const log = path.join(dir, "pids");
    const script = path.join(dir, "updater");
    // Prints its version, starts a background child (same group, stdio closed: like an updater without setsid), exits 0.
    fs.writeFileSync(script, `#!${process.execPath}
${recordJs(dir)}
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", ${JSON.stringify(dir)}], { stdio: "ignore" });
record(process.pid); record(child.pid);
child.unref();
require("node:fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify({ child: child.pid }));
process.stdout.write("updater 7.8.9\\n", () => process.exit(0));
`, { mode: 0o755 });
    const started = performance.now();
    // (the same: long before a 20 s bound)
    expect(await boundedProbeExec(20_000, 300)(`${script} --version`)).toBe("updater 7.8.9\n");
    expect(performance.now() - started).toBeLessThan(10_000);
    const { child } = JSON.parse(fs.readFileSync(log, "utf8")) as { child: number };
    await new Promise((r) => setTimeout(r, 500));
    expect(exists(child), `background descendant ${String(child)}`).toBe(true);
    expect(signalIfProven(dir, child), "the background descendant, by its recorded identity").toBe(true);
    const childReaped = waitBound(REAP_BOUND_MS);
    while (exists(child)) {
      if (childReaped.expired()) throw waitTimedOut(`descendant ${String(child)} outlived the reap bound`, childReaped);
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(exists(child)).toBe(false);
  });
});

describe("RuntimeVerifier with a bounded probe", () => {
  let db: Database.Database;
  let restorePath: string | undefined;
  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    restorePath = process.env["PATH"];
  });
  afterEach(() => {
    db.close();
    process.env["PATH"] = restorePath;
  });
  const onPath = (dir: string) => { process.env["PATH"] = fixturePath(dir, path.delimiter, restorePath); };
  const verifier = (bound = fakeProbeBoundMs()) => new RuntimeVerifier({ clock: systemClock, exec: vi.fn(() => Promise.reject(new Error("exec must not run the probes"))), verifications: new SqliteRuntimeVerifications(db), probeExec: boundedProbeExec(bound, 300) });

  it("a healthy probe is unchanged: verified with its version, one start", async () => {
    const fake = fakeRuntime("codex", "ok", "ok");
    onPath(fake.dir);
    expect(await verifier().verifyCodex()).toMatchObject({ runtime: "codex", status: "verified", version: "1.2.3", error: null });
    expect(starts(fake.log).map((s) => s.arg)).toEqual(["--version"]);
  });

  it("a hung --version returns within the bound, ends the probe, records error with what happened, and doesn't try --help", async () => {
    const fake = fakeRuntime("codex", "hang", "ok");
    onPath(fake.dir);
    const bound = fakeProbeBoundMs();
    const started = performance.now();
    const result = await verifier(bound).verifyCodex();
    expect(performance.now() - started).toBeLessThan(2 * (bound + 4 * 300) + overheadMs());
    expect(starts(fake.log).map((s) => s.arg), `the fake recorded its start within the ${String(bound)} ms bound`).toEqual(["--version"]);
    expect(result).toMatchObject({ status: "error", version: null, error: `codex --version did not answer within ${withinText(bound)}; the probe was ended` });
    for (const s of starts(fake.log)) expect(await leftAfterReapBound(s), `${s.arg}: pids ${s.pids.join(",")} group ${String(s.pgid)}`).toEqual([]);
    // Persisted like any verification.
    expect(db.prepare("SELECT status FROM runtime_verifications WHERE runtime = 'codex'").get()).toEqual({ status: result.status });
  }, 20_000);

  it("a failed --version and a hung --help fallback return within the bound and end the probe", async () => {
    const fake = fakeRuntime("codex", "fail", "hang");
    onPath(fake.dir);
    const bound = fakeProbeBoundMs();
    const started = performance.now();
    const result = await verifier(bound).verifyCodex();
    expect(performance.now() - started).toBeLessThan(bound + 4 * 300 + overheadMs());
    expect(result).toMatchObject({ status: "error", version: null, error: `codex --help did not answer within ${withinText(bound)}; the probe was ended` });
    expect(starts(fake.log).map((s) => s.arg), `the fake recorded its start within the ${String(bound)} ms bound`).toEqual(["--version", "--help"]);
    for (const s of starts(fake.log)) expect(await leftAfterReapBound(s), `${s.arg}: pids ${s.pids.join(",")} group ${String(s.pgid)}`).toEqual([]);
  }, 20_000);

  it("the timeout outcome is error with the probe's own detail, for --version and --help alike", () => {
    for (const probe of ["version", "help"] as const) {
      expect(probeTimeoutOutcome("codex", probe, new ProbeTimeoutError(`codex --${probe}`, RUNTIME_PROBE_TIMEOUT_MS)))
        .toEqual({ status: "error", error: `codex --${probe} did not answer within 30 s; the probe was ended` });
    }
  });

  it("a failed --version (not a timeout) still falls back to --help, and a missing binary is still not_found", async () => {
    const fake = fakeRuntime("codex", "fail", "ok");
    onPath(fake.dir);
    expect(await verifier().verifyCodex()).toMatchObject({ status: "verified", version: null });
    expect(starts(fake.log).map((s) => s.arg)).toEqual(["--version", "--help"]);
    process.env["PATH"] = mkTemp(path.join(os.tmpdir(), "runtime-probe-bound-empty-"));
    expect(await verifier().verifyCodex()).toMatchObject({ status: "not_found", error: "codex not found" });
  });

  it("without a probe exec, the verifier probes through exec exactly as before", async () => {
    const exec = vi.fn((cmd: string) => Promise.resolve(cmd === "codex --version" ? "codex-cli 0.9.1" : ""));
    expect(await new RuntimeVerifier({ clock: systemClock, exec, verifications: new SqliteRuntimeVerifications(db) }).verifyCodex()).toMatchObject({ status: "verified", version: "0.9.1" });
    expect(exec).toHaveBeenCalledWith("codex --version");
  });
});

// workspaces-n4p: a TERM-proof fixture child outlived its run (seen once, 84 min old, its directory already removed by the file's
// afterAll), so the after-row cleanup had run and missed it. Two ways it misses, each reproduced here with private, self-ending
// fixtures (a shell loop that ignores TERM and HUP and ends by itself within 60 s, so even a missed one cannot outlive a minute):
//  - the process listing it reads (`ps -A -o pid=,args=`) passes execFileSync's 1 MiB default on a busy host (ps shows up to 128 KiB of
//    one process's arguments; a watchdog's script alone is 5.5 KiB), so the cleanup threw before it signalled anything;
//  - a fixture starts a child between the listing and its own SIGKILL, so one pass misses that child.
describe("the after-row cleanup stops every fixture process whatever the host's load (workspaces-n4p)", () => {
  const LOOP = 'trap "" TERM HUP; i=0; while [ $i -lt 300 ]; do sleep 0.2; i=$((i+1)); done';
  const namedPids = (dir: string): number[] => execFileSync("ps", ["-A", "-o", "pid=,args="], { maxBuffer: 256 << 20 }).toString().split("\n")
    .map((l) => /^\s*(\d+)\s+(.*)$/.exec(l)).filter((m): m is RegExpExecArray => m !== null)
    .filter((m) => Number(m[1]) !== process.pid && namesDir(must(m[2]), dir)).map((m) => Number(m[1]));
  /** Waits until `left()` is empty; gives up through waitTimedOut, naming what is left. */
  const untilNone = async (left: () => number[], what: string): Promise<void> => {
    const bound = waitBound(REAP_BOUND_MS);
    while (left().length > 0) {
      if (bound.expired()) throw waitTimedOut(`${what} still running: ${left().join(",")}`, bound);
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  it("a process listing over 1 MiB (processes with long arguments) does not stop the cleanup", async () => {
    const dir = fixtureDir("runtime-probe-bound-wide-");
    // Nine processes that each show ps's full 128 KiB of arguments: the listing is over 1 MiB from these alone.
    const pad = "x".repeat(130_000);
    const loops = Array.from({ length: 9 }, () => spawn("/bin/sh", ["-c", LOOP, "n4p", dir, pad], { stdio: "ignore" }));
    const listing = execFileSync("ps", ["-A", "-o", "pid=,args="], { maxBuffer: 256 << 20 }).length;
    expect(listing, "positive control: the listing is over execFileSync's 1 MiB default").toBeGreaterThan(1 << 20);
    expect(namedPids(dir).sort(), "positive control: all nine name the directory").toEqual(loops.map((p) => must(p.pid)).sort());
    expect(stopFixtureProcesses(dir).sort()).toEqual(loops.map((p) => must(p.pid)).sort());
    await untilNone(() => loops.map((p) => must(p.pid)).filter(exists), "the long-argument fixtures");
  }, 20_000 * MAX_LOAD_SCALE);

  it("one directory's cleanup failing does not leave the next directory's processes running, and the failure is still thrown", async () => {
    const dirs = [fixtureDir("runtime-probe-bound-fail-"), fixtureDir("runtime-probe-bound-next-")];
    const loop = spawn("/bin/sh", ["-c", LOOP, "n4p", must(dirs[1])], { stdio: "ignore" });
    expect(namedPids(must(dirs[1])), "positive control: the second directory's fixture runs").toEqual([loop.pid]);
    const failFirst = (dir: string) => { if (dir === dirs[0]) throw new Error("the first directory's cleanup failed"); return stopFixtureProcesses(dir); };
    expect(() => { stopEveryFixture(dirs, failFirst); }).toThrow(/failed for 1 of 2 fixture directories/);
    await untilNone(() => namedPids(must(dirs[1])), "the second directory's fixture");
  });

  it("a fixture that keeps starting TERM-proof children leaves none behind: the cleanup passes again until a pass finds nothing new", async () => {
    const dir = fixtureDir("runtime-probe-bound-spawner-");
    const script = path.join(dir, "spawner");
    // Starts a TERM-proof child every 20 ms for 2 s (each child names the directory), and ignores TERM itself.
    fs.writeFileSync(script, `#!${process.execPath}
process.on("SIGTERM", () => {}); process.on("SIGHUP", () => {});
const { spawn } = require("node:child_process");
const until = Date.now() + 2000;
const t = setInterval(() => { if (Date.now() > until) return clearInterval(t); spawn("/bin/sh", ["-c", ${JSON.stringify(LOOP)}, "n4p", ${JSON.stringify(dir)}], { stdio: "ignore" }).unref(); }, 20);
setTimeout(() => process.exit(0), 60000);
`, { mode: 0o755 });
    const spawner = spawn(script, [], { stdio: "ignore" });
    const ready = waitBound(10_000);
    while (namedPids(dir).length < 6) {
      if (ready.expired()) throw waitTimedOut("timed out waiting for the spawner's children", ready);
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(exists(must(spawner.pid)), "positive control: the spawner is still starting children").toBe(true);
    stopFixtureProcesses(dir);
    // Nothing that names the directory may remain: a child started during the cleanup's pass is found by the next.
    await untilNone(() => namedPids(dir), "processes naming the spawner's directory");
  }, 20_000 * MAX_LOAD_SCALE);
});

// workspaces-8w5l (review V7): ending the probe's group is itself fallible; the probe still answers its timeout and nothing is left unhandled.
describe("boundedProbeExec answers its timeout when ending the group fails", () => {
  it("rejects with ProbeTimeoutError, not hangs, when the group stop rejects, and reports no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", listener);
    let stops = 0;
    const exec = boundedProbeExec(50, 50, { stopGroup: () => { stops++; return Promise.reject(new Error("cannot end the group")); } });
    try {
      await expect(exec("sleep 1")).rejects.toBeInstanceOf(ProbeTimeoutError);
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      process.off("unhandledRejection", listener);
    }
    expect(stops).toBe(1);
    expect(unhandled).toEqual([]);
  });
});

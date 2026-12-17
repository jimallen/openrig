// workspaces-2l5: a fixture directory's owner-death guard (test/helpers/fixture-dir-guard.ts). runtime-probe-bound.test.ts stops its
// fixtures' TERM-proof processes after each row, but a worker killed outright runs no afterEach. These rows kill the owner outright and
// require that nothing proven to be the directory's remains, and that what is not proven (a reused pid's record, a process that started
// before the owner, a selection over the cap) is left alone.
import { afterEach, describe, expect, it } from "vitest";
import { fixtureNumberText } from "./helpers/fixture-number-text.js";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { armFixtureDirGuard, type FixtureDirGuard } from "./helpers/fixture-dir-guard.js";
import { hasProcFs, startToken } from "./helpers/orphan-reaper.js";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.join(here, "fixtures", "fixture-dir-guard-kill-worker.mts");
const source = hasProcFs() ? "proc" : "ps";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TERM_PROOF = "process.on('SIGTERM',()=>{});process.on('SIGHUP',()=>{});setInterval(()=>{},1000)";

interface Id { pid: number; token: string }
const idOf = (pid: number | undefined): Id => ({ pid: pid ?? -1, token: pid === undefined ? "" : startToken(pid, source) });
const same = (id: Id): boolean => id.token !== "" && startToken(id.pid, source) === id.token;
const spawnText = (value: string | null | undefined): string => value ?? "";
const argsOf = (pid: number): string => spawnText(spawnSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" }).stdout).trim();
/** Whether a process's arguments name `dir` (a unique mkdtemp path) as a whole argument or a path under it. */
const namesDir = (args: string, dir: string): boolean => ` ${args} `.includes(` ${dir} `) || ` ${args}`.includes(` ${dir}/`);
const namingDir = (dir: string): number[] => spawnSync("ps", ["-A", "-o", "pid=,args="], { encoding: "utf8", maxBuffer: 256 << 20 }).stdout
  .split("\n").map((l) => /^\s*(\d+)\s+(.*)$/.exec(l)).filter((m): m is RegExpExecArray => m !== null)
  .filter((m) => namesDir(must(m[2]), dir)).map((m) => Number(m[1]));
type TokenReader = (pid: number) => string;
const realToken: TokenReader = (pid) => startToken(pid, source);

/**
 * verify-sec2 F1: the row cleanup's fallback for a process it never identified (a row that failed early). A pid from a listing is no
 * proof on its own (it can be reused by the time of the signal), so each is selected with its start token and, right before its SIGKILL,
 * must still have that token and still name the directory, as the guard and runtime-probe-bound's signalIfProven require. Never this
 * process. Returns the pids signalled.
 */
function stopNamingDir(dir: string, readToken: TokenReader = realToken, list: (d: string) => number[] = namingDir): number[] {
  const signalled: number[] = [];
  for (const pid of list(dir)) {
    if (pid === process.pid || pid <= 1) continue;
    const token = readToken(pid);
    if (!token) continue;
    if (readToken(pid) !== token || !namesDir(argsOf(pid), dir)) continue;
    try { process.kill(pid, "SIGKILL"); signalled.push(pid); } catch { /* gone */ }
  }
  return signalled;
}

/** Every process a row started, by identity: the cleanup signals a pid only while it is still that process. */
const owned: Id[] = [];
const dirs: string[] = [];
const guards: FixtureDirGuard[] = [];
const workers: ChildProcess[] = [];
afterEach(() => {
  for (const w of workers.splice(0)) if (w.exitCode === null && w.signalCode === null) w.kill("SIGKILL");
  for (const g of guards.splice(0)) g.disarm();
  for (const id of owned.splice(0)) if (same(id)) { try { process.kill(id.pid, "SIGKILL"); } catch { /* gone */ } }
  // A row that failed before it identified every fixture process: what still names one of its own directories (a unique mkdtemp path).
  for (const d of dirs) stopNamingDir(d);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const own = (pid: number | undefined): Id => { const id = idOf(pid); owned.push(id); return id; };
const mkDir = (): string => { const d = mkdtempSync(path.join(os.tmpdir(), "fixture-dir-guard-")); dirs.push(d); return d; };
const startedReady = async (ids: Id[]): Promise<void> => {
  const bound = waitBound(5_000);
  while (ids.some((id) => id.token === "")) {
    if (bound.expired()) throw waitTimedOut("a fixture process had no start token", bound);
    await sleep(20);
    for (const id of ids) if (id.token === "") id.token = startToken(id.pid, source);
  }
};
/** Waits until none of `ids` is still its process; past the bound it fails, naming each one left with its arguments. */
const untilGone = async (ids: Id[], withinMs: number, what: string): Promise<void> => {
  const bound = waitBound(withinMs);
  while (ids.some(same)) {
    if (bound.expired()) throw waitTimedOut(`${what} still running: ${ids.filter(same).map((id) => `${String(id.pid)}: ${argsOf(id.pid)}`).join("; ")}`, bound);
    await sleep(100);
  }
};
/** A stand-in owner: a plain child, killed outright by the row. */
const standInOwner = (): ChildProcess => {
  const p = spawn("sleep", ["600"], { stdio: "ignore" });
  own(p.pid);
  return p;
};
const killOutright = async (p: ChildProcess): Promise<void> => {
  p.kill("SIGKILL");
  if (p.exitCode === null && p.signalCode === null) await new Promise((r) => p.once("exit", r));
};

describe("a fixture directory's owner-death guard (workspaces-2l5)", () => {
  it("a test worker killed outright leaves none of its fixture's processes behind; a process with no proof is left alone", async () => {
    const workerDir = mkDir();
    const worker = spawn(process.execPath, ["--import", "tsx", WORKER], { cwd: here, env: { ...process.env, FIXTURE_DIR_GUARD_WORKER_DIR: workerDir }, stdio: ["ignore", "pipe", "pipe"] });
    workers.push(worker);
    let stderr = "";
    worker.stderr.setEncoding("utf8").on("data", (c: string) => { stderr += c; });
    const lines: string[] = [];
    createInterface({ input: worker.stdout }).on("line", (l) => lines.push(l));
    const bound = waitBound(30_000);
    interface Ready { pid: number; dir: string; guard: number; recorded: number; named: number; fake: number; bystander: number }
    let ready: Ready | undefined;
    while (!ready) {
      const line = lines.find((l) => l.includes('"ready"'));
      if (line) ready = JSON.parse(line) as Ready;
      else if (worker.exitCode !== null || bound.expired()) throw waitTimedOut(`worker not ready (exit ${fixtureNumberText(worker.exitCode)}); stderr: ${stderr}`, bound);
      else await sleep(25);
    }
    expect(ready.dir, "the worker armed the directory the row made").toBe(workerDir);
    const bystander = own(ready.bystander);
    const guard = own(ready.guard);
    const fixtures = [own(ready.recorded), own(ready.named), own(ready.fake)];
    // The fake's own child: found by the directory in its arguments once the fake has started it.
    const childBound = waitBound(10_000);
    let fakeChild: Id | undefined;
    while (!fakeChild) {
      const pid = namingDir(ready.dir).find((p) => p !== ready.guard && p !== ready.pid && !fixtures.some((f) => f.pid === p));
      if (pid !== undefined) fakeChild = own(pid);
      else if (childBound.expired()) throw waitTimedOut("the fake's child never started", childBound);
      else await sleep(25);
    }
    fixtures.push(fakeChild);
    expect(fixtures.every(same), "positive control: every fixture process runs before the worker dies").toBe(true);
    expect(same(bystander), "positive control: the bystander runs").toBe(true);
    expect(same(guard), "positive control: the guard is armed").toBe(true);
    expect(argsOf(ready.guard), "the guard's own arguments never name the directory").not.toContain(ready.dir);

    await killOutright(worker);
    expect(worker.signalCode).toBe("SIGKILL");

    await untilGone(fixtures, 10_000, "fixture processes left after the worker was killed:");
    expect(namingDir(ready.dir), "processes still naming the fixture directory").toEqual([]);
    await untilGone([guard], 5_000, "the guard, after its sweep:");
    expect(same(bystander), "a process with neither proof (its record's token is not its own; it does not name the directory) is left alone").toBe(true);
  }, 60_000 * MAX_LOAD_SCALE);

  it("a process that names the directory but started before the owner is left alone; one started after it is stopped", async () => {
    const dir = mkDir();
    const early = spawn("/bin/sh", ["-c", 'trap "" TERM HUP; while :; do sleep 0.2; done', "fixture", dir], { stdio: "ignore" });
    const earlyId = own(early.pid);
    await startedReady([earlyId]);
    // proc tokens are 1/100 s ticks, ps tokens whole seconds: the owner must start in a later tick or second than `early`.
    await sleep(source === "proc" ? 50 : 1_100);
    const owner = standInOwner();
    await sleep(source === "proc" ? 50 : 1_100);
    const late = spawn("/bin/sh", ["-c", 'trap "" TERM HUP; while :; do sleep 0.2; done', "fixture", dir], { stdio: "ignore" });
    const lateId = own(late.pid);
    await startedReady([lateId]);
    guards.push(armFixtureDirGuard(dir, { ownerPid: owner.pid }));
    await killOutright(owner);
    await untilGone([lateId], 10_000, "the process started after the owner:");
    expect(same(earlyId), "the process that started before the owner is never signalled").toBe(true);
  }, 30_000 * MAX_LOAD_SCALE);

  it("a pass that selects more than the cap signals none, and says so once", async () => {
    const dir = mkDir();
    const owner = standInOwner();
    const ids = Array.from({ length: 3 }, () => own(spawn(process.execPath, ["-e", TERM_PROOF, dir], { stdio: "ignore" }).pid));
    await startedReady(ids);
    const errFile = path.join(dir, "guard-stderr");
    const fd = openSync(errFile, "w");
    let guard: FixtureDirGuard;
    try { guard = armFixtureDirGuard(dir, { ownerPid: owner.pid, maxSelected: 2, stderrFd: fd }); } finally { closeSync(fd); }
    guards.push(guard);
    const guardId = own(guard.pid);
    await killOutright(owner);
    await untilGone([guardId], 10_000, "the guard, after its sweep:");
    expect(ids.every(same), "all three over the cap of 2 are left running").toBe(true);
    expect(readFileSync(errFile, "utf8")).toBe("fixture guard: 3 processes selected, more than the cap of 2; signalling none\n");
  }, 30_000 * MAX_LOAD_SCALE);

  it("a recorded pid is stopped only with its own start token; control: the same pid recorded with its token is stopped", async () => {
    const dir = mkDir();
    const owner = standInOwner();
    const wrong = own(spawn(process.execPath, ["-e", TERM_PROOF], { stdio: "ignore" }).pid);
    const right = own(spawn(process.execPath, ["-e", TERM_PROOF], { stdio: "ignore" }).pid);
    await startedReady([wrong, right]);
    appendFileSync(path.join(dir, "ids"), `${String(wrong.pid)} 1\n${String(right.pid)} ${right.token}\n`);
    guards.push(armFixtureDirGuard(dir, { ownerPid: owner.pid }));
    await killOutright(owner);
    await untilGone([right], 10_000, "the process recorded with its own token:");
    expect(same(wrong), "a record whose token is not the process's own is no proof").toBe(true);
  }, 30_000 * MAX_LOAD_SCALE);

  it("while the owner lives the guard signals nothing, and disarm() stops the guard", async () => {
    const dir = mkDir();
    const fixture = own(spawn(process.execPath, ["-e", TERM_PROOF, dir], { stdio: "ignore" }).pid);
    await startedReady([fixture]);
    const guard = armFixtureDirGuard(dir);
    guards.push(guard);
    const guardId = own(guard.pid);
    await sleep(1_000);
    expect(same(fixture), "the owner (this worker) lives: nothing is signalled").toBe(true);
    expect(same(guardId), "positive control: the guard is armed").toBe(true);
    guard.disarm();
    await untilGone([guardId], 5_000, "the guard, after disarm():");
    expect(same(fixture), "disarming signals nothing of the directory's").toBe(true);
  }, 30_000 * MAX_LOAD_SCALE);

  it("the row cleanup's fallback signals a listed pid only while it keeps its start token and still names the directory (verify-sec2 F1)", async () => {
    const dir = mkDir();
    const named = own(spawn(process.execPath, ["-e", TERM_PROOF, dir], { stdio: "ignore" }).pid);
    await startedReady([named]);
    // Reused between selection and signal: the second read of its token differs, so it is not signalled.
    let reads = 0;
    const flips: TokenReader = (pid) => (pid === named.pid && ++reads > 1 ? "reused" : realToken(pid));
    expect(stopNamingDir(dir, flips), "a token that changed before the signal").toEqual([]);
    expect(same(named), "it is left running").toBe(true);
    expect(stopNamingDir(dir), "control: with an unchanged token it is signalled").toEqual([named.pid]);
  }, 30_000 * MAX_LOAD_SCALE);

  it("the fallback refuses a listed pid whose arguments do not name the directory", async () => {
    const dir = mkDir();
    const other = own(spawn(process.execPath, ["-e", TERM_PROOF, "fixture-dir-guard-other"], { stdio: "ignore" }).pid);
    await startedReady([other]);
    expect(stopNamingDir(dir, realToken, () => [other.pid])).toEqual([]);
    expect(same(other)).toBe(true);
  }, 30_000 * MAX_LOAD_SCALE);
});

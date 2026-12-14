// workspaces-bwl (verify-sec2's nit at workspaces-2l5): the failed-stop path end to end, in one committed row. A real vitest run of
// fixtures/failed-fixture-stop/ makes a fixture directory with its owner-death guard and a child only the directory's ids file
// proves; the row's afterEach runs the shared cleanup (fixture-cleanup.ts stopAndRelease, keep = temp-roots' keepTemp) with a stop
// that fails, then temp-roots' real afterAll runs and the worker exits. The directory must survive afterAll, the error must name
// it, and the guard must reap the child. Control: the same run with a stop that succeeds disarms the guard, so the child is left
// (and afterAll removes the directory): the reaping is the armed guard's, not something else in the run.
import { spawn, type ChildProcess } from "node:child_process";
import { fixtureNumberText } from "./helpers/fixture-number-text.js";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { hasProcFs, startToken } from "./helpers/orphan-reaper.js";
import { mkTemp } from "./helpers/temp-roots.js";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "./helpers/wait-timeout.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const VITEST = path.join(path.dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs");
const CONFIG = path.join(here, "fixtures", "failed-fixture-stop", "vitest.config.mts");
const source = hasProcFs() ? "proc" : "ps";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Report { dir: string; child: number; token: string; guard: number; guardToken: string }
const same = (pid: number, token: string): boolean => token !== "" && startToken(pid, source) === token;

/** What a row started, by identity: afterEach signals a pid only while it is still that process. */
const owned: { pid: number; token: string }[] = [];
const runners: ChildProcess[] = [];
afterEach(() => {
  for (const r of runners.splice(0)) if (r.exitCode === null && r.signalCode === null) r.kill("SIGKILL");
  for (const { pid, token } of owned.splice(0)) if (same(pid, token)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
});

async function innerRun(mode: "fail" | "pass"): Promise<{ code: number | null; output: string; report: Report; error: string | null }> {
  const base = mkTemp(path.join(os.tmpdir(), "failed-fixture-stop-"));
  const reportPath = path.join(base, "report.json");
  // The inner run is a run of its own.
  const env: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST"))), FAILED_STOP_BASE: base, FAILED_STOP_REPORT: reportPath, FAILED_STOP_MODE: mode };
  const runner = spawn(process.execPath, [VITEST, "run", "--config", CONFIG], { cwd: here, env, stdio: ["ignore", "pipe", "pipe"] });
  runners.push(runner);
  let output = "";
  runner.stdout.setEncoding("utf8").on("data", (c: string) => { output += c; });
  runner.stderr.setEncoding("utf8").on("data", (c: string) => { output += c; });
  const bound = waitBound(60_000);
  while (runner.exitCode === null && runner.signalCode === null) {
    if (bound.expired()) throw waitTimedOut(`the inner vitest run did not end; output: ${output.slice(-2000)}`, bound);
    await sleep(50);
  }
  if (!fs.existsSync(reportPath)) throw new Error(`the inner run wrote no report; exit ${fixtureNumberText(runner.exitCode)}; output: ${output.slice(-2000)}`);
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8")) as Report;
  owned.push({ pid: report.child, token: report.token }, { pid: report.guard, token: report.guardToken });
  const errorPath = `${reportPath}.error`;
  return { code: runner.exitCode, output, report, error: fs.existsSync(errorPath) ? fs.readFileSync(errorPath, "utf8") : null };
}

async function untilGone(pid: number, token: string, withinMs: number, what: string): Promise<void> {
  const bound = waitBound(withinMs);
  while (same(pid, token)) {
    if (bound.expired()) throw waitTimedOut(`${what} (pid ${String(pid)}) is still running`, bound);
    await sleep(100);
  }
}

describe("a fixture directory whose stop failed is kept through afterAll and its guard reaps (workspaces-bwl)", () => {
  it("the failed stop keeps the directory and its ids file through temp-roots' afterAll, names it, and the guard reaps the child", async () => {
    const { code, output, report, error } = await innerRun("fail");
    expect(report.token, "positive control: the child was recorded with its start token").not.toBe("");
    expect(code, "the inner run fails: its afterEach threw the cleanup failure").not.toBe(0);
    expect(output, "positive control: the inner run reports the stand-in failure").toContain("stand-in: the ps listing failed");
    expect(error).toContain(`kept on disk for their armed owner-death guards: ${report.dir}`);
    expect(fs.existsSync(path.join(report.dir, "ids")), "the kept directory and its ids file survived afterAll").toBe(true);
    expect(output, "temp-roots' afterAll did not count the kept root as a leftover").not.toContain("temp roots left behind");
    await untilGone(report.child, report.token, 10_000, "the recorded-only child");
    await untilGone(report.guard, report.guardToken, 10_000, "the guard, after its sweep");
  }, 120_000 * MAX_LOAD_SCALE);

  it("control: a stop that succeeds disarms the guard, so afterAll removes the directory and nothing reaps the child", async () => {
    const { code, output, report, error } = await innerRun("pass");
    expect(code, `the inner run passes; output: ${output.slice(-1500)}`).toBe(0);
    expect(error, "no cleanup failure was thrown").toBeNull();
    expect(fs.existsSync(report.dir), "afterAll removed the directory").toBe(false);
    await sleep(2_000); // well past the guard's 200 ms poll: had it stayed armed it would have swept by now
    expect(same(report.child, report.token), "the child is left running: no armed guard was there to reap it").toBe(true);
    expect(same(report.guard, report.guardToken), "the guard was disarmed (stopped)").toBe(false);
  }, 120_000 * MAX_LOAD_SCALE);
});

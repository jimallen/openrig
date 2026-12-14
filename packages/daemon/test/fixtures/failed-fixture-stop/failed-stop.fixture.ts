// workspaces-bwl: one fixture directory, as runtime-probe-bound.test.ts makes them (mkTemp, its owner-death guard armed by this
// worker), with a TERM-proof child that only the directory's ids file proves (its arguments do not name the directory). The
// row's afterEach runs the shared cleanup (fixture-cleanup.ts stopAndRelease, keep = temp-roots' keepTemp) with a stop that
// fails (FAILED_STOP_MODE=fail) or succeeds (pass); then temp-roots' own afterAll runs, and the worker exits.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, it } from "vitest";
import { requiredFixturePid } from "../../helpers/required-fixture-pid.js";
import { stopAndRelease } from "../../helpers/fixture-cleanup.js";
import { armFixtureDirGuard, type FixtureDirGuard } from "../../helpers/fixture-dir-guard.js";
import { hasProcFs, startToken } from "../../helpers/orphan-reaper.js";
import { mkTemp } from "../../helpers/temp-roots.js";

const base = process.env["FAILED_STOP_BASE"] ?? "";
const report = process.env["FAILED_STOP_REPORT"] ?? "";
const mode = process.env["FAILED_STOP_MODE"];
if (!path.isAbsolute(base) || !path.isAbsolute(report) || (mode !== "fail" && mode !== "pass")) {
  throw new Error("set FAILED_STOP_BASE, FAILED_STOP_REPORT (absolute) and FAILED_STOP_MODE=fail|pass");
}
const source = hasProcFs() ? "proc" : "ps";
const TERM_PROOF = "process.on('SIGTERM',()=>{});process.on('SIGHUP',()=>{});setInterval(()=>{},1000)";
const dirs: string[] = [];
const guards: Map<string, FixtureDirGuard> = new Map();

afterEach(() => {
  try {
    stopAndRelease(dirs.splice(0), guards, () => { if (mode === "fail") throw new Error("stand-in: the ps listing failed"); });
  } catch (error) {
    // vitest prints an AggregateError's inner errors, not its own message (which names the kept directories): keep it for the row.
    fs.writeFileSync(`${report}.error`, error instanceof Error ? error.message : String(error));
    throw error;
  }
});

it("a fixture directory whose child only its ids file proves", async () => {
  const dir = mkTemp(path.join(base, "fixture-"));
  dirs.push(dir);
  const guard = armFixtureDirGuard(dir);
  guards.set(dir, guard);
  const child = spawn(process.execPath, ["-e", TERM_PROOF], { stdio: "ignore", detached: true });
  const childPid = requiredFixturePid(child.pid, "fixture child did not start");
  child.unref();
  let token = "";
  for (let i = 0; i < 100 && token === ""; i++) {
    token = startToken(childPid, source);
    if (token === "") await new Promise((r) => setTimeout(r, 20));
  }
  fs.appendFileSync(path.join(dir, "ids"), `${String(childPid)} ${token}\n`);
  fs.writeFileSync(report, JSON.stringify({ dir, child: childPid, token, guard: guard.pid, guardToken: startToken(guard.pid, source) }));
});

// workspaces-2l5: a stand-in test worker for fixture-dir-guard.test.ts. It does what runtime-probe-bound.test.ts's fixtureDir does
// (a fresh directory, its owner-death guard armed by this process, the owner) and then starts TERM-proof fixture processes of the
// two proven kinds, plus one it must leave alone. The row SIGKILLs it, so no afterEach of its own could run. The row makes the
// directory (so its own cleanup removes only what it made) and passes it in the environment, never the arguments, as a worker's
// arguments never name its fixture directories.
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { armFixtureDirGuard } from "../helpers/fixture-dir-guard.js";
import { hasProcFs, startToken } from "../helpers/orphan-reaper.js";
import { must } from "../helpers/must.js";

const source = hasProcFs() ? "proc" : "ps";
const dir = process.env["FIXTURE_DIR_GUARD_WORKER_DIR"] ?? "";
if (!isAbsolute(dir)) throw new Error("the row passes the fixture directory in FIXTURE_DIR_GUARD_WORKER_DIR");
const guard = armFixtureDirGuard(dir);
const TERM_PROOF = "process.on('SIGTERM',()=>{});process.on('SIGHUP',()=>{});setInterval(()=>{},1000)";
const record = (pid: number, token: string) => {
  appendFileSync(join(dir, "ids"), `${String(pid)} ${token}\n`);
};

// Recorded at spawn with its start token; its arguments do not name the directory.
const recorded = spawn(process.execPath, ["-e", TERM_PROOF], { stdio: "ignore", detached: true });
recorded.unref();
// Not recorded; its arguments name the directory, as every fixture child is passed it.
const named = spawn("/bin/sh", ["-c", 'trap "" TERM HUP; while :; do sleep 0.2; done', "fixture", dir], { stdio: "ignore", detached: true });
named.unref();
// A fake under the directory that starts its own TERM-proof child, passed the directory (the runtime-probe-bound "hang" shape).
const fake = join(dir, "fake");
writeFileSync(fake, `const { spawn } = require("node:child_process");\nprocess.on("SIGTERM", () => {});\nspawn(process.execPath, ["-e", ${JSON.stringify(TERM_PROOF)}, ${JSON.stringify(dir)}], { stdio: "ignore" }).unref();\nsetInterval(() => {}, 1000);\n`);
const fakeProc = spawn(process.execPath, [fake], { stdio: "ignore", detached: true });
fakeProc.unref();
// Left alone: started after the owner, but neither recorded with its own token nor naming the directory. The ids file names its pid
// with a token it does not have (a reused pid's record).
const bystander = spawn(process.execPath, ["-e", TERM_PROOF, "fixture-dir-guard-bystander"], { stdio: "ignore", detached: true });
bystander.unref();

const tok = (pid: number | undefined) => (pid === undefined ? "" : startToken(pid, source));
for (let i = 0; i < 100 && [recorded, named, fakeProc, bystander].some((p) => tok(p.pid) === ""); i++) await new Promise((r) => setTimeout(r, 20));
record(must(recorded.pid), tok(recorded.pid));
record(must(bystander.pid), "1");

process.stdout.write(`${JSON.stringify({
  type: "ready", pid: process.pid, dir, guard: guard.pid,
  recorded: recorded.pid, named: named.pid, fake: fakeProc.pid, bystander: bystander.pid,
})}\n`);
setInterval(() => { return; }, 60_000);

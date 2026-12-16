// workspaces-gy8r PR-A threat line: "in scope the daemon running the configured seat_tasks command with shell interpretation, unbounded time or
// output, or reading a failure/timeout/garbage as 'unrepresented'". The process cases run a small node script in a temp folder;
// the exit-reason helper is also exercised with malformed statuses that a normal child does not emit.

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logicalId } from "../src/domain/logical-id.js";
import { commandExitFailureReason, commandSeatTasks, readAnswer } from "../src/adapters/command-seat-tasks.js";
import { parseSeatTasksCommand } from "../src/domain/seat-tasks/seat-tasks-command.js";
import type { TaskSeat } from "../src/domain/seat-tasks/seat-tasks.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { mkTemp } from "./helpers/temp-roots.js";
import { stopAndRelease } from "./helpers/fixture-cleanup.js";
import { hasProcFs, startToken } from "./helpers/orphan-reaper.js";
import { armFixtureDirGuard, type FixtureDirGuard } from "./helpers/fixture-dir-guard.js";
import { must } from "./helpers/must.js";

const SEAT: TaskSeat = { rigName: "openrig", logicalId: logicalId("build.impl"), sessionName: "build-impl@openrig" };
let dir = "";

const TOKEN_SOURCE = hasProcFs() ? "proc" : "ps";
type TokenReader = (pid: number) => string;
const realToken: TokenReader = (pid) => startToken(pid, TOKEN_SOURCE);

/** workspaces-5edg9: per-row fixture directories + owner-death guards (house pattern from runtime-probe-bound.test.ts). */
const fixtureDirs: string[] = [];
const fixtureGuards: Map<string, FixtureDirGuard> = new Map();
function fixtureDir(prefix: string): string {
  const rowDir = mkTemp(join(tmpdir(), prefix));
  fixtureDirs.push(rowDir);
  fixtureGuards.set(rowDir, armFixtureDirGuard(rowDir));
  return rowDir;
}

/** Fixture preamble: `record(pid)` appends `<pid> <startToken>` to `<rowDir>/ids` at spawn, matching orphan-reaper's startToken. */
const recordJs = (rowDir: string): string => `
const __ids = ${JSON.stringify(join(rowDir, "ids"))};
const __tok = (pid) => {
  try { const s = require("node:fs").readFileSync("/proc/" + pid + "/stat", "utf8"); const f = s.slice(s.lastIndexOf(")") + 2).split(" ")[19] || ""; return /^\\d+$/.test(f) ? f : ""; }
  catch { try { return require("node:child_process").execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C" } }).toString().trim().replace(/\\s+/g, " "); } catch { return ""; } }
};
const record = (pid) => { const t = __tok(pid); if (t) require("node:fs").appendFileSync(__ids, pid + " " + t + "\\n"); };
`;

function recordedIdentities(rowDir: string): { pid: number; token: string }[] {
  let text: string;
  try { text = readFileSync(join(rowDir, "ids"), "utf8"); } catch { return []; }
  return text.split("\n")
    .map((l) => /^(\d+) (.+)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), token: must(m[2]) }));
}

const namesDir = (args: string, rowDir: string): boolean => {
  const escaped = rowDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|\\s)${escaped}(/\\S*)?(\\s|$)`).test(args);
};

const argsOf = (pid: number): string => {
  const r = spawnSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "";
};

const PS_LISTING_MAX_BYTES = 256 * 1024 * 1024;
const processArgs = (): { pid: number; args: string }[] =>
  execFileSync("ps", ["-A", "-o", "pid=,args="], { maxBuffer: PS_LISTING_MAX_BYTES }).toString().split("\n")
    .map((l) => /^\s*(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), args: must(m[2]) }));

const STOP_PASSES = 20;

/**
 * Signal `pid` ONLY with proof that a fixture in `rowDir` started it, re-verified immediately before the signal
 * (workspaces-5edg9 / verify-qa F1, matching runtime-probe-bound.test.ts `signalIfProven`):
 * - never this process, never pid <= 1, never a blind `-pid` group kill;
 * - dead pids (`readToken(pid) === ""`) are skipped without signalling;
 * - proof requires either matching `<pid> <startToken>` in `<rowDir>/ids` OR live argv naming `rowDir` (with a valid startToken).
 */
function signalIfProven(
  rowDir: string,
  pid: number,
  signal: NodeJS.Signals = "SIGKILL",
  readToken: TokenReader = realToken,
  expectToken?: string,
): boolean {
  if (pid === process.pid || !Number.isInteger(pid) || pid <= 1) return false;
  const now = readToken(pid);
  if (!now || (expectToken !== undefined && now !== expectToken)) return false;
  const recorded = recordedIdentities(rowDir).some((r) => r.pid === pid && r.token === now);
  if (!recorded && !namesDir(argsOf(pid), rowDir)) return false;
  try { process.kill(pid, signal); return true; } catch { return false; }
}

function stopFixtureProcesses(rowDir: string, readToken: TokenReader = realToken): number[] {
  const signalled: Set<number> = new Set();
  const seen: Set<number> = new Set();
  for (let pass = 0; pass < STOP_PASSES; pass++) {
    const selected: Map<number, string> = new Map();
    for (const { pid, token } of recordedIdentities(rowDir)) {
      if (pid !== process.pid && pid > 1 && !seen.has(pid) && readToken(pid) === token) {
        selected.set(pid, token);
      }
    }
    for (const { pid, args } of processArgs()) {
      if (pid === process.pid || pid <= 1 || seen.has(pid) || selected.has(pid) || !namesDir(args, rowDir)) continue;
      const token = readToken(pid);
      if (token) selected.set(pid, token);
    }
    if (selected.size === 0) break;
    for (const [pid, token] of selected) {
      seen.add(pid);
      if (signalIfProven(rowDir, pid, "SIGKILL", readToken, token)) signalled.add(pid);
    }
  }
  return [...signalled];
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(condition: () => boolean, baseMs: number, description: string): Promise<void> {
  const bound = waitBound(baseMs);
  while (!condition()) {
    if (bound.expired()) throw waitTimedOut(description, bound);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * Self-terminating hang helper for fixture scripts and their descendants: stays alive well past
 * the 1500 ms test bound while the test worker is alive (never weakening product timeout proofs),
 * and exits within 250 ms if the vitest worker dies abruptly (defense-in-depth alongside armFixtureDirGuard).
 */
function guardedIdleExpr(workerPid: number, maxMs = 60_000): string {
  return `setInterval(() => { try { process.kill(${String(workerPid)}, 0); } catch { process.exit(0); } }, 250); setTimeout(() => process.exit(0), ${String(maxMs)});`;
}

const scriptIn = (targetDir: string, name: string, body: string): string => {
  const p = join(targetDir, name);
  writeFileSync(p, `#!${process.execPath}\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
};
const script = (name: string, body: string): string => scriptIn(dir, name, body);
const source = (argv: string[], extra: { timeoutMs?: number; maxOutputBytes?: number } = {}) =>
  commandSeatTasks({ setting: () => parseSeatTasksCommand(JSON.stringify(argv)), ...extra });

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "gy8r-cmd-"));
});
afterEach(() => {
  stopAndRelease(fixtureDirs.splice(0), fixtureGuards, stopFixtureProcesses);
});
afterAll(() => {
  stopAndRelease(fixtureDirs.splice(0), fixtureGuards, stopFixtureProcesses);
  if (dir.startsWith(join(tmpdir(), "gy8r-cmd-"))) rmSync(dir, { recursive: true, force: true });
});

describe("commandSeatTasks (workspaces-gy8r)", () => {
  it("reads a JSON array of task references, and passes the seat's session name, rig and logical id as three arguments", async () => {
    const p = script("ok.js", `require("fs").writeFileSync(${JSON.stringify(join("__DIR__", "args.json"))}.replace("__DIR__", process.argv[2]), JSON.stringify(process.argv.slice(3))); process.stdout.write(JSON.stringify(["workspaces-gy8r"]));`);
    expect(await source([p, dir]).tasksRepresenting(SEAT)).toEqual({ kind: "known", tasks: ["workspaces-gy8r"] });
    expect(JSON.parse(readFileSync(join(dir, "args.json"), "utf8"))).toEqual(["build-impl@openrig", "openrig", "build.impl"]);
  });

  it("reads `[]` as no tasks: the only answer that can make a seat unrepresented", async () => {
    const p = script("none.js", `process.stdout.write("[]");`);
    expect(await source([p]).tasksRepresenting(SEAT)).toEqual({ kind: "known", tasks: [] });
  });

  it("runs no shell: shell syntax in the setting is one literal argument, never executed", async () => {
    const marker = join(dir, "shell-ran");
    const p = script("echo-args.js", `process.stdout.write(JSON.stringify([]));require("fs").writeFileSync(process.argv[2] + ".args", JSON.stringify(process.argv.slice(3, 4)));`);
    const injected = `$(touch ${marker}); touch ${marker}`;
    expect(await source([p, marker, injected]).tasksRepresenting(SEAT)).toEqual({ kind: "known", tasks: [] });
    expect(existsSync(marker)).toBe(false);
    expect(JSON.parse(readFileSync(`${marker}.args`, "utf8"))).toEqual([injected]);
  });

  it("is UNKNOWN on a non-zero exit, even with a well-formed `[]` on stdout", async () => {
    const p = script("fail.js", `process.stdout.write("[]"); process.exit(3);`);
    expect(await source([p]).tasksRepresenting(SEAT)).toEqual({ kind: "unknown", reason: "the command exited 3" });
  });

  it("is UNKNOWN on a signal", async () => {
    const p = script("signal.js", `process.stdout.write("[]"); process.kill(process.pid, "SIGTERM");`);
    expect(await source([p]).tasksRepresenting(SEAT)).toEqual({ kind: "unknown", reason: "the command ended on SIGTERM" });
  });

  it.each([null, {}])("uses an unknown-status reason for malformed exit status %s", (status) => {
    expect(commandExitFailureReason(status)).toBe("the command exited with status unknown");
  });

  it("is UNKNOWN when the program cannot start", async () => {
    const reading = await source([join(dir, "no-such-program")]).tasksRepresenting(SEAT);
    expect(reading.kind).toBe("unknown");
    expect(reading.kind === "unknown" && reading.reason).toMatch(/^the command could not start: /);
  });

  it("is UNKNOWN past the time bound, and ends the whole group: a descendant it started does not outlive the reading", async () => {
    const rowDir = fixtureDir("gy8r-cmd-hang-");
    const idle = guardedIdleExpr(process.pid);
    const p = scriptIn(
      rowDir,
      "hang.js",
      `${recordJs(rowDir)} record(process.pid); const c = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(idle)}, ${JSON.stringify(rowDir)}], { stdio: "ignore" }); record(c.pid); ${idle}`,
    );
    const started = Date.now();
    expect(await source([p], { timeoutMs: 1500 }).tasksRepresenting(SEAT)).toEqual({ kind: "unknown", reason: "the command gave no answer within 1500 ms" });
    expect(Date.now() - started).toBeLessThan(1500 + 5000);
    const ids = recordedIdentities(rowDir);
    expect(ids).toHaveLength(2);
    for (const { pid } of ids) {
      expect(() => process.kill(pid, 0)).toThrow();
    }
  });

  it("is UNKNOWN when the command exits but a descendant holds its output open (no answer within the bound)", async () => {
    const rowDir = fixtureDir("gy8r-cmd-leak-");
    const idle = guardedIdleExpr(process.pid);
    const p = scriptIn(
      rowDir,
      "leak.js",
      `${recordJs(rowDir)} record(process.pid); const c = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(idle)}, ${JSON.stringify(rowDir)}], { stdio: ["ignore", "inherit", "ignore"] }); record(c.pid); c.unref(); process.stdout.write("[]");`,
    );
    expect(await source([p], { timeoutMs: 1500 }).tasksRepresenting(SEAT)).toEqual({ kind: "unknown", reason: "the command gave no answer within 1500 ms" });
    const ids = recordedIdentities(rowDir);
    expect(ids).toHaveLength(2);
    for (const { pid } of ids) {
      expect(() => process.kill(pid, 0)).toThrow();
    }
  });

  it("is UNKNOWN past the output cap, and stops reading", async () => {
    const rowDir = fixtureDir("gy8r-cmd-flood-");
    const p = scriptIn(
      rowDir,
      "flood.js",
      `${recordJs(rowDir)} record(process.pid); ${guardedIdleExpr(process.pid)} const b = "x".repeat(65536); const w = () => { while (process.stdout.write(b)) {} process.stdout.once("drain", w); }; w();`,
    );
    expect(await source([p], { maxOutputBytes: 1024, timeoutMs: 10_000 }).tasksRepresenting(SEAT)).toEqual({ kind: "unknown", reason: "the command wrote more than 1024 bytes" });
    const ids = recordedIdentities(rowDir);
    expect(ids).toHaveLength(1);
    expect(() => process.kill(must(ids[0]).pid, 0)).toThrow();
  });

  it("is UNKNOWN on garbage: not JSON, not an array, an element that is not a task reference", () => {
    expect(readAnswer("no")).toEqual({ kind: "unknown", reason: "the command's answer is not JSON" });
    expect(readAnswer('{"tasks":[]}')).toEqual({ kind: "unknown", reason: "the command's answer is not a JSON array" });
    expect(readAnswer('["ok", "has space"]')).toEqual({ kind: "unknown", reason: "the command's answer holds an element that is not a task reference" });
    expect(readAnswer('["ok", 3]')).toEqual({ kind: "unknown", reason: "the command's answer holds an element that is not a task reference" });
    expect(readAnswer("")).toEqual({ kind: "unknown", reason: "the command's answer is not JSON" });
  });

  it("is UNKNOWN when the setting is off or invalid, and runs nothing", async () => {
    expect(await commandSeatTasks({ setting: () => parseSeatTasksCommand("") }).tasksRepresenting(SEAT)).toEqual({ kind: "unknown", reason: "seat_tasks.command is not set" });
    const invalid = await commandSeatTasks({ setting: () => parseSeatTasksCommand("bd list") }).tasksRepresenting(SEAT);
    expect(invalid.kind).toBe("unknown");
  });

  // workspaces-ru5d: the second answer the contract allows, the object {"untracked": <non-empty string>}.
  it("reads exactly {\"untracked\": <reason>} as untracked, from a real process too", async () => {
    expect(readAnswer('{"untracked":"dobby-backend has no beads tracker (/m.json)"}')).toEqual({ kind: "untracked", reason: "dobby-backend has no beads tracker (/m.json)" });
    const p = script("untracked.js", `process.stdout.write(JSON.stringify({ untracked: "no tracker" }) + "\\n");`);
    expect(await source([p]).tasksRepresenting(SEAT)).toEqual({ kind: "untracked", reason: "no tracker" });
  });

  it.each([
    ["an empty reason", '{"untracked":""}'],
    ["a non-string reason", '{"untracked":1}'],
    ["a null reason", '{"untracked":null}'],
    ["a second key", '{"untracked":"x","y":1}'],
    ["the map's own shape", '{"tracker":"none"}'],
    ["an untracked object inside an array", '[{"untracked":"x"}]'],
    ["an empty object", "{}"],
  ])("reads %s as unknown, never untracked", (_label, stdout) => {
    expect(readAnswer(stdout).kind).toBe("unknown");
  });

  it("is UNKNOWN, not untracked, when the command prints the untracked object and then exits non-zero", async () => {
    const p = script("untracked-fail.js", `process.stdout.write(JSON.stringify({ untracked: "x" })); process.exit(1);`);
    expect(await source([p]).tasksRepresenting(SEAT)).toEqual({ kind: "unknown", reason: "the command exited 1" });
  });

  it("workspaces-5edg9: stopFixtureProcesses terminates proven detached fixture and descendant processes left running", async () => {
    const rowDir = fixtureDir("gy8r-cmd-abandoned-");
    const idle = guardedIdleExpr(process.pid);
    const p = scriptIn(
      rowDir,
      "abandoned.js",
      `${recordJs(rowDir)} record(process.pid); const c = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(idle)}, ${JSON.stringify(rowDir)}], { stdio: "ignore" }); record(c.pid); ${idle}`,
    );
    const child = spawn(process.execPath, [p], { shell: false, stdio: ["ignore", "pipe", "pipe"], detached: true });
    expect(child.pid).toBeDefined();
    await waitUntil(() => recordedIdentities(rowDir).length >= 2, 3_000, "abandoned fixture did not record parent and descendant identities");
    const ids = recordedIdentities(rowDir);
    expect(ids).toHaveLength(2);
    expect(isPidAlive(must(ids[0]).pid)).toBe(true);
    expect(isPidAlive(must(ids[1]).pid)).toBe(true);

    const signalled = stopFixtureProcesses(rowDir);
    expect(signalled.sort((a, b) => a - b)).toEqual(ids.map((r) => r.pid).sort((a, b) => a - b));
    await waitUntil(() => ids.every((r) => !isPidAlive(r.pid)), 2_000, "stopFixtureProcesses did not terminate proven fixture pids");
    for (const { pid } of ids) {
      expect(isPidAlive(pid)).toBe(false);
    }
  });

  it("workspaces-5edg9 negative control (F1): refuses to signal an unrelated or reused pid whose start token and argv do not match", async () => {
    const rowDir = fixtureDir("gy8r-cmd-neg-");
    const bystander = spawn(process.execPath, ["-e", guardedIdleExpr(process.pid)], { shell: false, stdio: "ignore" });
    expect(bystander.pid).toBeDefined();
    const bystanderPid = must(bystander.pid);
    try {
      await waitUntil(() => isPidAlive(bystanderPid) && realToken(bystanderPid) !== "", 2_000, "bystander did not start");
      // Plant bystander's PID into <rowDir>/ids with a mismatched/stale start token (simulating PID reuse).
      writeFileSync(join(rowDir, "ids"), `${String(bystanderPid)} STALE_START_TOKEN\n`);

      expect(stopFixtureProcesses(rowDir)).toEqual([]);
      expect(signalIfProven(rowDir, bystanderPid, "SIGKILL")).toBe(false);
      // Even with a matching token in ids, an injected different live start token (PID reuse) is refused.
      writeFileSync(join(rowDir, "ids"), `${String(bystanderPid)} ${realToken(bystanderPid)}\n`);
      expect(signalIfProven(rowDir, bystanderPid, "SIGKILL", () => "DIFFERENT_LIVE_TOKEN")).toBe(false);
      // Also refuse process.pid and pid 1 unconditionally.
      expect(signalIfProven(rowDir, process.pid, "SIGKILL")).toBe(false);
      expect(signalIfProven(rowDir, 1, "SIGKILL")).toBe(false);
      // Clear planted ids so afterEach does not treat the bystander as recorded by rowDir.
      writeFileSync(join(rowDir, "ids"), "");
      expect(isPidAlive(bystanderPid)).toBe(true);
    } finally {
      try { bystander.kill("SIGKILL"); } catch { /* already exited */ }
      await waitUntil(() => !isPidAlive(bystanderPid), 2_000, "bystander did not exit on cleanup");
    }
  });
});

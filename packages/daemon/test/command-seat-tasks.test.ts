// workspaces-gy8r PR-A threat line: "in scope the daemon running the configured seat_tasks command with shell interpretation, unbounded time or
// output, or reading a failure/timeout/garbage as 'unrepresented'". The process cases run a small node script in a temp folder;
// the exit-reason helper is also exercised with malformed statuses that a normal child does not emit.

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logicalId } from "../src/domain/logical-id.js";
import { commandExitFailureReason, commandSeatTasks, readAnswer } from "../src/adapters/command-seat-tasks.js";
import { parseSeatTasksCommand } from "../src/domain/seat-tasks/seat-tasks-command.js";
import type { TaskSeat } from "../src/domain/seat-tasks/seat-tasks.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";

const SEAT: TaskSeat = { rigName: "openrig", logicalId: logicalId("build.impl"), sessionName: "build-impl@openrig" };
let dir = "";
const trackedPidFiles: Set<string> = new Set();

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function readRecordedPids(pidFile: string): number[] {
  if (!existsSync(pidFile)) return [];
  return readFileSync(pidFile, "utf8")
    .split(/\s+/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
}

/**
 * workspaces-5edg9: reap any detached fixture process group or descendant recorded in a test's
 * pid file if a failing, timed-out, mutant, or interrupted run left it alive. Runs only in
 * afterEach/afterAll/exit/signal hooks — never before in-test assertions.
 */
function reapTrackedProcesses(): void {
  const pidsToReap: Set<number> = new Set();
  for (const pidFile of [...trackedPidFiles]) {
    for (const pid of readRecordedPids(pidFile)) pidsToReap.add(pid);
    trackedPidFiles.delete(pidFile);
  }
  for (const pid of pidsToReap) {
    // First pid recorded by each fixture is its detached process-group leader (pgid === pid).
    try { process.kill(-pid, "SIGTERM"); } catch { /* group already gone or not a leader */ }
    try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
    try { process.kill(-pid, "SIGKILL"); } catch { /* group already gone or not a leader */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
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
 * but exits within 250 ms if the vitest worker dies abruptly (e.g. SIGKILL/SIGTERM/OOM).
 */
function guardedIdleExpr(workerPid: number, maxMs = 60_000): string {
  return `setInterval(() => { try { process.kill(${String(workerPid)}, 0); } catch { process.exit(0); } }, 250); setTimeout(() => process.exit(0), ${String(maxMs)});`;
}

const script = (name: string, body: string): string => {
  const p = join(dir, name);
  writeFileSync(p, `#!${process.execPath}\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
};
const source = (argv: string[], extra: { timeoutMs?: number; maxOutputBytes?: number } = {}) =>
  commandSeatTasks({ setting: () => parseSeatTasksCommand(JSON.stringify(argv)), ...extra });

const onExit = (): void => { reapTrackedProcesses(); };
const onSigTerm = (): void => {
  reapTrackedProcesses();
  process.removeListener("SIGTERM", onSigTerm);
  process.kill(process.pid, "SIGTERM");
};
const onSigInt = (): void => {
  reapTrackedProcesses();
  process.removeListener("SIGINT", onSigInt);
  process.kill(process.pid, "SIGINT");
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "gy8r-cmd-"));
  process.on("exit", onExit);
  process.on("SIGTERM", onSigTerm);
  process.on("SIGINT", onSigInt);
});
afterEach(() => {
  reapTrackedProcesses();
});
afterAll(() => {
  reapTrackedProcesses();
  process.removeListener("exit", onExit);
  process.removeListener("SIGTERM", onSigTerm);
  process.removeListener("SIGINT", onSigInt);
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
    const pidFile = join(dir, "descendant.pid");
    trackedPidFiles.add(pidFile);
    const idle = guardedIdleExpr(process.pid);
    const p = script(
      "hang.js",
      `const fs = require("fs"); fs.writeFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n"); const c = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(idle)}], { stdio: "ignore" }); fs.appendFileSync(${JSON.stringify(pidFile)}, c.pid + "\\n"); ${idle}`,
    );
    const started = Date.now();
    expect(await source([p], { timeoutMs: 1500 }).tasksRepresenting(SEAT)).toEqual({ kind: "unknown", reason: "the command gave no answer within 1500 ms" });
    expect(Date.now() - started).toBeLessThan(1500 + 5000);
    const pids = readRecordedPids(pidFile);
    expect(pids).toHaveLength(2);
    for (const pid of pids) {
      expect(() => process.kill(pid, 0)).toThrow();
    }
  });

  it("is UNKNOWN when the command exits but a descendant holds its output open (no answer within the bound)", async () => {
    const pidFile = join(dir, "leak.pid");
    trackedPidFiles.add(pidFile);
    const idle = guardedIdleExpr(process.pid);
    const p = script(
      "leak.js",
      `const fs = require("fs"); fs.writeFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n"); const c = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(idle)}], { stdio: ["ignore", "inherit", "ignore"] }); fs.appendFileSync(${JSON.stringify(pidFile)}, c.pid + "\\n"); c.unref(); process.stdout.write("[]");`,
    );
    expect(await source([p], { timeoutMs: 1500 }).tasksRepresenting(SEAT)).toEqual({ kind: "unknown", reason: "the command gave no answer within 1500 ms" });
    const pids = readRecordedPids(pidFile);
    expect(pids).toHaveLength(2);
    for (const pid of pids) {
      expect(() => process.kill(pid, 0)).toThrow();
    }
  });

  it("is UNKNOWN past the output cap, and stops reading", async () => {
    const pidFile = join(dir, "flood.pid");
    trackedPidFiles.add(pidFile);
    const p = script(
      "flood.js",
      `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); ${guardedIdleExpr(process.pid)} const b = "x".repeat(65536); const w = () => { while (process.stdout.write(b)) {} process.stdout.once("drain", w); }; w();`,
    );
    expect(await source([p], { maxOutputBytes: 1024, timeoutMs: 10_000 }).tasksRepresenting(SEAT)).toEqual({ kind: "unknown", reason: "the command wrote more than 1024 bytes" });
    const pids = readRecordedPids(pidFile);
    expect(pids).toHaveLength(1);
    expect(() => process.kill(pids[0]!, 0)).toThrow();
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

  it("workspaces-5edg9: reapTrackedProcesses terminates a tracked detached fixture group and its descendant even when left running", async () => {
    const pidFile = join(dir, "abandoned.pid");
    trackedPidFiles.add(pidFile);
    const idle = guardedIdleExpr(process.pid);
    const p = script(
      "abandoned.js",
      `const fs = require("fs"); fs.writeFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n"); const c = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(idle)}], { stdio: "ignore" }); fs.appendFileSync(${JSON.stringify(pidFile)}, c.pid + "\\n"); ${idle}`,
    );
    const child = spawn(process.execPath, [p], { shell: false, stdio: ["ignore", "pipe", "pipe"], detached: true });
    expect(child.pid).toBeDefined();
    await waitUntil(() => readRecordedPids(pidFile).length >= 2, 3_000, "abandoned fixture did not record parent and descendant pids");
    const pids = readRecordedPids(pidFile);
    expect(pids).toHaveLength(2);
    expect(isPidAlive(pids[0]!)).toBe(true);
    expect(isPidAlive(pids[1]!)).toBe(true);

    reapTrackedProcesses();
    await waitUntil(() => pids.every((pid) => !isPidAlive(pid)), 2_000, "reapTrackedProcesses did not terminate abandoned fixture pids");
    for (const pid of pids) {
      expect(isPidAlive(pid)).toBe(false);
    }
    expect(isGroupAlive(child.pid!)).toBe(false);
  });
});

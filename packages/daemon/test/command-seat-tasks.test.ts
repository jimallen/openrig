// workspaces-gy8r PR-A threat line: "in scope the daemon running the configured seat_tasks command with shell interpretation, unbounded time or
// output, or reading a failure/timeout/garbage as 'unrepresented'". The process cases run a small node script in a temp folder;
// the exit-reason helper is also exercised with malformed statuses that a normal child does not emit.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logicalId } from "../src/domain/logical-id.js";
import { commandExitFailureReason, commandSeatTasks, readAnswer } from "../src/adapters/command-seat-tasks.js";
import { parseSeatTasksCommand } from "../src/domain/seat-tasks/seat-tasks-command.js";
import type { TaskSeat } from "../src/domain/seat-tasks/seat-tasks.js";

const SEAT: TaskSeat = { rigName: "openrig", logicalId: logicalId("build.impl"), sessionName: "build-impl@openrig" };
let dir = "";
const script = (name: string, body: string): string => {
  const p = join(dir, name);
  writeFileSync(p, `#!${process.execPath}\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
};
const source = (argv: string[], extra: { timeoutMs?: number; maxOutputBytes?: number } = {}) =>
  commandSeatTasks({ setting: () => parseSeatTasksCommand(JSON.stringify(argv)), ...extra });

beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "gy8r-cmd-")); });
afterAll(() => { if (dir.startsWith(join(tmpdir(), "gy8r-cmd-"))) rmSync(dir, { recursive: true, force: true }); });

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
    const p = script("hang.js", `const c = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }); require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setInterval(() => {}, 1000);`);
    const started = Date.now();
    expect(await source([p], { timeoutMs: 1500 }).tasksRepresenting(SEAT)).toEqual({ kind: "unknown", reason: "the command gave no answer within 1500 ms" });
    expect(Date.now() - started).toBeLessThan(1500 + 5000);
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("is UNKNOWN when the command exits but a descendant holds its output open (no answer within the bound)", async () => {
    const p = script("leak.js", `require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "ignore"] }); process.stdout.write("[]");`);
    expect(await source([p], { timeoutMs: 1500 }).tasksRepresenting(SEAT)).toEqual({ kind: "unknown", reason: "the command gave no answer within 1500 ms" });
  });

  it("is UNKNOWN past the output cap, and stops reading", async () => {
    const p = script("flood.js", `const b = "x".repeat(65536); const w = () => { while (process.stdout.write(b)) {} process.stdout.once("drain", w); }; w();`);
    expect(await source([p], { maxOutputBytes: 1024, timeoutMs: 10_000 }).tasksRepresenting(SEAT)).toEqual({ kind: "unknown", reason: "the command wrote more than 1024 bytes" });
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
});

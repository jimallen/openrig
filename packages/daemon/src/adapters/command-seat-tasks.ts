// workspaces-gy8r: an external tracker as a source of a seat's tasks, through a command the host configures (`seat_tasks.command`). OpenRig learns
// no tracker: the command is the anti-corruption translation (jims-team's wraps `bd list --assignee <member> --status open,in_progress --json`).
//
// The contract, the whole of it:
//   - the setting is a JSON array of strings, an argv; its first element is an absolute path. It is run WITHOUT a shell (no interpretation of
//     the setting or of the seat's names), stdin closed, in its own process group, with the daemon's environment;
//   - three arguments are appended: the seat's canonical session name, its rig's name, its logical id;
//   - it answers on stdout with a JSON array of task references (strings; `[]` when the seat has none) and exits 0, or, for a rig the operator has
//     marked as having no tracker, with exactly the object {"untracked": "<non-empty reason>"} and exits 0 (workspaces-ru5d).
// Anything else is UNKNOWN, never "no tasks" (threat line, gy8r PR-A): a non-zero exit, a signal, a failure to start, no answer within the bound
// (the whole group is then ended), more output than the cap (ended the same way), output that is not that JSON, or one element that is not a
// task reference. A seat is only ever reported unrepresented on a clean, well-formed `[]`.
import { spawn } from "node:child_process";
import { taskRef, type SeatTasks, type SeatTasksReading, type TaskRef, type TaskSeat } from "../domain/seat-tasks/seat-tasks.js";
import { stopGroup } from "./node-codex-app-server.js";
import type { SeatTasksCommandSetting } from "../domain/seat-tasks/seat-tasks-command.js";
export { parseSeatTasksCommand, type SeatTasksCommandSetting } from "../domain/seat-tasks/seat-tasks-command.js";

export function commandExitFailureReason(code: unknown): string {
  return typeof code === "number" ? `the command exited ${String(code)}` : "the command exited with status unknown";
}

export const SEAT_TASKS_TIMEOUT_MS = 10_000;
export const SEAT_TASKS_MAX_OUTPUT_BYTES: number = 64 * 1024;
const STOP_GRACE_MS = 1_000;

export interface CommandSeatTasksOptions {
  /** The setting, read fresh for every seat, so a change applies to the next reading. */
  readonly setting: () => SeatTasksCommandSetting;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  /** For tests: the spawn used. */
  readonly spawnFn?: typeof spawn;
}

/** The source. The composition root leaves it out while the setting is off (then the queue alone answers); asked anyway, it answers UNKNOWN. */
export function commandSeatTasks(options: CommandSeatTasksOptions): SeatTasks {
  return {
    source: "command",
    async tasksRepresenting(seat: TaskSeat): Promise<SeatTasksReading> {
      const setting = options.setting();
      if (setting.kind === "off") return { kind: "unknown", reason: "seat_tasks.command is not set" };
      if (setting.kind === "invalid") return { kind: "unknown", reason: setting.error };
      const run = await runBounded(setting.argv, [seat.sessionName, seat.rigName, String(seat.logicalId)], options);
      if (!run.ok) return { kind: "unknown", reason: run.reason };
      return readAnswer(run.stdout);
    },
  };
}

/** The command's stdout read as the contract's answer. */
export function readAnswer(stdout: string): SeatTasksReading {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch { return { kind: "unknown", reason: "the command's answer is not JSON" }; }
  const untracked = untrackedReason(parsed);
  if (untracked !== null) return { kind: "untracked", reason: untracked };
  if (!Array.isArray(parsed)) return { kind: "unknown", reason: "the command's answer is not a JSON array" };
  const tasks: TaskRef[] = [];
  for (const element of parsed) {
    const ref = taskRef(element);
    if (ref === null) return { kind: "unknown", reason: "the command's answer holds an element that is not a task reference" };
    tasks.push(ref);
  }
  return { kind: "known", tasks };
}

/** The reason in exactly `{"untracked": <non-empty string>}`; null for anything else (a second key, a non-string or empty reason, an array). */
function untrackedReason(parsed: unknown): string | null {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== "untracked") return null;
  const reason = (parsed as { untracked: unknown }).untracked;
  return typeof reason === "string" && reason.length > 0 ? reason : null;
}

type RunResult = { ok: true; stdout: string } | { ok: false; reason: string };

function runBounded(argv: readonly string[], extra: readonly string[], options: CommandSeatTasksOptions): Promise<RunResult> {
  const timeoutMs = options.timeoutMs ?? SEAT_TASKS_TIMEOUT_MS;
  const cap = options.maxOutputBytes ?? SEAT_TASKS_MAX_OUTPUT_BYTES;
  const spawnFn = options.spawnFn ?? spawn;
  return new Promise<RunResult>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      const command = argv[0];
      if (command === undefined) throw new Error("empty argv");
      child = spawnFn(command, [...argv.slice(1), ...extra], { shell: false, stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch (err) {
      resolve({ ok: false, reason: `the command could not start: ${err instanceof Error ? err.message : String(err)}` });
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const finish = (result: RunResult, endGroup: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Whatever the outcome, nothing the command started outlives the reading.
      const ended = endGroup ? stopGroup(child, STOP_GRACE_MS).catch(() => undefined) : Promise.resolve();
      // The reading resolves even if releasing the pipes throws: the chain ends in a two-argument then that resolves either way.
      const answer = (): void => { resolve(result); };
      ended.then(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }).then(answer, answer);
    };
    const timer = setTimeout(() => { finish({ ok: false, reason: `the command gave no answer within ${String(timeoutMs)} ms` }, true); }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > cap) { finish({ ok: false, reason: `the command wrote more than ${String(cap)} bytes` }, true); return; }
      chunks.push(chunk);
    });
    child.stderr?.on("data", () => undefined);
    child.once("error", (err) => { finish({ ok: false, reason: `the command could not start: ${err.message}` }, true); });
    // `close`: the process exited AND its pipes ended. A descendant that keeps a pipe open holds this back until the timeout ends the group.
    child.once("close", (code, signal) => {
      if (signal !== null) finish({ ok: false, reason: `the command ended on ${signal}` }, true);
      else if (code !== 0) finish({ ok: false, reason: commandExitFailureReason(code) }, true);
      else finish({ ok: true, stdout: Buffer.concat(chunks).toString("utf8") }, true);
    });
  });
}

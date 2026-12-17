// workspaces-oa25: a child process whose START and whose WORK are judged apart.
//
// A test that runs a probe in a child (so a blocking read cannot hang the worker) used to give the whole child one fixed kill timeout. That bound had to be long
// enough for node + tsx to start (slow under load, and the 1-minute load average lags a burst) and short enough to catch "the open blocked", and no number does both.
// Here the child prints STARTED_MARKER once its imports are done and before the work that might block. The start waits on that line with a load-scaled bound; only
// the work after it carries the hang bound. A child that never starts throws its evidence; a child that starts and then does not finish is `hung`.
import { spawn } from "node:child_process";
import { waitBound, waitTimedOut } from "./wait-timeout.js";

/** The line the child prints, on its own, after its imports and before the work under test. */
export const STARTED_MARKER = "STARTED";

export interface StartedChildResult {
  /** What the child wrote to stdout after the marker line (the marker itself is removed). */
  stdout: string;
  stderr: string;
  /** True when the child started but had not finished within the work bound; it has been killed. */
  hung: boolean;
}

export interface StartedChildOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  /** Base bound of the start (until the marker); scaled by the load when the wait begins. */
  startBaseMs: number;
  /** Base bound of the work after the marker; scaled the same way. */
  workBaseMs: number;
  /** What the child does, for the error text when it never starts. */
  what: string;
}

export async function runStartedChild(options: StartedChildOptions): Promise<StartedChildResult> {
  const child = spawn(options.command, [...options.args], { cwd: options.cwd, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  const state = { closed: false };
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  child.on("close", () => { state.closed = true; });
  const marker = `${STARTED_MARKER}\n`;
  try {
    const start = waitBound(options.startBaseMs);
    while (!stdout.includes(marker) && !state.closed) {
      if (start.expired()) throw waitTimedOut(`${options.what}: the child never finished starting`, start, `${stdout} ${stderr}`.slice(0, 400));
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const work = waitBound(options.workBaseMs);
    while (!state.closed) {
      if (work.expired()) return { stdout: stdout.replace(marker, ""), stderr, hung: true };
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return { stdout: stdout.replace(marker, ""), stderr, hung: false };
  } finally {
    if (!state.closed) child.kill("SIGKILL");
  }
}

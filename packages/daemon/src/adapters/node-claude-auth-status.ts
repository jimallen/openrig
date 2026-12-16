// workspaces-pocg.3 step 4: the node implementation of the domain's RunClaudeAuthStatus (domain/provider/claude-auth-status-run.ts): `claude auth status --json` in its own
// process group with stdin closed, bounded, its group stopped however it ends. The reader (domain/provider/claude-auth-status-reader.ts) resolves the executable and judges the answer.
import { spawn } from "node:child_process";
import type { ClaudeAuthStatusRequest, ClaudeAuthStatusRun, RunClaudeAuthStatus } from "../domain/provider/claude-auth-status-run.js";
import { programStartFailureOf } from "./node-program-start.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** True once no process of the group remains, waiting up to `withinMs`. */
async function groupGone(pgid: number, withinMs: number): Promise<boolean> {
  const until = performance.now() + withinMs;
  for (;;) {
    try { process.kill(-pgid, 0); } catch { return true; }
    if (performance.now() >= until) return false;
    await sleep(20);
  }
}

/** Stop a process group: a moment to leave by itself, then TERM, then KILL, each bounded by `graceMs`. */
async function stopProcessGroup(pgid: number, graceMs: number): Promise<void> {
  for (const signal of [null, "SIGTERM", "SIGKILL"] as const) {
    if (signal) {
      try { process.kill(-pgid, signal); } catch { return; }
    }
    if (await groupGone(pgid, signal ? graceMs : Math.min(graceMs, 200))) return;
  }
}

/** `claude auth status --json` in its own process group; the group is stopped however the command ends,
 *  so nothing it started outlives it. Its output is taken once the command exits, not when its pipes close
 *  (a leftover child could hold them open). */
function runAuthStatus({ file, env, cwd, timeoutMs, graceMs }: ClaudeAuthStatusRequest): Promise<ClaudeAuthStatusRun> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, ["auth", "status", "--json"], { env, cwd, stdio: ["ignore", "pipe", "ignore"], detached: true });
    } catch (error) {
      resolve({ code: null, stdout: "", startFailure: programStartFailureOf(error), timedOut: false });
      return;
    }
    let stdout = "";
    let timedOut = false;
    let settled = false;
    // Node reaps the child on its exit event; until then a killed child is a zombie that still has its pid.
    const reaped: Promise<void> = new Promise((resolveReap) => child.once("exit", () => { resolveReap(); }));
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < 1024 * 1024) stdout += chunk;
    });
    const finish = async (result: Omit<ClaudeAuthStatusRun, "stdout" | "timedOut">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (child.pid !== undefined) {
          await stopProcessGroup(child.pid, graceMs);
          // A killed group leaves the group list before Node reaps the child: wait, bounded, for the reap too
          // (as the Codex reader's stopGroup does), so the read never returns with its own child unreaped.
          let reapTimer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([reaped, new Promise((r) => { reapTimer = setTimeout(r, graceMs); })]);
          clearTimeout(reapTimer);
        }
        child.stdout?.destroy();
      } catch {
        // workspaces-8w5l: finish runs from timers and events that ignore its promise; the read is answered either way.
      }
      resolve({ ...result, stdout, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      void finish({ code: null, signal: null });
    }, Math.max(1, Math.floor(timeoutMs)));
    child.once("error", (error) => void finish({ code: null, startFailure: programStartFailureOf(error) }));
    child.once("exit", (code, signal) => {
      // What it wrote before exiting may still be in the pipe: wait for the end, briefly.
      const done = () => void finish({ code, signal });
      if (child.stdout === null || child.stdout.readableEnded) done();
      else {
        child.stdout.once("end", done);
        setTimeout(done, 200);
      }
    });
  });
}

export const nodeRunClaudeAuthStatus: RunClaudeAuthStatus = runAuthStatus;

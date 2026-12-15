// workspaces-q0ygw.3.5 (EDG P3c, lane irreversible): hardened daemon async subprocess executor for
// workflow `guarded_exec` steps.
//
// Security guarantees:
//   - Requires absolute resolved executable path in step.argv[0] (never relies on PATH lookup or shell).
//   - Spawns with `{ shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"] }`.
//   - NEVER inherits full daemon process.env: passes ONLY the exact keys explicitly listed in
//     `step.env.names` (policy.allowedEnvKeys), matching the CCS `env_allowlist` 1-to-1
//     (env.kind === "inherit" is refused / stripped to `{}`).
//   - Spill files opened strictly with `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` mode `0o600`.
//   - Bounded UTF-8 rolling tail capture capped at `GUARDED_EXEC_LIMITS.maxOutputBytes` (8 KiB).
//   - Timeout sends `SIGTERM` to `-pid` (entire process group), escalating to `SIGKILL` after
//     `killGraceMs` (default 5_000ms), clearing all timers on exit and tracking live groups for shutdown.
import { spawn } from "node:child_process";
import { closeSync, constants, openSync, writeSync } from "node:fs";
import * as path from "node:path";
import type { SpillTarget, StepExecution, StepObservation, StepOutcome } from "../domain/edg/ports.js";
import { instantOf } from "../domain/time-values.js";
import { GUARDED_EXEC_LIMITS } from "../domain/workflow/ports.js";
import type { GuardedExecProcessExecutor } from "../domain/workflow/edg-workflow-executor.js";

const DEFAULT_KILL_GRACE_MS = 5_000;

class RollingTailCapture {
  private readonly fd: number;
  private readonly limit: number;
  private tail: Buffer = Buffer.alloc(0);
  bytes = 0;

  constructor(fd: number, limit: number) {
    this.fd = fd;
    this.limit = limit;
  }

  push(chunk: Buffer): void {
    let written = 0;
    while (written < chunk.length) {
      written += writeSync(this.fd, chunk, written, chunk.length - written);
    }
    this.bytes += chunk.length;
    const combined = this.tail.length === 0 ? chunk : Buffer.concat([this.tail, chunk]);
    this.tail = combined.length > this.limit ? combined.subarray(combined.length - this.limit) : combined;
  }

  text(): string {
    let start = 0;
    if (this.bytes > this.limit) {
      while (start < this.tail.length && (this.tail[start]! & 0xc0) === 0x80) start += 1;
    }
    return this.tail.subarray(start).toString("utf8");
  }

  complete(): boolean {
    return this.bytes <= this.limit;
  }
}

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Process group already exited.
  }
}

export interface NodeEdgProcessExecutorOpts {
  /** Injected environment source (wired at composition root; keeps domain ambient-env clean). */
  readonly envSource: () => Readonly<Record<string, string | undefined>>;
  /** Milliseconds between SIGTERM and SIGKILL on timeout escalation (default 5_000). */
  readonly killGraceMs?: number | undefined;
  /** Optional observer invoked with the exact POSIX open(2) flags and mode used to open each spill file. */
  readonly onSpillOpen?: ((filePath: string, flags: number, mode: number) => void) | undefined;
}

export class NodeEdgProcessExecutor implements GuardedExecProcessExecutor {
  private readonly envSource: () => Readonly<Record<string, string | undefined>>;
  private readonly killGraceMs: number;
  private readonly onSpillOpen: ((filePath: string, flags: number, mode: number) => void) | undefined;
  private readonly activePids: Set<number> = new Set();
  private readonly activeWaiters: Set<Promise<void>> = new Set();

  constructor(opts: NodeEdgProcessExecutorOpts) {
    this.envSource = opts.envSource;
    this.killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.onSpillOpen = opts.onSpillOpen;
  }

  private buildStrippedEnv(stepEnv: StepExecution["env"]): Record<string, string> {
    const source = this.envSource();
    const out: Record<string, string> = {};
    // Fail-safe (F002): child env is EXACTLY policy.allowedEnvKeys (never inherit, never extra base keys),
    // matching the CCS `env_allowlist` 1-to-1.
    if (stepEnv.kind === "allowlist") {
      for (const name of stepEnv.names) {
        const val = source[name];
        if (val !== undefined) out[name] = val;
      }
    }
    return out;
  }

  async execute(step: StepExecution, spill: SpillTarget): Promise<StepObservation> {
    if (!Number.isInteger(step.tailBytes) || step.tailBytes < 1 || step.tailBytes > GUARDED_EXEC_LIMITS.maxOutputBytes) {
      throw new Error(`NodeEdgProcessExecutor: tailBytes ${String(step.tailBytes)} out of bounds [1..${String(GUARDED_EXEC_LIMITS.maxOutputBytes)}]`);
    }
    const program = step.argv[0];
    if (!program || !path.isAbsolute(program) || program.includes("\0")) {
      throw new Error("NodeEdgProcessExecutor: argv[0] must be a non-empty absolute resolved executable path");
    }
    for (const arg of step.argv) {
      if (arg.includes("\0")) {
        throw new Error("NodeEdgProcessExecutor: argv contains NUL byte");
      }
    }

    const spillFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
    this.onSpillOpen?.(spill.stdoutPath, spillFlags, 0o600);
    const stdoutFd = openSync(spill.stdoutPath, spillFlags, 0o600);
    let stderrFd: number;
    try {
      this.onSpillOpen?.(spill.stderrPath, spillFlags, 0o600);
      stderrFd = openSync(spill.stderrPath, spillFlags, 0o600);
    } catch (err) {
      closeSync(stdoutFd);
      throw err;
    }

    const startedAt = instantOf(new Date());
    const stdoutCap = new RollingTailCapture(stdoutFd, step.tailBytes);
    const stderrCap = new RollingTailCapture(stderrFd, step.tailBytes);
    const env = this.buildStrippedEnv(step.env);

    const runPromise: Promise<StepObservation> = new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;

      const child = spawn(program, step.argv.slice(1), {
        cwd: step.cwd,
        env,
        shell: false,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const pid = child.pid;
      if (pid !== undefined && pid > 0) {
        this.activePids.add(pid);
      }

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        killGroup(pid, "SIGTERM");
        killTimer = setTimeout(() => {
          killGroup(pid, "SIGKILL");
          finish({ kind: "timed_out" });
        }, this.killGraceMs);
        killTimer.unref?.();
      }, step.timeoutMs);
      timeoutTimer.unref?.();

      const finish = (outcome: StepOutcome): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        if (killTimer !== undefined) clearTimeout(killTimer);
        if (pid !== undefined && pid > 0) this.activePids.delete(pid);
        try {
          closeSync(stdoutFd);
        } catch {
          // Already closed.
        }
        try {
          closeSync(stderrFd);
        } catch {
          // Already closed.
        }
        resolve({
          outcome,
          stdoutTail: stdoutCap.text(),
          stderrTail: stderrCap.text(),
          stdoutComplete: stdoutCap.complete(),
          stderrComplete: stderrCap.complete(),
          stdoutBytes: stdoutCap.bytes,
          stderrBytes: stderrCap.bytes,
          startedAt,
          finishedAt: instantOf(new Date()),
        });
      };

      child.stdout.on("data", (chunk: Buffer) => {
        if (!settled) stdoutCap.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (!settled) stderrCap.push(chunk);
      });
      child.on("error", (err) => {
        finish({ kind: "spawn_failed", reason: err.message });
      });
      child.on("close", (code, signal) => {
        if (timedOut) {
          killGroup(pid, "SIGKILL");
          finish({ kind: "timed_out" });
          return;
        }
        if (signal !== null) {
          finish({ kind: "signaled", signal });
          return;
        }
        finish({ kind: "exited", code: code ?? 1 });
      });
    });

    const tracker = runPromise.then(
      () => undefined,
      () => undefined,
    );
    this.activeWaiters.add(tracker);
    void tracker.then(
      () => {
        this.activeWaiters.delete(tracker);
      },
      () => {
        this.activeWaiters.delete(tracker);
      },
    );

    return runPromise;
  }

  async shutdown(graceMs = 3_000): Promise<void> {
    if (this.activePids.size === 0 && this.activeWaiters.size === 0) return;
    for (const pid of [...this.activePids]) {
      killGroup(pid, "SIGTERM");
    }
    const deadline: Promise<void> = new Promise((resolve) => {
      const t = setTimeout(() => {
        for (const pid of [...this.activePids]) {
          killGroup(pid, "SIGKILL");
        }
        resolve();
      }, graceMs);
      t.unref?.();
    });
    await Promise.race([Promise.allSettled([...this.activeWaiters]), deadline]);
    for (const pid of [...this.activePids]) {
      killGroup(pid, "SIGKILL");
    }
  }
}

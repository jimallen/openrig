import { spawn } from "node:child_process";
import { closeSync, constants, openSync, writeSync } from "node:fs";
import { EDG_LIMITS, type SpillTarget, type StepExecution, type StepExecutor, type StepObservation, type StepOutcome } from "@openrig/daemon/edg";

/** How long a step's process group has between SIGTERM and SIGKILL, after a timeout or an interruption. */
const KILL_GRACE_MS = 5_000;
const GROUP_POLL_MS = 50;

/** What tells the executor to stop its running step (EdgProcessInterruption). */
export interface InterruptSource { onInterrupt(listener: (signal: string) => void): () => void }

/** Whether any process of the group is left. EPERM means one is there that this user may not signal. */
function groupAlive(pgid: number): boolean {
  try { process.kill(-pgid, 0); return true; } catch (error) { return error instanceof Error && "code" in error && error.code === "EPERM"; }
}

function errorOf(error: unknown): Error { return error instanceof Error ? error : new Error(String(error)); }

export class StreamCapture {
  private tail: Buffer = Buffer.alloc(0);
  bytes = 0;
  private readonly fd: number;
  private readonly limit: number;
  constructor(fd: number, limit: number) { this.fd = fd; this.limit = limit; }
  append(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      const written = writeSync(this.fd, chunk, offset, chunk.length - offset);
      if (written === 0) throw new Error("spill write made no progress");
      offset += written;
    }
    this.bytes += chunk.length;
    const kept = chunk.length >= this.limit ? chunk.subarray(chunk.length - this.limit) : Buffer.concat([this.tail, chunk]).subarray(-this.limit);
    this.tail = Buffer.from(kept);
  }
  text(): string {
    const characters = Array.from(this.tail.toString("utf8"));
    let bytes = 0;
    let start = characters.length;
    while (start > 0) {
      const character = characters[start - 1];
      if (character === undefined) break;
      const size = Buffer.byteLength(character);
      if (bytes + size > this.limit) break;
      bytes += size;
      start -= 1;
    }
    return characters.slice(start).join("");
  }
  complete(): boolean { return this.bytes <= this.limit && Buffer.from(this.text(), "utf8").equals(this.tail); }
}

/** Runs literal argv in a separate process group; the store supplies the only output paths. */
export class EdgProcessExecutor implements StepExecutor {
  private readonly interruption: InterruptSource | undefined;
  constructor(interruption?: InterruptSource) { this.interruption = interruption; }
  async execute(step: StepExecution, spill: SpillTarget): Promise<StepObservation> {
    if (!Number.isInteger(step.tailBytes) || step.tailBytes < 1 || step.tailBytes > EDG_LIMITS.maxOutputBytes.ceiling) throw new Error("invalid tail bound");
    const program = step.argv[0];
    if (!program) throw new Error("empty argv");
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
    const stdoutFd = openSync(spill.stdoutPath, flags, 0o600);
    let stderrFd: number;
    try { stderrFd = openSync(spill.stderrPath, flags, 0o600); } catch (error) { closeSync(stdoutFd); throw error; }
    const stdout = new StreamCapture(stdoutFd, step.tailBytes);
    const stderr = new StreamCapture(stderrFd, step.tailBytes);
    const startedAt = new Date().toISOString() as StepObservation["startedAt"];
    const env: NodeJS.ProcessEnv = step.env.kind === "inherit" ? { ...process.env }
      : Object.fromEntries(step.env.names.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
    let interruptedBy: string | undefined;
    let stopListening = (): void => undefined;
    try {
      const outcome = await new Promise<StepOutcome>((resolve, reject) => {
        const child = spawn(program, step.argv.slice(1), { cwd: step.cwd, env, shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"] });
        let spawnError: string | undefined;
        let failure: Error | undefined;
        let timedOut = false;
        let closeResult: { code: number | null; signal: NodeJS.Signals | null } | undefined;
        let escalationComplete = false;
        const stopping = (): boolean => timedOut || interruptedBy !== undefined;
        const finish = (): void => {
          if (closeResult === undefined || (stopping() && !escalationComplete)) return;
          if (failure !== undefined) reject(failure);
          else if (spawnError !== undefined) resolve({ kind: "spawn_failed", reason: spawnError });
          else if (timedOut) resolve({ kind: "timed_out" });
          else if (closeResult.code !== null) resolve({ kind: "exited", code: closeResult.code });
          else if (closeResult.signal !== null) resolve({ kind: "signaled", signal: closeResult.signal });
          else reject(new Error("process closed without an outcome"));
        };
        const killGroup = (signal: NodeJS.Signals): void => {
          if (child.pid !== undefined) {
            try { process.kill(-child.pid, signal); } catch (error) {
              if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) failure = errorOf(error);
            }
          }
        };
        const timer = setTimeout(() => {
          if (stopping()) return;
          timedOut = true;
          killGroup("SIGTERM");
          setTimeout(() => { killGroup("SIGKILL"); escalationComplete = true; finish(); }, KILL_GRACE_MS);
        }, step.timeoutMs);
        // workspaces-wp0fx: SIGTERM to the group, SIGKILL to what is left after the grace, and an end as soon as the group is gone. Once it
        // has been seen gone it is never signalled again: its number may belong to someone else by then. A signal that cannot be delivered
        // does not fail the step, or the run would stay recorded as running.
        const stopFor = (signal: string): void => {
          if (closeResult !== undefined || stopping()) return;
          interruptedBy = signal;
          clearTimeout(timer);
          const pgid = child.pid;
          const send = (kill: NodeJS.Signals): void => { if (pgid !== undefined) { try { process.kill(-pgid, kill); } catch { /* gone, or not ours to signal */ } } };
          let gone = pgid === undefined;
          const deadline = Date.now() + KILL_GRACE_MS;
          const end = (): void => { clearInterval(watch); escalationComplete = true; finish(); };
          const watch = setInterval(() => {
            gone ||= pgid !== undefined && !groupAlive(pgid);
            if (gone && closeResult !== undefined) { end(); return; }
            if (Date.now() < deadline) return;
            if (!gone) send("SIGKILL");
            // A process that left the group can still hold the pipes open; the run does not wait for it.
            child.stdout.destroy(); child.stderr.destroy();
            end();
          }, GROUP_POLL_MS);
          send("SIGTERM");
        };
        child.on("error", error => { spawnError = error.message; });
        child.stdout.on("data", (chunk: Buffer) => { try { stdout.append(chunk); } catch (error) { failure = errorOf(error); killGroup("SIGKILL"); } });
        child.stderr.on("data", (chunk: Buffer) => { try { stderr.append(chunk); } catch (error) { failure = errorOf(error); killGroup("SIGKILL"); } });
        child.on("close", (code, signal) => {
          clearTimeout(timer);
          closeResult = { code, signal };
          finish();
        });
        stopListening = this.interruption?.onInterrupt(stopFor) ?? stopListening;
      });
      return { outcome, stdoutTail: stdout.text(), stderrTail: stderr.text(), stdoutBytes: stdout.bytes, stderrBytes: stderr.bytes,
        stdoutComplete: stdout.complete(), stderrComplete: stderr.complete(),
        startedAt, finishedAt: new Date().toISOString() as StepObservation["finishedAt"], ...(interruptedBy !== undefined ? { interruptedBy } : {}) };
    } finally { stopListening(); closeSync(stdoutFd); closeSync(stderrFd); }
  }
}

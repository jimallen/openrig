import { spawn } from "node:child_process";
import { closeSync, constants, openSync, writeSync } from "node:fs";
import { EDG_LIMITS, type SpillTarget, type StepExecution, type StepExecutor, type StepObservation, type StepOutcome } from "@openrig/daemon/edg";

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
    try {
      const outcome = await new Promise<StepOutcome>((resolve, reject) => {
        const child = spawn(program, step.argv.slice(1), { cwd: step.cwd, env, shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"] });
        let spawnError: string | undefined;
        let failure: Error | undefined;
        let timedOut = false;
        let closeResult: { code: number | null; signal: NodeJS.Signals | null } | undefined;
        let escalationComplete = false;
        const finish = (): void => {
          if (closeResult === undefined || (timedOut && !escalationComplete)) return;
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
          timedOut = true;
          killGroup("SIGTERM");
          setTimeout(() => { killGroup("SIGKILL"); escalationComplete = true; finish(); }, 5000);
        }, step.timeoutMs);
        child.on("error", error => { spawnError = error.message; });
        child.stdout.on("data", (chunk: Buffer) => { try { stdout.append(chunk); } catch (error) { failure = errorOf(error); killGroup("SIGKILL"); } });
        child.stderr.on("data", (chunk: Buffer) => { try { stderr.append(chunk); } catch (error) { failure = errorOf(error); killGroup("SIGKILL"); } });
        child.on("close", (code, signal) => {
          clearTimeout(timer);
          closeResult = { code, signal };
          finish();
        });
      });
      return { outcome, stdoutTail: stdout.text(), stderrTail: stderr.text(), stdoutBytes: stdout.bytes, stderrBytes: stderr.bytes,
        stdoutComplete: stdout.complete(), stderrComplete: stderr.complete(),
        startedAt, finishedAt: new Date().toISOString() as StepObservation["finishedAt"] };
    } finally { closeSync(stdoutFd); closeSync(stderrFd); }
  }
}

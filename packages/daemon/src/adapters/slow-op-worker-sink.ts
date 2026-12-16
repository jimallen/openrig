import { randomUUID } from "node:crypto";
import path from "node:path";
import { Worker } from "node:worker_threads";
import {
  SLOW_OPERATION_ROTATION_BYTES,
  SLOW_OPERATION_ROTATION_COUNT,
  SlowOpRecorderTerminatedError,
  type SlowOpSink,
  type SlowOpSinkObserver,
  type SlowOpSinkWriteOutcome,
  type SlowOpSyncBarrierOutcome,
} from "../domain/slow-op-recorder.js";

export interface SlowOpWorkerSinkOptions {
  logPath: string;
  maxBytes?: number;
  rotationCount?: number;
}

const WORKER_SOURCE = String.raw`
  const fs = require("node:fs");
  const path = require("node:path");
  const { parentPort } = require("node:worker_threads");

  function rotate(logPath, rotationCount) {
    for (let index = rotationCount; index >= 1; index -= 1) {
      const source = index === 1 ? logPath : logPath + "." + (index - 1);
      const target = logPath + "." + index;
      if (!fs.existsSync(source)) continue;
      if (fs.existsSync(target)) fs.rmSync(target, { force: true });
      fs.renameSync(source, target);
      fs.chmodSync(target, 0o600);
    }
  }

  function append(message) {
    const line = JSON.stringify(message.record) + "\n";
    fs.mkdirSync(path.dirname(message.logPath), { recursive: true, mode: 0o700 });
    let size = 0;
    try { size = fs.statSync(message.logPath).size; } catch {}
    if (size > 0 && size + Buffer.byteLength(line) > message.maxBytes) {
      rotate(message.logPath, message.rotationCount);
    }
    const fd = fs.openSync(message.logPath, "a", 0o600);
    try {
      fs.chmodSync(message.logPath, 0o600);
      fs.writeSync(fd, line);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  parentPort.on("message", (message) => {
    let ok = true;
    let error;
    try {
      if (message.type === "append") append(message);
    } catch (caught) {
      ok = false;
      error = caught instanceof Error ? caught.message : String(caught);
    }
    if (message.signal) {
      const state = new Int32Array(message.signal);
      Atomics.store(state, 0, ok ? 1 : 2);
      Atomics.notify(state, 0);
    } else if (message.id) {
      parentPort.postMessage({ id: message.id, ok, error });
    }
  });
`;

interface PendingEntry {
  readonly onSettled?: ((outcome: SlowOpSinkWriteOutcome) => void) | undefined;
  readonly resolve?: () => void;
  readonly reject?: (error: unknown) => void;
}

/**
 * Worker-thread adapter for {@link SlowOpSink} (workspaces-pocg.32.7, F008).
 * Owns the `node:worker_threads` Worker, SharedArrayBuffer/Atomics sync barrier,
 * private 0o600 JSONL rotation/fsync writes, and worker-loss lifecycle.
 */
export class SlowOpWorkerSink implements SlowOpSink {
  readonly maxBytes: number;
  readonly rotationCount: number;
  private readonly worker: Worker;
  private readonly logPath: string;
  private readonly pending: Map<string, PendingEntry> = new Map();
  private observer?: SlowOpSinkObserver;
  private closed = false;
  private terminalReason: string | null = null;

  constructor(options: SlowOpWorkerSinkOptions) {
    // workspaces-pxrb: resolve once at construction so a later process.chdir cannot
    // redirect relative logPath writes (e.g. OPENRIG_HOME=home-rel) into another directory.
    this.logPath = path.resolve(options.logPath);
    this.maxBytes = options.maxBytes ?? SLOW_OPERATION_ROTATION_BYTES;
    this.rotationCount = options.rotationCount ?? SLOW_OPERATION_ROTATION_COUNT;
    this.worker = new Worker(WORKER_SOURCE, { eval: true, execArgv: [] });
    this.worker.unref();
    this.worker.on("message", (message: { id?: string; ok?: boolean }) => {
      if (!message.id) return;
      const entry = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.ok === false) {
        entry?.onSettled?.("failed");
        this.observer?.onWriteFailure("recorder_write_failed");
      } else {
        entry?.onSettled?.("ok");
      }
      entry?.resolve?.();
    });
    // One terminal transition for every unrecoverable Worker-loss trigger.
    this.worker.on("error", () => { this.handleTerminalFailure("recorder_worker_failed"); });
    // An unexpected exit (any code — 0 included) while the sink is still
    // open is a loss; a normal close() sets `closed` first, so we skip it.
    this.worker.on("exit", () => {
      if (!this.closed) this.handleTerminalFailure("recorder_worker_exited");
    });
    this.worker.on("messageerror", () => { this.handleTerminalFailure("recorder_worker_message_error"); });
  }

  setObserver(observer: SlowOpSinkObserver): void {
    this.observer = observer;
    if (this.terminalReason !== null) {
      observer.onTerminated(this.terminalReason);
    }
  }

  appendSync(record: SlowOpRecord, barrierTimeoutMs: number): SlowOpSyncBarrierOutcome {
    if (this.closed) return { kind: "ok" };
    if (this.terminalReason !== null) return { kind: "terminated", reason: this.terminalReason };
    const signal = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const state = new Int32Array(signal);
    try {
      this.worker.postMessage({
        type: "append",
        signal,
        logPath: this.logPath,
        maxBytes: this.maxBytes,
        rotationCount: this.rotationCount,
        record,
      });
    } catch {
      const site = typeof record.site === "string" ? record.site : undefined;
      this.handleTerminalFailure("recorder_post_failed", site);
      return { kind: "terminated", reason: "recorder_post_failed" };
    }
    const wait = Atomics.wait(state, 0, 0, barrierTimeoutMs);
    if (wait === "timed-out") return { kind: "timed_out" };
    return Atomics.load(state, 0) === 1 ? { kind: "ok" } : { kind: "failed" };
  }

  append(record: SlowOpRecord, onSettled?: (outcome: SlowOpSinkWriteOutcome) => void): void {
    if (this.closed) return;
    if (this.terminalReason !== null) {
      onSettled?.("terminated");
      return;
    }
    const id = randomUUID();
    this.pending.set(id, { onSettled });
    try {
      this.worker.postMessage({
        type: "append",
        logPath: this.logPath,
        maxBytes: this.maxBytes,
        rotationCount: this.rotationCount,
        record,
        id,
      });
    } catch {
      this.pending.delete(id);
      onSettled?.("terminated");
      this.handleTerminalFailure("recorder_post_failed");
    }
  }

  flush(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.terminalReason !== null) return Promise.reject(this.terminalError());
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.worker.postMessage({ type: "flush", id });
      } catch {
        this.pending.delete(id);
        this.handleTerminalFailure("recorder_post_failed");
        reject(this.terminalError());
      }
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.worker.terminate();
  }

  private terminalError(): SlowOpRecorderTerminatedError {
    return new SlowOpRecorderTerminatedError(this.terminalReason ?? "recorder_terminated");
  }

  private handleTerminalFailure(reason: string, site?: string): void {
    if (this.terminalReason !== null) return;
    this.terminalReason = reason;
    const error = this.terminalError();
    const entries = [...this.pending.values()];
    this.pending.clear();
    this.observer?.onTerminated(reason, site);
    for (const entry of entries) {
      entry.onSettled?.("terminated");
      entry.reject?.(error);
    }
  }
}

// Unvalidated wire or storage fields remain unknown until their existing checks.
type SlowOpRecord = Record<string, unknown> & Partial<Record<"site", unknown>>;

import { randomUUID } from "node:crypto";
import type { MonotonicClock } from "./monotonic-clock.js";
import type { Clock } from "./time-values.js";

export const SLOW_OPERATION_BARRIER_TIMEOUT_MS = 250;
export const SLOW_OPERATION_THRESHOLD_MS = 250;
export const SLOW_OPERATION_ROTATION_BYTES: number = 1024 * 1024;
export const SLOW_OPERATION_ROTATION_COUNT = 3;
export const SLOW_OPERATION_LOG_BASENAME = "slow-operations.jsonl";

export interface SlowOperationSnapshot {
  healthy: boolean;
  reason?: string;
  site?: string;
}

/**
 * OPR.0.4.3.21 (51elv2) — the named terminal-failure signal. A rejected
 * flush/close carries this error after the recorder sink is lost, so a
 * caller can never mistake a settled-but-lost drain for a successful durable
 * one (see the terminal transition in {@link SlowOpRecorder}).
 */
export class SlowOpRecorderTerminatedError extends Error {
  constructor(reason: string) {
    super(`slow-operation recorder terminated: ${reason}`);
    this.name = "SlowOpRecorderTerminatedError";
  }
}

/**
 * OPR.0.4.3.21 (51elv2) — the named acknowledged-write-failure signal. The
 * sink is still alive (distinct from {@link SlowOpRecorderTerminatedError}),
 * but it acknowledged that a record could not be durably written; flush()/close()
 * reject with this so a known-lost record can never read as a clean durable drain.
 */
export class SlowOpRecorderWriteError extends Error {
  constructor(reason: string) {
    super(`slow-operation recorder write failed: ${reason}`);
    this.name = "SlowOpRecorderWriteError";
  }
}

export type SlowOpSyncBarrierOutcome =
  | { readonly kind: "ok" }
  | { readonly kind: "timed_out" }
  | { readonly kind: "failed" }
  | { readonly kind: "terminated"; readonly reason: string };

export type SlowOpSinkWriteOutcome = "ok" | "failed" | "terminated";

export interface SlowOpSinkObserver {
  /** Called once when an unrecoverable sink loss happens (error / unexpected exit / post failure). */
  onTerminated(reason: string, site?: string): void;
  /** Called when the sink acknowledges that a write could not be durably persisted. */
  onWriteFailure(reason: string): void;
}

/**
 * Outbound persistence port for {@link SlowOpRecorder} (workspaces-pocg.32.7, F008).
 * The domain decides what is slow, what to record, health degradation, liveness,
 * and diagnostic backpressure; an adapter owns the worker thread and file writes.
 */
export interface SlowOpSink {
  readonly maxBytes?: number;
  readonly rotationCount?: number;
  setObserver?(observer: SlowOpSinkObserver): void;
  /** Synchronous blocking durable append for `beginSyncSpan`, bounded by `barrierTimeoutMs`. */
  appendSync(record: Record<string, unknown>, barrierTimeoutMs: number): SlowOpSyncBarrierOutcome;
  /** Asynchronous durable append; invokes `onSettled` when acknowledged or lost. */
  append(record: Record<string, unknown>, onSettled?: (outcome: SlowOpSinkWriteOutcome) => void): void;
  /** Drain all previously submitted appends; rejects on terminal sink loss. */
  flush(): Promise<void>;
  /** Tear down underlying sink resources finitely. */
  close(): Promise<void>;
}

export interface SlowOperationInstrumentation {
  runSync?<T>(site: string, fn: () => T): T;
  runStage?<T>(
    site: string,
    fn: () => Promise<T>,
    classify?: (value: T) => "ok" | "failed",
  ): Promise<T>;
  recordRequest?(site: string, durationMs: number): void;
  /** Bounded nonblocking diagnostic append; false means observation was dropped. */
  recordDiagnostic?(record: Record<string, unknown>): boolean;
  snapshot?(): SlowOperationSnapshot;
  /** Epoch ms of the recorder's last proof of life: read time when caught up, the post time of its oldest
   * unacknowledged write when the sink is behind or stuck, null when it cannot persist records (closed,
   * sink lost, a write acknowledged as failed). OF-73: the RSI slow-op source anchors its recent
   * hour here, so an alive recorder on a quiet instance reads quiet. */
  lastAliveAt?(): number | null;
  setDegradedHandler?(handler: (snapshot: Required<Pick<SlowOperationSnapshot, "reason" | "site">>) => void): void;
  // OPR.0.4.3.21 (51elv2) — optional graceful-shutdown lifecycle. A drain that
  // cannot prove durability rejects (never a silent success); see index.ts.
  flush?(): Promise<void>;
  close?(): Promise<void>;
}

export interface SlowOpRecorderOptions {
  sink: SlowOpSink;
  clock: MonotonicClock;
  wallClock: Clock;
  slowThresholdMs?: number;
  barrierTimeoutMs?: number;
}

interface Span {
  spanId: string;
  site: string;
  startedAt: number;
}

export class SlowOpRecorder implements SlowOperationInstrumentation {
  private readonly sink: SlowOpSink;
  private readonly clock: MonotonicClock;
  private readonly wallClock: Clock;
  private readonly maxBytes: number;
  private readonly rotationCount: number;
  private readonly slowThresholdMs: number;
  private readonly barrierTimeoutMs: number;
  private readonly pending: Map<string, number> = new Map();
  private degraded: SlowOperationSnapshot = { healthy: true };
  private degradedHandler?: (snapshot: Required<Pick<SlowOperationSnapshot, "reason" | "site">>) => void;
  private closed = false;
  // OPR.0.4.3.21 (51elv2) — set once the sink is lost (error / unexpected
  // exit / messageerror / synchronous post failure). Distinct from `closed`
  // (an expected caller-initiated teardown): a terminal recorder rejects every
  // future flush so nothing waits forever or reports a false durable drain.
  private terminalReason: string | null = null;
  // OPR.0.4.3.21 (51elv2) — sticky latch set once the sink acknowledges a
  // record it could not durably write (ok:false). The sink stays alive, but
  // durability is lost, so flush()/close() must refuse to report a clean drain.
  private acknowledgedWriteFailure = false;

  private diagnosticIds: Set<string> = new Set();
  private diagnostic = { offered: 0, enqueued: 0, dropped: 0, acknowledged: 0, failed: 0 };

  constructor(options: SlowOpRecorderOptions) {
    this.sink = options.sink;
    this.clock = options.clock;
    this.wallClock = options.wallClock;
    this.maxBytes = options.sink.maxBytes ?? SLOW_OPERATION_ROTATION_BYTES;
    this.rotationCount = options.sink.rotationCount ?? SLOW_OPERATION_ROTATION_COUNT;
    this.slowThresholdMs = options.slowThresholdMs ?? SLOW_OPERATION_THRESHOLD_MS;
    this.barrierTimeoutMs = options.barrierTimeoutMs ?? SLOW_OPERATION_BARRIER_TIMEOUT_MS;
    this.sink.setObserver?.({
      onTerminated: (reason, site) => { this.handleTerminalFailure(reason, site); },
      onWriteFailure: () => { this.handleWriteFailure(); },
    });
  }

  setDegradedHandler(handler: (snapshot: Required<Pick<SlowOperationSnapshot, "reason" | "site">>) => void): void {
    this.degradedHandler = handler;
  }

  snapshot(): SlowOperationSnapshot {
    return { ...this.degraded };
  }

  /**
   * The last moment the recorder is known to have been persisting, epoch ms; null when it cannot.
   * - null once it is closed, its sink is lost, or a write was acknowledged as failed;
   * - read time when it is caught up (no write awaits acknowledgement), so an idle recorder is alive;
   * - otherwise the post time of the OLDEST write still unacknowledged. The sink handles messages
   *   in order, so everything posted before that write has been acknowledged. A sink stuck in a
   *   syscall (a FIFO log path) or far behind therefore stops advancing this, instead of reading as
   *   alive while records are lost. Diagnostic appends are in the same queue.
   * snapshot() health is deliberately not an input: it is a sticky one-shot latch, so one transient
   * barrier timeout would read as dead for ever. A sync begin that timed out is covered by the end
   * span its operation posts when it returns (the main thread cannot ask while it runs).
   */
  lastAliveAt(): number | null {
    if (this.closed || this.terminalReason !== null || this.acknowledgedWriteFailure) return null;
    for (const postedAt of this.pending.values()) return postedAt;
    return Date.parse(this.wallClock.now());
  }

  beginSyncSpan(site: string): Span {
    const span: Span = { spanId: randomUUID(), site, startedAt: this.clock.nowMs() };
    if (this.closed) return span;
    const record = { v: 1, ts: this.wallClock.now(), spanId: span.spanId, phase: "begin", site };
    let outcome: SlowOpSyncBarrierOutcome;
    try {
      outcome = this.sink.appendSync(record, this.barrierTimeoutMs);
    } catch {
      this.handleTerminalFailure("recorder_post_failed", site);
      return span;
    }
    if (outcome.kind === "timed_out") this.markDegraded("begin_barrier_timeout", site);
    else if (outcome.kind === "failed") this.markDegraded("begin_barrier_failed", site);
    else if (outcome.kind === "terminated") this.handleTerminalFailure(outcome.reason, site);
    return span;
  }

  runSync<T>(site: string, fn: () => T): T {
    const span = this.beginSyncSpan(site);
    try {
      const value = fn();
      this.endSpan(span, "ok");
      return value;
    } catch (error) {
      this.endSpan(span, "failed");
      throw error;
    }
  }

  async runStage<T>(
    site: string,
    fn: () => Promise<T>,
    classify?: (value: T) => "ok" | "failed",
  ): Promise<T> {
    const startedAt = this.clock.nowMs();
    try {
      const value = await fn();
      this.recordStage(site, this.clock.nowMs() - startedAt, classify?.(value) ?? "ok");
      return value;
    } catch (error) {
      this.recordStage(site, this.clock.nowMs() - startedAt, "failed");
      throw error;
    }
  }

  /**
   * A finished stage is worth a log line only when it was slow (the same inclusive
   * `slowThresholdMs` rule as {@link recordRequest}) or did not succeed. A fast "ok" stage is
   * the normal case: writing it floods the bounded log and evicts the slow operations it exists
   * to keep. A failed stage is always kept, however fast, because the failure is the signal.
   */
  private recordStage(site: string, durationMs: number, outcome: "ok" | "failed"): void {
    if (outcome === "ok" && durationMs < this.slowThresholdMs) return;
    this.recordMeasurement(site, durationMs, outcome);
  }

  recordMeasurement(site: string, durationMs: number, outcome: "ok" | "failed" = "ok"): void {
    this.enqueueAppend({
      v: 1,
      ts: this.wallClock.now(),
      spanId: randomUUID(),
      phase: "end",
      site,
      durationMs: Math.max(0, durationMs),
      outcome,
    });
  }

  recordRequest(site: string, durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < this.slowThresholdMs) return;
    this.recordMeasurement(`request:${site}`, durationMs);
  }

  recordDiagnostic(record: Record<string, unknown>): boolean {
    this.diagnostic.offered++;
    const coverage = {
      ...this.diagnostic,
      pending: this.diagnosticIds.size,
      recorderHealthy: this.degraded.healthy,
      maxBytes: this.maxBytes,
      rotationCount: this.rotationCount,
    };
    let bytes: number;
    try { bytes = Buffer.byteLength(JSON.stringify({ ...record, coverage })); }
    catch { this.diagnostic.dropped++; return false; }
    if (this.closed || this.terminalReason !== null || this.diagnosticIds.size >= 1024 || bytes > 1024) {
      this.diagnostic.dropped++;
      return false;
    }
    this.diagnostic.enqueued++;
    this.enqueueAppend({ ...record, coverage }, true);
    return true;
  }

  private currentTerminalReason(): string | null {
    return this.terminalReason;
  }

  async flush(): Promise<void> {
    if (this.closed) return;
    if (this.currentTerminalReason() !== null) throw this.terminalError();
    // Rejects with SlowOpRecorderTerminatedError when the sink is lost —
    // finite, and never a false durable-drain success.
    try {
      await this.sink.flush();
    } catch (error) {
      if (error instanceof SlowOpRecorderTerminatedError) {
        this.handleTerminalFailure(this.currentTerminalReason() ?? "recorder_terminated");
        throw error;
      }
      this.handleTerminalFailure("recorder_terminated");
      throw this.terminalError();
    }
    if (this.currentTerminalReason() !== null) throw this.terminalError();
    // The marker round-tripped, but if the sink earlier acknowledged a write
    // it could not persist, durability is unproven — reject so flush()/close()
    // (and the production drain) never report a clean drain over a lost record.
    if (this.acknowledgedWriteFailure) {
      throw new SlowOpRecorderWriteError("recorder_write_failed");
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    // Best-effort drain that still tears the sink down and finishes finitely,
    // but preserves a terminal drain failure for the caller (index.ts maps it
    // to a nonzero exit so a lost drain never looks like a clean shutdown).
    let drainError: Error | undefined;
    try {
      await this.flush();
    } catch (error) {
      drainError = error instanceof Error ? error : new Error(String(error));
    }
    this.closed = true;
    await this.sink.close();
    if (drainError) throw drainError;
  }

  private endSpan(span: Span, outcome: "ok" | "failed"): void {
    this.enqueueAppend({
      v: 1,
      ts: this.wallClock.now(),
      spanId: span.spanId,
      phase: "end",
      site: span.site,
      durationMs: Math.max(0, this.clock.nowMs() - span.startedAt),
      outcome,
    });
  }

  private enqueueAppend(record: Record<string, unknown>, diagnostic = false): void {
    if (this.closed || this.terminalReason !== null) return;
    const id = randomUUID();
    this.pending.set(id, Date.parse(this.wallClock.now()));
    if (diagnostic) this.diagnosticIds.add(id);
    let settled = false;
    const onSettled = (outcome: SlowOpSinkWriteOutcome): void => {
      if (settled) return;
      settled = true;
      this.pending.delete(id);
      if (this.diagnosticIds.delete(id)) {
        if (outcome === "ok") this.diagnostic.acknowledged++;
        else this.diagnostic.failed++;
      }
      if (outcome === "failed") this.handleWriteFailure();
    };
    try {
      this.sink.append(record, onSettled);
    } catch {
      onSettled("terminated");
      this.handleTerminalFailure("recorder_post_failed");
    }
  }

  private handleWriteFailure(): void {
    this.acknowledgedWriteFailure = true;
    this.markDegraded("recorder_write_failed", "recorder.worker");
  }

  private terminalError(): SlowOpRecorderTerminatedError {
    return new SlowOpRecorderTerminatedError(this.terminalReason ?? "recorder_terminated");
  }

  /**
   * The single terminal-failure transition for every unrecoverable sink-loss
   * trigger. Idempotent (settles pending exactly once), marks health degraded
   * with the one-shot high-urgency signal, and clears pending diagnostic writes.
   */
  private handleTerminalFailure(reason: string, site = "recorder.worker"): void {
    if (this.terminalReason !== null) return;
    this.terminalReason = reason;
    this.markDegraded(reason, site);
    this.pending.clear();
    this.diagnostic.failed += this.diagnosticIds.size;
    this.diagnosticIds.clear();
  }

  private markDegraded(reason: string, site: string): void {
    if (!this.degraded.healthy) return;
    this.degraded = { healthy: false, reason, site };
    try {
      this.degradedHandler?.({ reason, site });
    } catch { /* best-effort degraded callback */ }
  }
}

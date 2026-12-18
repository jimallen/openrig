import { randomUUID } from "node:crypto";
import { BUILD_INFO } from "../build-info.js";
import type { MonotonicClock } from "./monotonic-clock.js";
import type { Clock } from "./time-values.js";
import type { SlowOperationInstrumentation } from "./slow-op-recorder.js";

export const DIAGNOSTIC_ATTEMPT_HEADER = "x-openrig-diagnostic-attempt";
export const DIAGNOSTIC_LIMITS = { requestsPerMinute: 128, active: 128, phases: 16, ageMs: 60_000, tickWindow: 40 } as const;
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Route = "rigs_list" | "rig_nodes";
type Phase = "node_arrival" | "hono_enter" | "hono_exit" | "handler_enter" | "handler_exit" | "sql_begin" | "sql_end" | "response_finish" | "response_close" | "request_aborted" | "trace_expired";
export interface Fields { status?: number; headersSent?: boolean; writableFinished?: boolean; failed?: boolean }
export type QueryObservation = (phase: "begin" | "end", failed?: boolean) => void;

/** The response's state at one moment, in the domain's words. */
export interface ResponseState { status: number; headSent: boolean; fullyWritten: boolean }
/** What happens to a request after it arrives: the caller walks away, the response is complete, the connection to it ends. */
export interface RequestLifecycle { abandoned(): void; responseCompleted(): void; responseEnded(): void }
/** A request arriving at the HTTP edge, as the observer needs to know it. The edge's adapter builds it from whatever server it runs on. */
export interface ArrivingRequest {
  method?: string | undefined; url?: string | undefined;
  /** Diagnostic header name and value, in arrival order, duplicates kept; no other header crosses the edge. */
  headers: readonly (readonly [name: string, value: string])[];
  /** Opaque identity the edge later hands to `begin` for the same request. */
  handle: object;
  responseState(): ResponseState;
  /** Report the request's lifecycle to the callbacks; the returned function stops reporting. */
  watch(lifecycle: RequestLifecycle): () => void;
}

/** One admitted inventory request, as the HTTP edge drives it: the framework's enter and exit, the handler's, and the query's. */
export interface InventoryRequestObservation {
  enter(): void;
  exit(fields: Fields): void;
  handlerEnter(): void;
  handlerExit(fields: Fields): void;
  query: QueryObservation;
}
interface Trace {
  attemptId: string; serverRequestId: string; route: Route; started: number;
  phases: Set<Phase>; entered: boolean; exited: boolean; closed: boolean; retired: boolean;
  detach: () => void;
}

export function inventoryDiagnosticRoute(method: string | undefined, url: string | undefined): Route | null {
  if (method !== "GET" || !url) return null;
  const path = url.split("?", 1)[0];
  if (path === "/api/rigs") return "rigs_list";
  return /^\/api\/rigs\/[^/]+\/nodes$/.test(path ?? "") ? "rig_nodes" : null;
}

/** Correlation only: never an identity, authorization or deduplication key. */
export function inventoryAttemptId(headers: readonly (readonly [string, string])[]): string | undefined {
  let token: string | undefined;
  for (const [name, value] of headers) {
    if (name.toLowerCase() !== DIAGNOSTIC_ATTEMPT_HEADER) continue;
    if (token !== undefined || !UUID4.test(value)) return undefined;
    token = value;
  }
  return token;
}

/** Bounded measurement at existing HTTP/tick seams. No timers, I/O wait or request authority. */
export class RequestPhaseObserver {
  private readonly sink: SlowOperationInstrumentation;
  private readonly clock: MonotonicClock;
  private readonly utc: Clock;
  private readonly traces: WeakMap<object, Trace> = new WeakMap();
  private readonly active: Set<Trace> = new Set();
  private readonly epoch = randomUUID();
  private readonly started: number;
  private seq = 0;
  private windowStart: number;
  private admitted = 0;
  private rejected = 0;
  private expired = 0;
  private observerErrors = 0;
  private stopped = false;
  private ticks: { from: number; to: number }[] = [];

  constructor(
    sink: SlowOperationInstrumentation,
    clock: MonotonicClock,
    utc: Clock,
  ) {
    this.sink = sink;
    this.clock = clock;
    this.utc = utc;
    this.started = this.windowStart = clock.nowMs();
    this.record("activated", { limits: DIAGNOSTIC_LIMITS, build: BUILD_INFO });
  }

  private record(phase: string, fields: Record<string, unknown>): void {
    try {
      this.sink.recordDiagnostic?.({ schema: "openrig.request-phase/v1", epoch: this.epoch,
        seq: ++this.seq, utc: this.utc.now(), elapsedMs: Math.max(0, this.clock.nowMs() - this.started), phase,
        rejected: this.rejected, expired: this.expired, observerErrors: this.observerErrors, ...fields });
    } catch { this.observerErrors++; }
  }

  private emit(trace: Trace, phase: Phase, fields: Fields = {}): void {
    if (trace.retired || trace.phases.has(phase)) return;
    if (trace.phases.size >= DIAGNOSTIC_LIMITS.phases) { this.observerErrors++; return; }
    trace.phases.add(phase);
    const first = this.ticks[0];
    const last = this.ticks.at(-1);
    this.record(phase, { attemptId: trace.attemptId, serverRequestId: trace.serverRequestId, route: trace.route,
      requestElapsedMs: Math.max(0, this.clock.nowMs() - trace.started), ...fields,
      ...(first && last ? { loop: { sampledAtMs: last.to - this.started, lastTickAgeMs: Math.max(0, this.clock.nowMs() - last.to),
        windowStartMs: first.from - this.started, maxGapMs: Math.max(...this.ticks.map(t => t.to - t.from)), samples: this.ticks.length } } : {}) });
  }

  /** Called by the HTTP edge's listener, before the framework sees the request. */
  observeArrival = (request: ArrivingRequest): void => {
    try {
      const route = inventoryDiagnosticRoute(request.method, request.url);
      if (this.stopped || !route) return;
      const attemptId = inventoryAttemptId(request.headers);
      if (!attemptId) return;
      const at = this.clock.nowMs();
      if (at - this.windowStart >= 60_000) { this.windowStart = at; this.admitted = 0; }
      if (this.active.size >= DIAGNOSTIC_LIMITS.active || this.admitted >= DIAGNOSTIC_LIMITS.requestsPerMinute) {
        this.rejected++; return;
      }
      this.admitted++;
      const beforeDetachWired = (): void => undefined;
      const trace: Trace = { attemptId, serverRequestId: randomUUID(), route, started: at, phases: new Set(),
        entered: false, exited: false, closed: false, retired: false, detach: beforeDetachWired };
      const fields = (): Fields => {
        const state = request.responseState();
        return { status: state.status, headersSent: state.headSent, writableFinished: state.fullyWritten };
      };
      const stopWatching = request.watch({
        responseCompleted: () => { this.safe(() => { this.emit(trace, "response_finish", fields()); }); },
        responseEnded: () => { this.safe(() => {
          this.emit(trace, "response_close", fields()); trace.closed = true;
          if (trace.exited || !trace.entered) this.retire(trace);
        }); },
        abandoned: () => { this.safe(() => { this.emit(trace, "request_aborted"); }); },
      });
      trace.detach = () => { stopWatching(); this.traces.delete(request.handle); };
      this.traces.set(request.handle, trace); this.active.add(trace);
      this.emit(trace, "node_arrival");
    } catch { this.observerErrors++; }
  };

  private safe(fn: () => void): void { try { fn(); } catch { this.observerErrors++; } }
  private retire(trace: Trace): void {
    trace.retired = true; this.active.delete(trace); trace.detach();
  }

  /** The observation of a request the edge's listener admitted (keyed by the handle its arrival carried), or undefined when it was not admitted. */
  begin(handle: object): InventoryRequestObservation | undefined {
    const trace = this.traces.get(handle);
    if (!trace) return undefined;
    return {
      enter: () => { this.safe(() => { trace.entered = true; this.emit(trace, "hono_enter"); }); },
      exit: (fields) => { this.safe(() => {
        this.emit(trace, "hono_exit", fields); trace.exited = true;
        if (trace.closed) this.retire(trace);
      }); },
      handlerEnter: () => { this.safe(() => { this.emit(trace, "handler_enter"); }); },
      handlerExit: (fields) => { this.safe(() => { this.emit(trace, "handler_exit", fields); }); },
      query: (phase, failed) => { this.safe(() => { this.emit(trace, phase === "begin" ? "sql_begin" : "sql_end", { failed: Boolean(failed) }); }); },
    };
  }

  /** Reuses EventLoopMonitor's tick; an unfinished stall has no invented end. */
  tick(at: number, previous: number): void {
    this.safe(() => {
      if (this.stopped) return;
      this.ticks.push({ from: previous, to: at });
      if (this.ticks.length > DIAGNOSTIC_LIMITS.tickWindow) this.ticks.shift();
      const gapMs = Math.max(0, at - previous);
      if (gapMs - 250 >= 250) this.record("event_loop_gap", { fromMs: previous - this.started, toMs: at - this.started, gapMs });
      for (const trace of this.active) {
        if (at - trace.started < DIAGNOSTIC_LIMITS.ageMs) continue;
        this.expired++; this.emit(trace, "trace_expired"); this.retire(trace);
      }
    });
  }

  close(): void {
    this.safe(() => {
      if (this.stopped) return;
      this.record("stopped", { incompleteActive: this.active.size }); this.stopped = true;
      for (const trace of this.active) this.retire(trace);
    });
  }
}

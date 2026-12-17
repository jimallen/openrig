import type { MonotonicClock } from "./monotonic-clock.js";
import type { Clock } from "./time-values.js";

/**
 * OPR.0.4.3.21 — daemon event-loop health instrumentation.
 *
 * A daemon can be alive + listening (PID up, port bound) yet have a WEDGED /
 * starved event loop (~100% CPU) so it cannot service requests — `/healthz`
 * goes silent because it runs on the same loop. This monitor is the cheap
 * wedge detector: a scheduling-delay and utilization probe ({@link EventLoopProbe})
 * plus a `lastTickAt` timestamp refreshed by a cheap unref'd interval. A starving
 * loop stops firing the interval, so `lastTickAgeMs` grows without bound — the
 * deterministic stall signal.
 *
 * Runtime instrumentation is supplied behind the {@link EventLoopProbe} and
 * {@link MonotonicClock} outbound ports. Exposed via the existing `/healthz` surface.
 */

// ---------------------------------------------------------------------------
// Named thresholds (PROVEN by tests — see event-loop-monitor.test.ts and the
// backend stress proof). No magic numbers: every constant below is anchored to
// the daemon's EXISTING, already-proven 250 ms healthz-probe bound
// (packages/cli/src/daemon-lifecycle.ts HEALTHZ_PROBE_TIMEOUT_MS) so the
// event-loop verdict and the CLI's healthz timeout agree on what "starved"
// means, rather than inventing a fresh number.
// ---------------------------------------------------------------------------

/**
 * Histogram sampling resolution (ms). Node's default for
 * monitorEventLoopDelay; fine enough to catch sub-second stalls at negligible
 * (libuv-timer) overhead.
 */
export const EVENT_LOOP_DELAY_RESOLUTION_MS = 10;

/**
 * How often `lastTickAt` is refreshed (ms). 4 Hz is cheap; a wedged loop stops
 * firing this interval, so `lastTickAgeMs` becomes the deterministic stall
 * signal (it grows by real wall-clock time while the loop is blocked).
 */
export const EVENT_LOOP_TICK_INTERVAL_MS = 250;

/**
 * Mean event-loop delay (ms) at/above which the loop is considered starved.
 * Anchored to the existing 250 ms healthz-probe timeout: a loop whose mean
 * scheduling delay reaches the probe timeout will start FAILING healthz, so
 * this is the coherent boundary already lived-in by the codebase.
 */
export const EVENT_LOOP_LAG_UNHEALTHY_MS = 250;

/**
 * `lastTickAgeMs` (ms) at/above which the loop is considered stalled. 4x the
 * tick interval — an unambiguous stall (four missed ticks), well clear of
 * scheduler jitter, and equal to the healthz retry envelope so a stall this
 * long is one the operator would already be seeing as an unresponsive daemon.
 */
export const LAST_TICK_STALE_MS = 1000;

/**
 * The stress-proof bound: under route load `/healthz` MUST answer within this
 * many ms. Same 250 ms anchor — if healthz can't answer within the probe
 * timeout, the CLI already reports the daemon unresponsive, so the proof holds
 * the hot paths to that same responsiveness contract.
 */
export const HEALTHZ_RESPONSIVENESS_BUDGET_MS = 250;

export interface EventLoopHealthInput {
  lagMeanMs: number;
  lastTickAgeMs: number;
}

/**
 * Pure health verdict over the two thresholds. Kept pure + exported so the
 * exact boundaries are unit-provable without depending on real event-loop
 * timing (which is inherently non-deterministic).
 */
export function evaluateEventLoopHealthy(input: EventLoopHealthInput): boolean {
  return input.lagMeanMs < EVENT_LOOP_LAG_UNHEALTHY_MS
    && input.lastTickAgeMs < LAST_TICK_STALE_MS;
}

/** Point-in-time event-loop scheduling delay summary in milliseconds. */
export interface LoopDelaySample {
  readonly meanMs: number;
  readonly p99Ms: number;
}

/**
 * Outbound port: host event-loop scheduling delay and utilization probe (workspaces-4irw9).
 *
 * The domain monitor owns the health thresholds, tick cadence, last-tick staleness,
 * and diagnostic tick fan-out; an adapter owns the runtime instrumentation primitive.
 */
export interface EventLoopProbe {
  start(): void;
  stop(): void;
  readDelay(): LoopDelaySample;
  readUtilization(): number;
}

export interface EventLoopSnapshot {
  /** Mean event-loop delay in ms. */
  lagMeanMs: number;
  /** p99 event-loop delay in ms. */
  lagP99Ms: number;
  /** Event-loop utilization ratio (0..1) over the monitor's lifetime. */
  utilization: number;
  /** Wall-clock ms since the last recorded tick (grows while the loop stalls). */
  lastTickAgeMs: number;
  /** Verdict from {@link evaluateEventLoopHealthy}. */
  healthy: boolean;
}

export interface EventLoopMonitorOptions {
  /** Outbound event-loop scheduling delay and utilization probe. */
  probe: EventLoopProbe;
  /** Outbound monotonic elapsed-time clock for tick intervals. */
  monotonicClock: MonotonicClock;
  /** Outbound wall clock for `lastTickAt` / `lastTickAgeMs` (grows across host stalls). */
  clock: Clock;
  /** lastTick refresh interval (ms). Defaults to {@link EVENT_LOOP_TICK_INTERVAL_MS}. */
  tickIntervalMs?: number;
  /**
   * Start the probe + tick interval immediately. Default true. Tests pass
   * false to drive `recordTick()` + injected clocks deterministically.
   */
  autoStart?: boolean;
  /** Optional diagnostic observation on the existing tick; never a new timer. */
  onTick?: (at: number, previous: number) => void;
}

export class EventLoopMonitor {
  private readonly probe: EventLoopProbe;
  private readonly monotonicClock: MonotonicClock;
  private readonly clock: Clock;
  private readonly tickIntervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastTickAt: number;
  private started = false;
  private monotonicTick: number;
  private readonly onTick: ((at: number, previous: number) => void) | undefined;

  constructor(opts: EventLoopMonitorOptions) {
    this.probe = opts.probe;
    this.monotonicClock = opts.monotonicClock;
    this.clock = opts.clock;
    this.monotonicTick = this.monotonicClock.nowMs();
    this.onTick = opts.onTick;
    this.tickIntervalMs = opts.tickIntervalMs ?? EVENT_LOOP_TICK_INTERVAL_MS;
    this.lastTickAt = Date.parse(this.clock.now());
    if (opts.autoStart !== false) this.start();
  }

  /** Enable the probe and start the tick interval (unref'd — never holds the process open). */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.probe.start();
    this.lastTickAt = Date.parse(this.clock.now());
    this.monotonicTick = this.monotonicClock.nowMs();
    this.timer = setInterval(() => { this.recordTick(); }, this.tickIntervalMs);
    // A monitor tick must never keep the daemon alive on its own.
    this.timer.unref();
  }

  /** Refresh the last-tick timestamp. Exposed for deterministic tests. */
  recordTick(): void {
    this.lastTickAt = Date.parse(this.clock.now());
    const previous = this.monotonicTick;
    this.monotonicTick = this.monotonicClock.nowMs();
    try { this.onTick?.(this.monotonicTick, previous); } catch { /* Health never depends on diagnostics. */ }
  }

  snapshot(): EventLoopSnapshot {
    const delay = this.probe.readDelay();
    const lagMeanMs = Number.isFinite(delay.meanMs) ? delay.meanMs : 0;
    const lagP99Ms = Number.isFinite(delay.p99Ms) ? delay.p99Ms : 0;
    const utilization = this.probe.readUtilization();
    const lastTickAgeMs = Math.max(0, Date.parse(this.clock.now()) - this.lastTickAt);
    return {
      lagMeanMs,
      lagP99Ms,
      utilization,
      lastTickAgeMs,
      healthy: evaluateEventLoopHealthy({ lagMeanMs, lastTickAgeMs }),
    };
  }

  /** Disable the probe and clear the tick interval. Idempotent. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.started) {
      this.probe.stop();
      this.started = false;
    }
  }
}

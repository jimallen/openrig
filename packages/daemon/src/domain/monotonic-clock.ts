/**
 * Outbound port: monotonic elapsed-time clock in milliseconds (workspaces-4irw9).
 *
 * Domain instrumentation (`SlowOpRecorder`, `RequestPhaseObserver`, `EventLoopMonitor`)
 * measures durations and event-loop gaps through this port so it never depends on
 * wall-clock jumps or `node:perf_hooks`. Node implementation: `src/adapters/node-monotonic-clock.ts`,
 * wired at the composition root (`src/startup.ts`).
 */
export interface MonotonicClock {
  nowMs(): number;
}

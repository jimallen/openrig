/**
 * Outbound port: monotonic elapsed-time clock in milliseconds (workspaces-4irw9).
 *
 * Domain instrumentation measures durations and event-loop gaps through this port
 * so elapsed-time calculations stay independent of wall-clock jumps and host runtime APIs.
 */
export interface MonotonicClock {
  nowMs(): number;
}

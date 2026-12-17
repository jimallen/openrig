import { instantOf, type Clock, type Instant } from "../../src/domain/time-values.js";

/** Reads a test's controllable time source (a Date or Instant callback) through the shared Clock port; every call re-reads the source, so a test that advances its time still drives the clock (workspaces-43k2.76 C8). */
export function clockReading(now: () => Date | Instant): Clock {
  return { now: () => instantOf(new Date(now())) };
}

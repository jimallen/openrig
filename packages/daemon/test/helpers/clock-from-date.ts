import { instantOf, type Clock } from "../../src/domain/time-values.js";

/** Adapt a test's controlled Date to the domain's shared clock port. */
export function clockFromDate(read: () => Date): Clock {
  return { now: () => instantOf(read()) };
}

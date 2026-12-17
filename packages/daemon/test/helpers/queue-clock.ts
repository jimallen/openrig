import { instantOf, type Clock, type Instant } from "../../src/domain/time-values.js";

type QueueTime = Date | Instant | string | number;

/** The shared Clock over a test's queue time: a fixed moment, or a callback the test advances (re-read on every call) (workspaces-43k2.76 C4). */
export function queueClock(time: QueueTime | (() => QueueTime)): Clock {
  return { now: () => instantOf(new Date(typeof time === "function" ? time() : time)) };
}

import { parseInstant, type Clock } from "../../src/domain/time-values.js";

/** Fixed wall clock for tests that do not assert capture timestamps. */
export const transcriptTestClock: Clock = { now: () => parseInstant("2026-03-04T05:06:07.000Z") };

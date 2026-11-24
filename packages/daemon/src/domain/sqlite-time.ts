import { storedInstantOf, type Instant } from "./time-values.js";

/** Epoch ms for a SQLite `datetime('now')` stamp ("YYYY-MM-DD HH:MM:SS", UTC, no zone marker).
 * A bare Date.parse reads that form as LOCAL time, skewing it by the host's UTC offset.
 * Values that already carry a zone (ISO with Z or ±HH:MM) parse unchanged. NaN when unparseable. */
export function parseSqliteUtcMs(value: string): number {
  return Date.parse(/Z$|[+-]\d\d:\d\d$/.test(value) ? value : `${value.replace(" ", "T")}Z`);
}

/** The Instant of a stored time: canonical ISO or SQLite UTC datetime text exactly (storedInstantOf, one rule with storedTransitionInstant); null when the text is no such moment (an impossible date, an offset, a missing-ms or no-Z spelling, free text). The caller keeps the raw text beside it, so a damaged row still lists. */
export function storedInstantOrNull(text: string | null | undefined): Instant | null {
  return text === null || text === undefined ? null : storedInstantOf(text);
}

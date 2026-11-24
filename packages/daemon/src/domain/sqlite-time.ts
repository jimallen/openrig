import { instantOf, type Instant } from "./time-values.js";

/** Epoch ms for a SQLite `datetime('now')` stamp ("YYYY-MM-DD HH:MM:SS", UTC, no zone marker).
 * A bare Date.parse reads that form as LOCAL time, skewing it by the host's UTC offset.
 * Values that already carry a zone (ISO with Z or ±HH:MM) parse unchanged. NaN when unparseable. */
export function parseSqliteUtcMs(value: string): number {
  return Date.parse(/Z$|[+-]\d\d:\d\d$/.test(value) ? value : `${value.replace(" ", "T")}Z`);
}

/** The Instant of a stored time, read as parseSqliteUtcMs reads it (ISO with a zone, or SQLite's UTC datetime text); null when the text is no moment. The caller keeps the raw text beside it, so a damaged row still lists as written. */
export function storedInstantOrNull(text: string | null | undefined): Instant | null {
  if (text === null || text === undefined) return null;
  const ms = parseSqliteUtcMs(text);
  return Number.isNaN(ms) ? null : instantOf(new Date(ms));
}

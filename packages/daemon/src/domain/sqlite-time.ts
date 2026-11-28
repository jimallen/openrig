import { storedInstantMs, storedInstantOf, type Instant } from "./time-values.js";

/** What a connection needs to carry a SQL function: better-sqlite3's `Database.function`, by shape, so this module imports no driver. */
export interface SqlFunctionHost {
  function(name: string, options: { deterministic: boolean }, fn: (value: unknown) => unknown): unknown;
}

/** Register `stored_instant_ms(text)`, storedInstantMs in SQL (epoch ms, NULL when unreadable), on a connection to the daemon's own
 *  database. Every factory of such a connection calls it, the read-only ones included (workspaces-6tqw), so a query ordering by a stored
 *  instant runs on whichever handle reads it. */
export function registerStoredInstantMs(db: SqlFunctionHost): void {
  db.function("stored_instant_ms", { deterministic: true }, (value: unknown) => storedInstantMs(typeof value === "string" ? value : null));
}

/** Epoch ms for a SQLite `datetime('now')` stamp ("YYYY-MM-DD HH:MM:SS", UTC, no zone marker).
 * A bare Date.parse reads that form as LOCAL time, skewing it by the host's UTC offset.
 * Values that already carry a zone (ISO with Z or ±HH:MM) parse unchanged. NaN when unparseable. */
export function parseSqliteUtcMs(value: string): number {
  return Date.parse(/Z$|[+-]\d\d:\d\d$/.test(value) ? value : `${value.replace(" ", "T")}Z`);
}

/** The Instant of a stored time: ISO-Z with or without milliseconds or SQLite UTC datetime text exactly (storedInstantOf, one rule with storedTransitionInstant); null when the text is no such moment (an impossible date, an offset, a wrong fraction or no-Z spelling, free text). The caller keeps the raw text beside it, so a damaged row still lists. */
export function storedInstantOrNull(text: string | null | undefined): Instant | null {
  return text === null || text === undefined ? null : storedInstantOf(text);
}

/** The text bounds that bracket every stored form of a time on the UTC days of `from`..`to` (workspaces-hxz2): the one coarse filter SQL
 *  may apply to a stored queue time. Canonical ISO and SQLite's UTC datetime text both begin "YYYY-MM-DD", so any stored text of a moment
 *  on day D sorts at or after the text "D" and before the text "D+1". A column compared as `col >= floor AND col < ceiling` is therefore a
 *  superset of the rows whose time falls in the range, whichever form each was stored in, and it keeps the column's index seek. It is
 *  never the decision: the domain decides on the Instant (storedInstantMs). */
export function storedDayFloor(from: Instant): string {
  return from.slice(0, 10);
}

/** The ceiling past the last four-digit day, 9999-12-31: it sorts after every stored text of a time on that day, in either stored form
 *  (workspaces-laqq). The next day's own text would be an expanded year ("+010000-01-01"), and "+" sorts before every digit, so as a text
 *  bound it would exclude every four-digit stored time: a window ending that day would select nothing at all. */
export const LAST_STORED_DAY_CEILING = "9999-12-31\uffff";

/** The exclusive upper text bound for stored times on or before the UTC day of `to`: the next day's "YYYY-MM-DD" (see storedDayFloor),
 *  or LAST_STORED_DAY_CEILING when that next day has no four-digit year (a `to` on 9999-12-31 or later). */
export function storedDayCeiling(to: Instant): string {
  const day = new Date(`${to.slice(0, 10)}T00:00:00.000Z`);
  day.setUTCDate(day.getUTCDate() + 1);
  if (!(day.getUTCFullYear() <= 9999)) return LAST_STORED_DAY_CEILING;
  return day.toISOString().slice(0, 10);
}

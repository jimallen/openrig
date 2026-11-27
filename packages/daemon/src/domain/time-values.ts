// workspaces-pocg.15 (verify-sec2's nit on pocg.9 U1, same family as pocg.7's branded ids and Tier 1b's Runtime): a moment and a boot are not bare strings in a domain port.
//
//  Instant    one moment, as the ISO-8601 UTC string with milliseconds that Date.prototype.toISOString writes ("2026-11-23T10:00:00.000Z"). It is a string at rest
//             (the column, the wire) and an Instant inside the daemon, so a boot epoch, an id or a free string can no longer be passed where a moment belongs.
//  BootEpoch  one daemon boot (what a fresh start mints: a uuid). Compared for equality only, never ordered or parsed.
//
// Both are PURE brands: the type carries no behaviour. They are born in exactly three kinds of place: instantOf(date) for a moment the daemon reads off its own clock,
// parseInstant(text) / mintBootEpoch(text) where a stored or received string becomes the value (an adapter's row mapping, a boot), and nowhere else. The two mints that take
// a string VALIDATE and refuse a malformed one loudly (InvalidTimeValueError), so a bad row cannot travel as a plausible Instant. The template is QitemId (qitem-id.ts).

export type Instant = string & { readonly __instant: unique symbol };
export type BootEpoch = string & { readonly __bootEpoch: unique symbol };

/** The most bytes a boot epoch may take: the bound the telemetry source already applies to the epoch it carries (finite-telemetry.ts). */
export const MAX_BOOT_EPOCH_BYTES = 128;

export class InvalidTimeValueError extends Error {
  readonly code = "invalid_time_value";
  constructor(readonly kind: "instant" | "boot-epoch", readonly value: unknown, readonly reason: string, readonly where?: string) {
    super(`${where ? `${where}: ` : ""}${kind} ${JSON.stringify(typeof value === "string" ? value.slice(0, 80) : String(value))} is invalid: ${reason}`);
  }
}

/** A moment the daemon reads off its own clock. An invalid Date (NaN time) is refused, as toISOString itself would. */
export function instantOf(date: Date): Instant {
  if (Number.isNaN(date.getTime())) throw new InvalidTimeValueError("instant", "Invalid Date", "the date holds no moment");
  return date.toISOString() as Instant;
}

/**
 * A string that is to become an Instant: it must be the canonical form toISOString writes, so it round-trips (parse, then write back, gives the same text). That refuses an
 * empty string, free text, an offset or a missing-milliseconds spelling, SQLite's `YYYY-MM-DD HH:MM:SS`, an impossible date (month 13) and surrounding space.
 */
export function parseInstant(text: string, where?: string): Instant {
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) throw new InvalidTimeValueError("instant", text, "not a date", where);
  if (new Date(ms).toISOString() !== text) throw new InvalidTimeValueError("instant", text, "not the canonical ISO-8601 UTC form with milliseconds", where);
  return text as Instant;
}

/**
 * SQLite's `datetime('now')` text: "YYYY-MM-DD HH:MM:SS", UTC, no zone, no fraction (what a `DEFAULT (datetime('now'))` column holds).
 * An explicit parse of exactly that form into an Instant, validated through parseInstant (an impossible date or any other spelling is refused loudly).
 */
export function parseSqliteUtcInstant(text: string, where?: string): Instant {
  if (!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(text)) throw new InvalidTimeValueError("instant", text, "not SQLite's UTC datetime text (YYYY-MM-DD HH:MM:SS)", where);
  return parseInstant(`${text.replace(" ", "T")}.000Z`, where);
}

/** An Instant written back in SQLite's UTC datetime form (the inverse of parseSqliteUtcInstant; exact when the Instant has no milliseconds). */
export function sqliteUtcOf(instant: Instant): string {
  return instant.slice(0, 19).replace("T", " ");
}

/** A string that is to become a BootEpoch: non-blank, no surrounding space, within MAX_BOOT_EPOCH_BYTES. */
export function mintBootEpoch(text: string, where?: string): BootEpoch {
  if (typeof text !== "string" || text.trim() === "") throw new InvalidTimeValueError("boot-epoch", text, "blank", where);
  if (text !== text.trim()) throw new InvalidTimeValueError("boot-epoch", text, "surrounded by whitespace", where);
  if (new TextEncoder().encode(text).length > MAX_BOOT_EPOCH_BYTES) throw new InvalidTimeValueError("boot-epoch", text, `longer than ${MAX_BOOT_EPOCH_BYTES} bytes`, where);
  return text as BootEpoch;
}

/**
 * A time a store holds, as a port reads it back: `at` is the Instant when the stored text is the canonical form, null when it is not (a damaged or hand-written row, which a read does not refuse),
 * and `text` is what the store holds, so a listing's serialized form stays byte-identical. A decision reads `at`; only a display reads `text`.
 */
export interface StoredTime {
  readonly at: Instant | null;
  readonly text: string;
}

/**
 * The one reading of a stored time as a moment: canonical ISO text (parseInstant) or SQLite's own UTC datetime text (parseSqliteUtcInstant, lossless: UTC by definition); anything else,
 * an impossible date, an offset spelling, missing milliseconds or Z, free text, is null, so a damaged row still lists and a read never throws. The readers of stored times
 * (storedTransitionInstant, storedInstantOrNull, storedMomentOf) are this one function; storedTimeOf differs only in being canonical-ISO-only (it never reads SQLite's UTC text).
 */
export function storedInstantOf(text: string): Instant | null {
  try {
    return parseInstant(text);
  } catch (e) {
    if (!(e instanceof InvalidTimeValueError)) throw e;
  }
  try {
    return parseSqliteUtcInstant(text);
  } catch (e) {
    if (!(e instanceof InvalidTimeValueError)) throw e;
    return null;
  }
}

/**
 * The StoredTime of a stored text whose moment a decision reads (workspaces-j4r2): `at` is storedInstantOf, so SQLite's own UTC datetime text is read at its real
 * moment, not refused; anything else is null. Never throws. storedTimeOf below is the canonical-ISO-only mapping.
 */
export function storedMomentOf(text: string): StoredTime {
  return { at: storedInstantOf(text), text };
}

/** The StoredTime of a stored text: the adapter's row mapping. Never throws on a non-canonical text (its `at` is null). */
export function storedTimeOf(text: string, where?: string): StoredTime {
  try {
    return { at: parseInstant(text, where), text };
  } catch (error) {
    if (error instanceof InvalidTimeValueError) return { at: null, text };
    throw error;
  }
}

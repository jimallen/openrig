import type { Instant, TimeText } from "./types.js";
export type { Instant, TimeText } from "./types.js";
// workspaces-pocg.15 (verify-sec2's nit on pocg.9 U1, same family as pocg.7's branded ids and Tier 1b's Runtime): a moment and a boot are not bare strings in a domain port.
//
//  Instant    one moment, as the ISO-8601 UTC string with milliseconds that Date.prototype.toISOString writes ("2026-11-23T10:00:00.000Z"). It is a string at rest
//             (the column, the wire) and an Instant inside the daemon, so a boot epoch, an id or a free string can no longer be passed where a moment belongs.
//  BootEpoch  one daemon boot (what a fresh start mints: a uuid). Compared for equality only, never ordered or parsed.
//
// Both are PURE brands: the type carries no behaviour. They are born in exactly three kinds of place: instantOf(date) for a moment the daemon reads off its own clock,
// parseInstant(text) / mintBootEpoch(text) where a stored or received string becomes the value (an adapter's row mapping, a boot), and nowhere else. The two mints that take
// a string VALIDATE and refuse a malformed one loudly (InvalidTimeValueError), so a bad row cannot travel as a plausible Instant. The template is QitemId (qitem-id.ts).


export type BootEpoch = string & { readonly __bootEpoch: unique symbol };
export type EvidenceEpoch = string & { readonly __evidenceEpoch: unique symbol };

/** The most bytes a boot epoch may take: the bound the telemetry source already applies to the epoch it carries (finite-telemetry.ts). */
export const MAX_BOOT_EPOCH_BYTES = 128;

/** The most bytes an evidence epoch may take (classification attempts; same bound as BootEpoch). */
export const MAX_EVIDENCE_EPOCH_BYTES = 128;

export class InvalidTimeValueError extends Error {
  readonly kind: "instant" | "boot-epoch" | "evidence-epoch";
  readonly value: unknown;
  readonly reason: string;
  readonly where: string | undefined;
  readonly code = "invalid_time_value";
  constructor(kind: "instant" | "boot-epoch" | "evidence-epoch", value: unknown, reason: string, where?: string) {
    super(`${where ? `${where}: ` : ""}${kind} ${JSON.stringify(typeof value === "string" ? value.slice(0, 80) : String(value))} is invalid: ${reason}`);
    this.kind = kind;
    this.value = value;
    this.reason = reason;
    this.where = where;
  }
}

/** The wall clock as the domain reads it (workspaces-43k2.76 C0: moved here from domain/edg/ports.ts so every context shares one port beside
 * Instant; edg re-exports it). Domain code takes a Clock and never reads Date.now() / new Date() itself; the composition root supplies the
 * real one, tests a fake. A reading is an Instant, so a moment cannot be confused with a duration or a bare number.
 */
export interface Clock { now(): Instant }

/** This daemon process as a domain value (workspaces-43k2.76 C0, agreed with workspaces-43k2.74, whose F002 sites pass exactly this shape): its pid, and
 * the wall clock in epoch milliseconds for the uniqueness token of a temp or staging name. Domain code never reads process.pid or Date.now() for
 * these; the composition root supplies the real process (adapters/node-process-identity.ts).
 */
export interface ProcessIdentity {
  readonly pid: number;
  now(): number;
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
  if (new TextEncoder().encode(text).length > MAX_BOOT_EPOCH_BYTES) throw new InvalidTimeValueError("boot-epoch", text, `longer than ${String(MAX_BOOT_EPOCH_BYTES)} bytes`, where);
  return text as BootEpoch;
}

/** A string that is to become an EvidenceEpoch: non-blank, no surrounding space, within MAX_EVIDENCE_EPOCH_BYTES. */
export function mintEvidenceEpoch(text: string, where?: string): EvidenceEpoch {
  if (typeof text !== "string" || text.trim() === "") throw new InvalidTimeValueError("evidence-epoch", text, "blank", where);
  if (text !== text.trim()) throw new InvalidTimeValueError("evidence-epoch", text, "surrounded by whitespace", where);
  if (new TextEncoder().encode(text).length > MAX_EVIDENCE_EPOCH_BYTES) throw new InvalidTimeValueError("evidence-epoch", text, `longer than ${String(MAX_EVIDENCE_EPOCH_BYTES)} bytes`, where);
  return text as EvidenceEpoch;
}

/**
 * A time a store holds, as a port reads it back: `at` is the moment storedInstantOf reads in the stored text (canonical ISO (with or without milliseconds), or SQLite's own UTC datetime text), null when
 * no reading parses it (a damaged or hand-written row, which a read does not refuse), and `text` is what the store holds, so a listing's serialized form stays
 * byte-identical. A decision reads `at`; only a display reads `text`. storedTimeOf is the one mint (workspaces-j4r2).
 */
export interface StoredTime {
  readonly at: Instant | null;
  readonly text: string;
}

/**
 * The one reading of a stored time as a moment: canonical ISO text with or without milliseconds (normalized through parseInstant), or SQLite's own UTC datetime text (parseSqliteUtcInstant, lossless: UTC by definition); anything else,
 * an impossible date, an offset spelling, missing Z, free text, is null, so a damaged row still lists and a read never throws. The readers of stored times
 * (storedTransitionInstant, storedInstantOrNull, storedTimeOf) are this one function.
 */
export function storedInstantOf(text: string): Instant | null {
  try {
    const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(text) ? `${text.slice(0, -1)}.000Z` : text;
    return parseInstant(normalized);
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

/** The Instant of a stored time as epoch milliseconds, for a decision that does arithmetic on it; null when absent or when storedInstantOf
 *  cannot read it, so the caller states what an unreadable time means for its decision (workspaces-8vpk). */
export function storedInstantMs(text: string | null | undefined): number | null {
  if (!text) return null;
  const at = storedInstantOf(text);
  return at === null ? null : Date.parse(at);
}

/** Compare stored times by instant; unreadable times remain visible after readable ones. */
export function compareStoredInstants(a: string | null | undefined, b: string | null | undefined, direction: "asc" | "desc"): number {
  const left = storedInstantMs(a);
  const right = storedInstantMs(b);
  if (left === null) return right === null ? 0 : 1;
  if (right === null) return -1;
  return direction === "asc" ? left - right : right - left;
}



/** The TimeText of a source's time text, unchanged (the mint, at the anti-corruption translation of a write input). */
export function timeTextOf(text: string): TimeText {
  return text as TimeText;
}

/** The StoredTime of a stored text: the adapter's row mapping. `at` is storedInstantOf; never throws (a text no reading parses has a null `at`). */
export function storedTimeOf(text: string): StoredTime {
  return { at: storedInstantOf(text), text };
}

/**
 * Brand a stored or observed activity timestamp without mutating or rejecting legacy text:
 * canonical ISO-8601 UTC with milliseconds becomes a validated `Instant`; any other text
 * (non-canonical ISO, SQLite datetime, or damaged legacy text) is preserved verbatim as `TimeText`.
 */
export function activityTimeOf(text: string): Instant | TimeText {
  try {
    return parseInstant(text);
  } catch (e) {
    if (!(e instanceof InvalidTimeValueError)) throw e;
    return timeTextOf(text);
  }
}

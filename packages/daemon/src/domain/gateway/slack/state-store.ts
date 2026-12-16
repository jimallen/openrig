// Slice-11 slack-connector — durable, restart-surviving state.
//
// Three append-only JSONL stores, written to disk so they survive BOTH a
// connector restart AND a queue-daemon restart (locked item 2 + item 8):
//   - SeenStore     : delivery-dedup by id; a line is appended ONLY AFTER the
//                     side effect succeeds (outbound: after a 200 from Slack;
//                     inbound: after the durable qitem exists). At-least-once —
//                     a crash between success and append re-delivers a
//                     BYTE-IDENTICAL duplicate next run, never a drop.
//   - DeadLetterStore : the inbound never-drop net. An event that fails to land
//                     in the queue is appended (attempt-counted) BEFORE the
//                     failure path returns; drain() truncates and hands the
//                     lines back so the caller re-appends any that fail again
//                     ("zero-drop means zero, not zero-until-the-second-failure").
//   - InboundReceiptStore : credential-free ingress/lifecycle observations,
//                     with received recorded before filtering and a final disposition.
//
// FS + clock are injected so the whole thing is unit-testable with no real disk.
import path from "node:path";

export interface StateFsOps {
  readFileSync(p: string): string; // throws (ENOENT) when absent — callers treat as empty
  /** The file's text, or null when nothing is at the path. Any other failure throws. */
  readFileIfPresent(p: string): string | null;
  appendFileSync(p: string, data: string): void;
  writeFileSync(p: string, data: string): void;
  rename(from: string, to: string): void; // atomic same-dir replace
  mkdirp(dir: string): void;
}

function parseLines(raw: string): unknown[] {
  return raw
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        const parsed: unknown = JSON.parse(l);
        return parsed;
      } catch {
        return null; // tolerate a torn final line from a crash mid-append
      }
    })
    .filter((x): x is unknown => x !== null);
}

export interface SeenRecord {
  id: string;
  ts: string;
  status: string;
}

/**
 * Delivery-dedup log. `load()` reads the durable set from disk; `mark()` appends
 * AFTER the guarded side effect. Idempotent on id: a repeated id collapses in
 * `load()`'s Set, and callers gate the side effect on `!seen.has(id)` so a
 * duplicate is never re-delivered within a run.
 */
export class SeenStore {
  private readonly file: string;
  private readonly fsops: StateFsOps;
  private readonly now: () => Date;
  constructor(
    file: string,
    fsops: StateFsOps,
    now: () => Date = () => new Date(),
  ) {
    this.file = file;
    this.fsops = fsops;
    this.now = now;
  }

  load(): Set<string> {
    let raw: string;
    try {
      raw = this.fsops.readFileSync(this.file);
    } catch {
      return new Set();
    }
    return new Set(parseLines(raw).map((r) => (r as SeenRecord).id).filter((id) => typeof id === "string"));
  }

  /** Append a seen record. MUST be called only after the guarded side effect succeeds. */
  mark(id: string, status: string): void {
    this.fsops.mkdirp(path.dirname(this.file));
    this.fsops.appendFileSync(this.file, JSON.stringify({ id, ts: this.now().toISOString(), status }) + "\n");
  }

  /**
   * Seed existing ids as already-seen WITHOUT triggering the side effect
   * (locked item 9: enable-time backlog seeds as history, zero replay storm).
   */
  seed(ids: string[], status = "seeded"): number {
    if (ids.length === 0) return 0;
    this.fsops.mkdirp(path.dirname(this.file));
    const at = this.now().toISOString();
    const chunk = ids.map((id) => JSON.stringify({ id, ts: at, status })).join("\n") + "\n";
    this.fsops.appendFileSync(this.file, chunk);
    return ids.length;
  }
}

export interface DeadLetterEntry<T = unknown> {
  ev: T;
  at: string;
  attempts: number;
}

/**
 * Inbound never-drop net. Every event that fails to land is appended
 * (attempt-counted) BEFORE the error path returns.
 *
 * INTERRUPTION-SAFE retry (the B2 fix): retry does NOT truncate first. The
 * caller `readAll()`s (non-destructive), attempts each, then `replaceAll()`s the
 * file with ONLY the still-failing entries via an atomic temp-write + rename. So
 * the durable file always reflects the unrecovered set: a crash at ANY point
 * before the rename leaves the ORIGINAL file fully intact (at-least-once — a
 * since-landed event is skipped on re-read via the seen-set, so not even a dup).
 * There is no truncate-before-success window.
 */
export class DeadLetterStore<T = unknown> {
  private readonly file: string;
  private readonly fsops: StateFsOps;
  private readonly now: () => Date;
  constructor(
    file: string,
    fsops: StateFsOps,
    now: () => Date = () => new Date(),
  ) {
    this.file = file;
    this.fsops = fsops;
    this.now = now;
  }

  append(ev: T, attempts: number): void {
    this.fsops.mkdirp(path.dirname(this.file));
    this.fsops.appendFileSync(
      this.file,
      JSON.stringify({ ev, at: this.now().toISOString(), attempts } satisfies DeadLetterEntry<T>) + "\n",
    );
  }

  /** Non-destructive read of all durable entries. */
  readAll(): DeadLetterEntry<T>[] {
    let raw: string;
    try {
      raw = this.fsops.readFileSync(this.file);
    } catch {
      return [];
    }
    return parseLines(raw) as DeadLetterEntry<T>[];
  }

  /** Non-destructive read that keeps an ABSENT file apart from an UNREADABLE one.
   *  A caller that surfaces a count must not report a false zero when the file
   *  exists but could not be read: absent is a real empty set, any other error is
   *  a named read failure. */
  readResult(): { ok: true; entries: DeadLetterEntry<T>[] } | { ok: false; reason: string } {
    let raw: string | null;
    try {
      raw = this.fsops.readFileIfPresent(this.file);
    } catch (error) {
      return { ok: false, reason: (error as Error).message || "dead-letter file could not be read" };
    }
    if (raw === null) return { ok: true, entries: [] };
    return { ok: true, entries: parseLines(raw) as DeadLetterEntry<T>[] };
  }

  /** Atomically replace the durable set (temp-write + rename). Used after a retry pass. */
  replaceAll(entries: DeadLetterEntry<T>[]): void {
    this.fsops.mkdirp(path.dirname(this.file));
    const body = entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : "");
    const tmp = `${this.file}.tmp`;
    this.fsops.writeFileSync(tmp, body);
    this.fsops.rename(tmp, this.file); // atomic: original intact until this instant
  }

  /** Finish a retry snapshot without removing entries appended while it awaited I/O.
   * Match occurrences, not just event ids: a later identical append is still owed. */
  replaceBatch(processed: DeadLetterEntry<T>[], remaining: DeadLetterEntry<T>[]): void {
    const counts: Map<string, number> = new Map();
    for (const entry of processed) {
      const key = JSON.stringify(entry);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const appended = this.readAll().filter((entry) => {
      const key = JSON.stringify(entry);
      const count = counts.get(key) ?? 0;
      if (count === 0) return true;
      counts.set(key, count - 1);
      return false;
    });
    this.replaceAll([...remaining, ...appended]);
  }
}

export type InboundReceiptStatus =
  | "connect-attempt"
  | "connected"
  | "disconnected"
  | "connect-failed"
  | "received"
  | "accepted"
  | "ignored"
  | "refused"
  | "dead-lettered"
  | "handler-failed"
  | "replace-requested";

export interface InboundReceipt {
  at: string;
  generation: number;
  status: InboundReceiptStatus;
  envelopeId?: string | undefined;
  eventTs?: string | undefined;
  channel?: string | undefined;
  reason?: string | undefined;
  /** Slack's `hello` count of this app's open Socket Mode connections. */
  connections?: number;
}

/** Credential-free ingress/lifecycle ledger. A received receipt is appended before
 * handler filtering, then a final typed disposition follows. It deliberately has no
 * message body, sender, token, or secret fields. */
export class InboundReceiptStore {
  private readonly file: string;
  private readonly fsops: StateFsOps;
  private readonly now: () => Date;
  constructor(
    file: string,
    fsops: StateFsOps,
    now: () => Date = () => new Date(),
  ) {
    this.file = file;
    this.fsops = fsops;
    this.now = now;
  }

  append(receipt: Omit<InboundReceipt, "at">): void {
    this.fsops.mkdirp(path.dirname(this.file));
    this.fsops.appendFileSync(this.file, JSON.stringify({ at: this.now().toISOString(), ...receipt } satisfies InboundReceipt) + "\n");
  }

  readAll(): InboundReceipt[] {
    try {
      return parseLines(this.fsops.readFileSync(this.file)) as InboundReceipt[];
    } catch {
      return [];
    }
  }
}

/** Slack timestamps are decimal seconds with up to six fractional digits, not floats. */
export function slackMicros(value: unknown): bigint | null {
  if (typeof value !== "string" || !/^\d{1,12}\.\d{1,6}$/.test(value)) return null;
  const [seconds, fraction] = value.split(".");
  if (seconds === undefined || fraction === undefined) return null;
  return BigInt(seconds) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
}
export function slackTimestamp(micros: bigint): string {
  return `${String(micros / 1_000_000n)}.${String(micros % 1_000_000n).padStart(6, "0")}`;
}

export interface ChannelCoverage {
  coverageStart: string;
  coveredThrough: string;
  seedBasis: "newest-durable-landing" | "feature-adoption";
  pending?: { upper: string; nextLatest: string } | undefined;
  nextRetryAt?: number | undefined;
  /** Available history was scanned, but Slack reported older history beyond its plan limit. */
  historyLimited?: boolean;
}

function readOptional(file: string, fsops: StateFsOps): string | undefined {
  // Absent is undefined; any other failure throws: never replace unreadable existing coverage with a new floor.
  return fsops.readFileIfPresent(file) ?? undefined;
}

/** A scan boundary, not an event receipt. Status uses an in-memory snapshot, never this file. */
export class ChannelCoverageStore {
  private readonly file: string;
  private readonly fsops: StateFsOps;
  constructor(file: string, fsops: StateFsOps) {
    this.file = file;
    this.fsops = fsops;
  }

  private read(): Record<string, ChannelCoverage> {
    const raw = readOptional(this.file, this.fsops);
    if (raw === undefined) return {};
    const data: unknown = JSON.parse(raw);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("invalid coverage store");
    const record = data as Record<string, unknown>;
    for (const rawEntry of Object.values(record)) {
      if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) throw new Error("invalid coverage checkpoint");
      const c = rawEntry as Partial<ChannelCoverage>;
      const start = slackMicros(c.coverageStart), through = slackMicros(c.coveredThrough);
      if (start === null || through === null || start > through ||
        typeof c.seedBasis !== "string" || !["newest-durable-landing", "feature-adoption"].includes(c.seedBasis) ||
        (c.historyLimited !== undefined && typeof c.historyLimited !== "boolean") ||
        (c.nextRetryAt !== undefined && (!Number.isFinite(c.nextRetryAt) || c.nextRetryAt < 0))) throw new Error("invalid coverage checkpoint");
      if (c.pending) {
        const upper = slackMicros(c.pending.upper), next = slackMicros(c.pending.nextLatest);
        if (upper === null || next === null || next <= through || next > upper) throw new Error("invalid pending interval");
      }
    }
    return data as Record<string, ChannelCoverage>;
  }

  save(channel: string, coverage: ChannelCoverage): void {
    const data = this.read();
    Object.defineProperty(data, channel, { value: coverage, enumerable: true, configurable: true });
    this.fsops.mkdirp(path.dirname(this.file));
    this.fsops.writeFileSync(`${this.file}.tmp`, JSON.stringify(data) + "\n");
    this.fsops.rename(`${this.file}.tmp`, this.file);
  }

  initialize(channel: string, at: string, seenFile: string, receiptsFile: string): ChannelCoverage {
    const data = this.read();
    const existing = Object.hasOwn(data, channel) ? data[channel] : undefined;
    if (existing !== undefined) return existing;
    // Only once per channel. A live event can seed an upgrade, never advance later coverage.
    const candidates: string[] = [];
    for (const r of parseLines(readOptional(seenFile, this.fsops) ?? "") as SeenRecord[]) {
      if (typeof r.id === "string" && r.id.startsWith(`${channel}:`)) candidates.push(r.id.slice(channel.length + 1));
    }
    for (const r of parseLines(readOptional(receiptsFile, this.fsops) ?? "") as InboundReceipt[]) {
      if (r.status === "accepted" && r.channel === channel && r.eventTs) candidates.push(r.eventTs);
    }
    const valid: { ts: string; micros: bigint }[] = [];
    for (const ts of candidates) {
      const micros = slackMicros(ts);
      if (micros !== null) valid.push({ ts, micros });
    }
    valid.sort((a, b) => (a.micros < b.micros ? 1 : a.micros > b.micros ? -1 : 0));
    const floor = valid[0]?.ts ?? at;
    const coverage: ChannelCoverage = { coverageStart: floor, coveredThrough: floor,
      seedBasis: valid.length ? "newest-durable-landing" : "feature-adoption" };
    this.save(channel, coverage);
    return coverage;
  }
}

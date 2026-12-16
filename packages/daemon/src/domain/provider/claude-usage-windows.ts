// Slice 01 (OPR.0.7.0.1) — Claude usage windows for the provider view, built on what exists: the seats'
// status-line rate_limits samples (usage_samples, lane provider_window, migration 062: the context monitor
// appends each seat's reading when it advances) joined with the identity `claude auth status` reports on an
// explicit refresh (claude-auth-status-reader.ts).
//
// - Windows: for the 5-hour and weekly windows, the freshest sample across seats, observed at the sample's own
//   time (the status line's asOf), naming its seat. An idle seat stops advancing, so its windows age to stale.
//   Another seat's still-fresh sample with a different reset makes the window's level unknown: the seats may be on
//   different logins, and nothing is merged.
// - Identity: the daemon's Claude login as of the last refresh, held in memory only. The status line carries no
//   account identity, so nothing is written to the samples or any table (062's Option-A bar); every row says the
//   join is not proven to be the same login. Key: (orgId, email) plus the bucket; either missing is unresolved.
// - A refresh that reports another login freezes the earlier row as it was at its own last refresh; that row reads
//   stale (a later read exists). Nothing is merged or relabelled. A daemon restart starts with no identity.

import { setOff } from "../active-occupant.js";
import type { ClaudeAuthAnswer, ClaudeAuthReader } from "./claude-auth-status-reader.js";
import type { ClaudeUsageIdentity, ProviderUsageAllowance, UsageRefreshOutcome, UsageWindowRow } from "./provider-types.js";
import {
  UNRESOLVED_EARLIER_NOTE,
  UNRESOLVED_NOTE,
  UNRESOLVED_READS_KEPT,
  USAGE_CLOCK_TOLERANCE_MS,
  usageFreshness,
  usageLevel,
  type UsageReadOutcome,
  type UsageRefreshResult,
} from "./usage-windows.js";
import { instantOf, InvalidTimeValueError, parseInstant, parseSqliteUtcInstant, type Instant, type StoredTime } from "../time-values.js";

/** Parse a reader's observedAt into a canonical Instant: canonical ISO, no-ms/offset ISO, or SQLite UTC text
 *  ("YYYY-MM-DD HH:MM:SS", read as UTC). Empty or unparseable values return null so runRead() records a failed
 *  refresh instead of throwing across daemon/HTTP callers. */
function parseObservedInstant(text: string): Instant | null {
  try {
    return parseInstant(text);
  } catch (e) {
    if (!(e instanceof InvalidTimeValueError)) throw e;
  }
  try {
    return parseSqliteUtcInstant(text);
  } catch (e) {
    if (!(e instanceof InvalidTimeValueError)) throw e;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(text);
  if (!match) return null;
  const [year = NaN, month = NaN, day = NaN, hour = NaN, minute = NaN, second = NaN] = match.slice(1, 7).map(Number);
  if (match[8] !== undefined && (Number(match[9]) > 23 || Number(match[10]) > 59)) return null;
  const check = new Date(0);
  check.setUTCFullYear(year, month - 1, day);
  check.setUTCHours(hour, minute, second, 0);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day || check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute || check.getUTCSeconds() !== second) return null;
  const epoch = Date.parse(text);
  if (!Number.isFinite(epoch)) return null;
  return instantOf(new Date(epoch));
}

/** The status line's only bucket: its session and weekly windows cover all models. */
export const CLAUDE_STATUSLINE_BUCKET = "all models";
const WINDOWS = [
  { window: "five_hour", durationMins: 300 },
  { window: "weekly", durationMins: 10080 },
] as const;

export interface ClaudeWindowSample {
  seatSession: string;
  window: "five_hour" | "weekly";
  usedPercent: number;
  /** The window's reset as the status line wrote it, read back from the series. */
  resetsAt: StoredTime | null;
  /** The status line's own time for this reading, read back from the series. */
  sampledAt: StoredTime;
}

/** Another seat's fresh reading of the same window that disagrees with the one shown (its own numbers). */
export interface DisagreeingSeat {
  seatSession: string;
  usedPercent: number;
  resetsAt: StoredTime | null;
  observedAt: StoredTime;
}

/** A disagreeing seat as the provider view serves it: its stored times as text, each in its own position. */
type DisagreeingSeatView = Omit<DisagreeingSeat, "resetsAt" | "observedAt"> & { resetsAt: string | null; observedAt: string };

function disagreeingSeatView(d: DisagreeingSeat): DisagreeingSeatView {
  return { ...d, resetsAt: d.resetsAt?.text ?? null, observedAt: d.observedAt.text };
}

/** One window as shown: the freshest sample, plus the other seats whose fresh samples disagree with it. */
interface Pick {
  window: string;
  durationMins: number;
  usedPercent: number;
  resetsAt: StoredTime | null;
  observedAt: StoredTime;
  seatSession: string;
  disagreeing: DisagreeingSeat[];
}

function sameReset(a: StoredTime | null, b: StoredTime | null): boolean {
  if (a === null || b === null) return a === b;
  const am = Date.parse(a.text), bm = Date.parse(b.text);
  return Number.isFinite(am) && Number.isFinite(bm) ? Math.abs(am - bm) <= USAGE_CLOCK_TOLERANCE_MS : a.text === b.text;
}

function compareSampledNewestFirst(a: ClaudeWindowSample, b: ClaudeWindowSample): number {
  const am = Date.parse(a.sampledAt.text);
  const bm = Date.parse(b.sampledAt.text);
  const aValid = Number.isFinite(am);
  const bValid = Number.isFinite(bm);
  if (aValid !== bValid) return aValid ? -1 : 1;
  if (aValid && bValid && bm !== am) return bm - am;
  return a.seatSession.localeCompare(b.seatSession);
}

export function pickClaudeWindows(samples: ClaudeWindowSample[], now: string): Pick[] {
  const picks: Pick[] = [];
  for (const { window, durationMins } of WINDOWS) {
    const forWindow = samples.filter((s) => s.window === window)
      .sort(compareSampledNewestFirst);
    const freshest = forWindow[0];
    if (!freshest) continue;
    const disagreeing = forWindow.slice(1)
      .filter((s) => usageFreshness(s.sampledAt.text, now, null).freshness === "fresh" && !sameReset(s.resetsAt, freshest.resetsAt))
      .map((s) => ({ seatSession: s.seatSession, usedPercent: s.usedPercent, resetsAt: s.resetsAt, observedAt: s.sampledAt }));
    picks.push({ window, durationMins, usedPercent: freshest.usedPercent, resetsAt: freshest.resetsAt, observedAt: freshest.sampledAt, seatSession: freshest.seatSession, disagreeing });
  }
  return picks;
}

function windowRow(p: Pick, now: string, superseded: boolean): UsageWindowRow {
  const level = p.disagreeing.length > 0
    ? { level: "unknown" as const, levelReason: `Claude seats report different windows (possibly different logins): ${[p.seatSession, ...p.disagreeing.map((d) => d.seatSession)].join(", ")}` }
    : usageLevel({ window: p.window, durationMins: p.durationMins, usedPercent: p.usedPercent, resetsAt: p.resetsAt?.text ?? null }, null, now);
  return {
    window: p.window,
    durationMins: p.durationMins,
    usedPercent: p.usedPercent,
    remainingPercent: Math.max(0, 100 - p.usedPercent),
    resetsAt: p.resetsAt?.text ?? null,
    observedAt: p.observedAt.text,
    seatSession: p.seatSession,
    ...(p.disagreeing.length > 0 ? { disagreeingSeats: p.disagreeing.map(disagreeingSeatView) } : {}),
    ...level,
    ...usageFreshness(p.observedAt.text, now, null, superseded),
  };
}

export const claudeUsageIdentityKey = (i: ClaudeUsageIdentity): string | null =>
  (i.orgId !== null && i.email !== null ? `claude:org:${i.orgId}:email:${i.email}:${i.limitId}` : null);

export function claudeIdentityFromAuth(auth: ClaudeAuthAnswer["auth"]): ClaudeUsageIdentity {
  return {
    orgId: auth.orgId,
    limitId: CLAUDE_STATUSLINE_BUCKET,
    email: auth.email,
    orgName: auth.orgName,
    subscriptionType: auth.subscriptionType,
    source: auth.orgId !== null && auth.email !== null ? "claude auth status orgId and email" : "unresolved",
  };
}

const NOT_READ_IDENTITY: ClaudeUsageIdentity = {
  orgId: null, limitId: CLAUDE_STATUSLINE_BUCKET, email: null, orgName: null, subscriptionType: null, source: "unresolved",
};
const NO_SEAT = "no Claude seat has reported status-line rate limits yet";

/** The identity as of one refresh, with the windows as they were then (kept if a later refresh supersedes it). */
interface Snapshot {
  identity: ClaudeUsageIdentity;
  key: string | null;
  at: Instant;
  picks: Pick[];
}

export class ClaudeUsageWindows {
  private readonly deps: { readIdentity: ClaudeAuthReader; listSamples: () => ClaudeWindowSample[]; now?: () => string };
  private readonly now: () => string;
  private current: Snapshot | null = null;
  private readonly frozen: Map<string, Snapshot & { supersededAt: Instant }> = new Map();
  private frozenUnresolved: (Snapshot & { supersededAt: Instant })[] = [];
  private unresolvedDropped = 0;
  private lastRefresh: UsageRefreshOutcome | null = null;
  private inflight: Promise<UsageRefreshOutcome> | null = null;
  private lastSamples: ClaudeWindowSample[] | null = null;

  constructor(deps: { readIdentity: ClaudeAuthReader; listSamples: () => ClaudeWindowSample[]; now?: () => string }) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  /** One bounded identity read. A refresh asked for while one runs joins it. Windows always come from samples. */
  async refresh(): Promise<UsageRefreshResult> {
    if (this.inflight) return { refresh: { ...(await this.inflight), coalesced: true } };
    const run = this.runRead();
    this.inflight = run;
    try {
      return { refresh: { ...(await run), coalesced: false } };
    } finally {
      if (this.inflight === run) this.inflight = null;
    }
  }

  private async runRead(): Promise<UsageRefreshOutcome> {
    let outcome: UsageReadOutcome<ClaudeAuthAnswer>;
    try {
      outcome = await this.deps.readIdentity();
    } catch (error) {
      outcome = { ok: false, at: this.now(), reason: "auth_status_failed", detail: `the reader failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (!outcome.ok) {
      this.lastRefresh = { at: outcome.at, outcome: "failed", reason: outcome.reason, detail: outcome.detail };
      return this.lastRefresh;
    }
    const observedAt = parseObservedInstant(outcome.observedAt);
    if (observedAt === null) {
      this.lastRefresh = {
        at: this.now(),
        outcome: "failed",
        reason: "auth_status_failed",
        detail: `invalid observedAt timestamp: ${JSON.stringify(outcome.observedAt.slice(0, 80))}`,
      };
      return this.lastRefresh;
    }
    const identity = claudeIdentityFromAuth(outcome.auth);
    const key = claudeUsageIdentityKey(identity);
    let picks: Pick[] = [];
    try {
      picks = pickClaudeWindows(this.deps.listSamples(), observedAt);
    } catch { /* unreadable samples: the identity still lands; the view says the samples couldn't be read */ }
    const prev = this.current;
    // The same resolved login: the row continues. Anything else (another login, or an unresolved one, which can
    // never be matched) freezes the earlier row as it was at its own last refresh.
    if (prev && !(prev.key !== null && prev.key === key)) {
      const done = { ...prev, supersededAt: observedAt };
      if (prev.key !== null) this.frozen.set(prev.key, done);
      else {
        this.frozenUnresolved.push(done);
        while (this.frozenUnresolved.length > UNRESOLVED_READS_KEPT - 1) {
          this.frozenUnresolved.shift();
          this.unresolvedDropped += 1;
        }
      }
    }
    if (key !== null) this.frozen.delete(key);
    this.current = { identity, key, at: observedAt, picks };
    this.lastRefresh = { at: observedAt, outcome: "ok" };
    return this.lastRefresh;
  }

  /** Each seat's own latest samples as the last project() read them, from memory (no query of its own); null
   *  before any project() or when the samples couldn't be read. Unlike the served windows, which keep one sample
   *  per window, every seat that reported is here. */
  seatSamples(): ClaudeWindowSample[] | null {
    return this.lastSamples;
  }

  /** The served rows: samples and the identity in memory. It never starts a native read. */
  project(now: string): ProviderUsageAllowance[] {
    const source = { kind: "claude_statusline_samples", host: "local" } as const;
    let samples: ClaudeWindowSample[];
    let unreadable: string | null = null;
    try {
      samples = this.deps.listSamples();
    } catch (error) {
      samples = [];
      unreadable = `the status-line samples could not be read: ${error instanceof Error ? error.message : String(error)}`;
    }
    this.lastSamples = unreadable ? null : samples;
    const live = pickClaudeWindows(samples, now);
    const rows: ProviderUsageAllowance[] = [];
    const seatsOf = (picks: Pick[]) => [...new Set(picks.map((p) => p.seatSession))].join(", ");
    const current = this.current;
    const identity = current?.identity ?? NOT_READ_IDENTITY;

    if (live.length === 0) {
      rows.push({
        provider: "claude",
        identity: current ? identity : null,
        source,
        observedAt: null,
        seats: "unknown",
        windows: [],
        limitEvidence: null,
        latestFromSource: true,
        lastRefresh: this.lastRefresh,
        currentAvailability: "unknown",
        unavailableReason: unreadable ?? NO_SEAT,
      });
    } else {
      const windows = live.map((p) => windowRow(p, now, false));
      const resolved = identity.source !== "unresolved";
      const latestObservedAt = live.map((p) => p.observedAt.text).sort().at(-1);
      if (latestObservedAt === undefined) {
        throw new Error("Expected at least one live Claude usage window observation");
      }
      rows.push({
        provider: "claude",
        identity,
        source,
        observedAt: latestObservedAt,
        seats: "unknown",
        windows,
        limitEvidence: null,
        latestFromSource: true,
        lastRefresh: this.lastRefresh,
        currentAvailability: resolved && windows.every((w) => w.freshness === "fresh" && w.level !== "unknown") ? "known" : "unknown",
        identityNote: current
          ? `identity: the daemon's Claude login (claude auth status) as of the refresh at ${current.at}; windows: status-line readings from ${seatsOf(live)} at their own times; not proven to be the same login`
          : `identity not read yet (${setOff("rig provider status --refresh")}); windows: status-line readings from ${seatsOf(live)} at their own times`,
        ...(!resolved ? {
          unresolved: {
            note: current ? UNRESOLVED_NOTE : "identity not read yet: not matched to, merged with or replacing any other row",
            keptReads: UNRESOLVED_READS_KEPT,
            droppedReads: this.unresolvedDropped,
          },
        } : {}),
      });
    }

    const earlier = [...[...this.frozen.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, s]) => s), ...this.frozenUnresolved];
    for (const s of earlier) {
      const windows = s.picks.map((p) => windowRow(p, now, true));
      rows.push({
        provider: "claude",
        identity: s.identity,
        source,
        observedAt: s.picks.map((p) => p.observedAt.text).sort().at(-1) ?? null,
        seats: "unknown",
        windows,
        limitEvidence: null,
        latestFromSource: false,
        lastRefresh: this.lastRefresh,
        currentAvailability: "unknown",
        identityNote: `identity: the daemon's Claude login as of the refresh at ${s.at}; a refresh at ${s.supersededAt} reported another login; windows as they were at ${s.at}${s.picks.length > 0 ? ` (from ${seatsOf(s.picks)})` : " (none reported then)"}`,
        ...(s.identity.source === "unresolved" ? {
          unresolved: { note: UNRESOLVED_EARLIER_NOTE, keptReads: UNRESOLVED_READS_KEPT, droppedReads: this.unresolvedDropped },
        } : {}),
      });
    }
    return rows;
  }
}

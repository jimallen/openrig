// workspaces-pocg.9 U6a: the SQLite side of the usage series port (domain/usage-samples.ts): the append-only usage_samples table (migrations
// 062 and 105). It writes advance-only samples and answers the read questions the telemetry surface, the detectors and the provider windows
// ask. It judges nothing; every projection over the rows (burn, cost) stays in the domain.
import type { Database } from "better-sqlite3";
import { assertValidContextSample, assertValidProviderWindowSample, StoredUsageNumericUnavailableError, type ContextCostSample, type ContextSampleInput,
  type ProviderWindowSampleInput, type UsageSamples, type UsageSeriesQuery, type UsageSeriesRow, type UnavailableUsageNumber,
} from "../domain/usage-samples.js";
import type { ClaudeWindowSample } from "../domain/provider/claude-usage-windows.js";
import { storedTimeOf, type Instant, type TimeText } from "../domain/time-values.js";

/** Whether migration 062's usage_samples table exists (minimal test fixtures may omit it). A closed or broken database throws here,
 *  so the telemetry surface answers "unavailable" (503) rather than reading as empty (workspaces-vf4pb.2, review-262b follow-up). */
function hasUsageSamplesTable(db: Database): boolean {
  return db.prepare("PRAGMA table_info(usage_samples)").all().length > 0;
}

/** Whether migration 105's cost columns exist (a database built from 062 alone has none). */
function hasClientCostColumns(db: Database): boolean {
  try {
    const cols = db.prepare("PRAGMA table_info(usage_samples)").all() as { name: string }[];
    return cols.some((c) => c.name === "client_cost_estimate_usd") && cols.some((c) => c.name === "native_session_id");
  } catch {
    return false;
  }
}

/** Captures are stored at millisecond precision in UTC. Keep the indexed column
 * comparison, but compare an ISO cutoff's instant rather than its offset/spelling.
 * Both >= and < use the next stored instant for a sub-millisecond boundary. */
function capturedAtBound(value: TimeText): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return value;
  const [year = NaN, month = NaN, day = NaN, hour = NaN, minute = NaN, second = NaN] = match.slice(1, 7).map(Number);
  const local = new Date(0);
  local.setUTCFullYear(year, month - 1, day);
  local.setUTCHours(hour, minute, second, 0);
  if (local.getUTCFullYear() !== year || local.getUTCMonth() + 1 !== month ||
    local.getUTCDate() !== day || local.getUTCHours() !== hour ||
    local.getUTCMinutes() !== minute || local.getUTCSeconds() !== second) return value;
  const epoch = Date.parse(value);
  const betweenMilliseconds = /[1-9]/.test(match[7]?.slice(3) ?? "");
  const bound = epoch + (betweenMilliseconds ? 1 : 0);
  return Number.isFinite(bound) && Math.abs(bound) <= 8.64e15 ? new Date(bound).toISOString() : value;
}

// Fixed SELECT columns, with each database value untrusted until decoded below.
type UsageReadRow = Record<string, unknown> & Partial<Record<
  "id" | "lane" | "seat_session" | "node_id" | "source" | "sampled_at" | "captured_at" |
  "total_input_tokens" | "total_output_tokens" | "used_percentage" | "window" |
  "window_used_percent" | "resets_at" | "native_session_id" | "client_cost_estimate_usd", unknown
>>;

function storedUsageInteger(value: unknown): number | UnavailableUsageNumber | null {
  if (value === null || value === undefined) return null;
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value : { kind: "unavailable", reason: "stored usage number is invalid" };
}

function storedUsageCost(value: unknown): number | UnavailableUsageNumber | null {
  if (value === null || value === undefined) return null;
  return typeof value === "number" && Number.isFinite(value)
    ? value : { kind: "unavailable", reason: "stored usage number is invalid" };
}

export class SqliteUsageSamples implements UsageSamples {
  private readonly db: Database;
  private costColumns: boolean | null = null;

  constructor(db: Database) {
    this.db = db;
  }

  private withCost(): boolean {
    this.costColumns ??= hasClientCostColumns(this.db);
    return this.costColumns;
  }

  /** Append the context-lane sample IFF it advanced past the seat's latest row. One statement, so a second connection cannot land between the look
   *  at the latest row and the write (workspaces-pocg.9 U6a, verify-sec). A repeat of the latest row is the only refusal: an older value appended
   *  after a newer one is a change and is stored. `node_id = ?` keeps the old reading: a null node never matches, so it always appends. */
  appendContextSample(s: ContextSampleInput, capturedAt: Instant): boolean {
    assertValidContextSample(s);
    const cost = this.withCost();
    const nativeSessionId = s.nativeSessionId ?? null;
    const estimate = s.clientCostEstimateUsd ?? null;
    const sampledAt = s.sampledAt ?? null;
    const row = [sampledAt, s.totalInputTokens, s.totalOutputTokens, s.usedPercentage, ...(cost ? [nativeSessionId, estimate] : [])];
    const result = this.db
      .prepare(
        `INSERT INTO usage_samples
           (lane, seat_session, node_id, source, sampled_at, captured_at,
            total_input_tokens, total_output_tokens, used_percentage${cost ? ", native_session_id, client_cost_estimate_usd" : ""})
         SELECT 'context', ?, ?, ?, ?, ?, ?, ?, ?${cost ? ", ?, ?" : ""}
         WHERE NOT EXISTS (
           SELECT 1 FROM usage_samples
            WHERE id = (SELECT MAX(id) FROM usage_samples WHERE lane = 'context' AND seat_session = ? AND node_id = ?)
              AND sampled_at IS ? AND total_input_tokens IS ? AND total_output_tokens IS ? AND used_percentage IS ?${cost ? " AND native_session_id IS ? AND client_cost_estimate_usd IS ?" : ""})`,
      )
      .run(s.seatSession, s.nodeId, s.source, sampledAt, capturedAt, s.totalInputTokens, s.totalOutputTokens, s.usedPercentage,
        ...(cost ? [nativeSessionId, estimate] : []), s.seatSession, s.nodeId, ...row);
    return result.changes > 0;
  }

  /** Append the provider-window sample IFF it advanced past the seat's latest row for that window. One statement, for the same reason. */
  appendProviderWindowSample(s: ProviderWindowSampleInput, capturedAt: Instant): boolean {
    assertValidProviderWindowSample(s);
    const resetsAt = s.resetsAt ?? null;
    const result = this.db
      .prepare(
        `INSERT INTO usage_samples
           (lane, seat_session, source, sampled_at, captured_at,
            window, window_used_percent, resets_at)
         SELECT 'provider_window', ?, 'claude_statusline_json', ?, ?, ?, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM usage_samples
            WHERE id = (SELECT MAX(id) FROM usage_samples WHERE lane = 'provider_window' AND seat_session = ? AND window = ?)
              AND sampled_at IS ? AND window_used_percent IS ? AND resets_at IS ?)`,
      )
      .run(s.seatSession, s.asOf, capturedAt, s.window, s.usedPercent, resetsAt, s.seatSession, s.window, s.asOf, s.usedPercent, resetsAt);
    return result.changes > 0;
  }

  recordsCostEstimates(): boolean {
    return this.withCost();
  }

  series(query: UsageSeriesQuery): UsageSeriesRow[] {
    return this.readSeries(query, false);
  }

  completeSeries(query: UsageSeriesQuery): UsageSeriesRow[] {
    return this.readSeries(query, true);
  }

  private readSeries(q: UsageSeriesQuery, complete: boolean): UsageSeriesRow[] {
    if (!hasUsageSamplesTable(this.db)) return [];
    const where: string[] = [];
    const params: unknown[] = [];
    if (q.seatSession) { where.push("seat_session = ?"); params.push(q.seatSession); }
    if (q.lane) { where.push("lane = ?"); params.push(q.lane); }
    if (q.sinceIso) { where.push("captured_at >= ?"); params.push(capturedAtBound(q.sinceIso)); }
    if (q.untilIso) { where.push("captured_at < ?"); params.push(capturedAtBound(q.untilIso)); }
    const limit = q.limit && q.limit > 0 ? Math.floor(q.limit) : 10_000;
    const withCost = hasClientCostColumns(this.db);
    const rows: UsageReadRow[] = this.db
      .prepare(
        `SELECT id, lane, seat_session, node_id, source, sampled_at, captured_at,
                total_input_tokens, total_output_tokens, used_percentage,
                window, window_used_percent, resets_at${withCost ? ", native_session_id, client_cost_estimate_usd" : ""}
           FROM usage_samples
          ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
          ORDER BY captured_at ASC, id ASC
          ${complete ? "" : "LIMIT ?"}`,
      )
      .all(...params, ...(complete ? [] : [limit])) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r.id as number,
      lane: r.lane as string,
      seatSession: r.seat_session as string,
      nodeId: (r.node_id as string | null) ?? null,
      source: (r.source as string | null) ?? null,
      sampledAt: r.sampled_at === null || r.sampled_at === undefined ? null : storedTimeOf(r.sampled_at as string),
      capturedAt: storedTimeOf(r.captured_at as string),
      totalInputTokens: storedUsageInteger(r.total_input_tokens),
      totalOutputTokens: storedUsageInteger(r.total_output_tokens),
      usedPercentage: storedUsageCost(r.used_percentage),
      window: (r.window as string | null) ?? null,
      windowUsedPercent: storedUsageCost(r.window_used_percent),
      resetsAt: r.resets_at === null || r.resets_at === undefined ? null : storedTimeOf(r.resets_at as string),
      ...(withCost ? { nativeSessionId: (r.native_session_id as string | null) ?? null,
        clientCostEstimateUsd: storedUsageCost(r.client_cost_estimate_usd) } : {}),
    }));
  }

  seatsWithSamples(): string[] {
    if (!hasUsageSamplesTable(this.db)) return [];
    return (this.db.prepare(`SELECT DISTINCT seat_session AS s FROM usage_samples`).all() as { s: string }[]).map((r) => r.s);
  }

  contextCostSamples(seatSession?: string): ContextCostSample[] {
    const withCost = hasClientCostColumns(this.db);
    const rows = this.db.prepare(
      `SELECT id, seat_session, source, sampled_at, captured_at, total_input_tokens, total_output_tokens,
              ${withCost ? "native_session_id, client_cost_estimate_usd" : "NULL AS native_session_id, NULL AS client_cost_estimate_usd"}
         FROM usage_samples
        WHERE lane = 'context'${seatSession ? " AND seat_session = ?" : ""}
        ORDER BY seat_session ASC, id ASC`,
    ).all(...(seatSession ? [seatSession] : [])) as {
      id: number; seat_session: string; source: string | null; sampled_at: string | null; captured_at: string;
      total_input_tokens: number | null; total_output_tokens: number | null; native_session_id: string | null; client_cost_estimate_usd: number | null;
    }[];
    return rows.map((r) => ({
      id: r.id, seatSession: r.seat_session, source: r.source, sampledAt: r.sampled_at === null ? null : storedTimeOf(r.sampled_at), capturedAt: storedTimeOf(r.captured_at),
      totalInputTokens: storedUsageInteger(r.total_input_tokens), totalOutputTokens: storedUsageInteger(r.total_output_tokens),
      nativeSessionId: r.native_session_id, clientCostEstimateUsd: storedUsageCost(r.client_cost_estimate_usd),
    }));
  }

  /** This runs on every read-model call while the switch is on, so it never walks the series: it steps from one seat to the next on 062's
   *  index (seat_session, lane, captured_at), then takes each window's latest id with one seek on 094's (seat_session, window, id): about 0.1 ms
   *  with 200k samples across 20 seats, where a per-row MAX subquery took about 150 ms. The step names no lane: with one, the planner takes
   *  114's (lane, captured_at) and reads the whole lane for each seat (workspaces-bh7w0). */
  latestWindowSamples(): ClaudeWindowSample[] {
    const rows = this.db.prepare(
      `WITH RECURSIVE seats(s) AS (
         SELECT MIN(seat_session) FROM usage_samples
         UNION ALL
         SELECT (SELECT MIN(seat_session) FROM usage_samples WHERE seat_session > s)
         FROM seats WHERE s IS NOT NULL
       ),
       latest(id) AS (
         SELECT (SELECT MAX(id) FROM usage_samples WHERE lane = 'provider_window' AND seat_session = seats.s AND window = w.window)
         FROM seats, (SELECT 'five_hour' AS window UNION ALL SELECT 'weekly') w
         WHERE seats.s IS NOT NULL
       )
       SELECT seat_session, window, window_used_percent, resets_at, sampled_at
       FROM usage_samples
       WHERE id IN (SELECT id FROM latest WHERE id IS NOT NULL)`,
    ).all() as { seat_session: string; window: string; window_used_percent: unknown; resets_at: string | null; sampled_at: string | null }[];
    const out: ClaudeWindowSample[] = [];
    for (const r of rows) {
      if ((r.window !== "five_hour" && r.window !== "weekly") || r.window_used_percent === null || r.sampled_at === null) continue;
      if (typeof r.window_used_percent !== "number" || !Number.isFinite(r.window_used_percent)) {
        throw new StoredUsageNumericUnavailableError("window_used_percent");
      }
      out.push({ seatSession: r.seat_session, window: r.window, usedPercent: r.window_used_percent,
        resetsAt: r.resets_at === null ? null : storedTimeOf(r.resets_at), sampledAt: storedTimeOf(r.sampled_at) });
    }
    return out;
  }
}

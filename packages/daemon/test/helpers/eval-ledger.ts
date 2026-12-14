/**
 * workspaces-q0ygw.1.7.2 (U7b): Outbound port and shared value types for per-task token accounting
 * across Claude Code, Codex, and Pi seats inside a private eval instance (never a live seat).
 *
 * Normalized token-column contract (RFC 7 + U7a measured fixtures in
 * packages/test-system/evals/fixtures/usage/README.md):
 *   - `uncachedInputTokens`:            uncached prompt input tokens ONLY (excludes `cacheReadTokens`
 *                                       and `cacheWriteTokens`).
 *   - `outputTokensIncludingReasoning`: total output tokens INCLUDING thinking/reasoning tokens on
 *                                       Claude Code, Codex, and Pi.
 *   - `cacheReadTokens`:                prompt tokens served from cache (disjoint from
 *                                       `uncachedInputTokens` and `cacheWriteTokens`).
 *   - `cacheWriteTokens`:               prompt tokens written to cache (disjoint from
 *                                       `uncachedInputTokens` and `cacheReadTokens`).
 *   - `costTotalUsd`:                   authoritative USD cost total when reported on every counted
 *                                       call (e.g. Pi `cost_total`), or `null` when unavailable or
 *                                       absent on any call (never zero-filled).
 *   - Token columns are reported separately and never summed into one invented scalar.
 *   - Any missing, null, non-finite, negative, non-integer, or unreadable token field makes that
 *     column `"unmeasured"` (never zero-filled).
 */

export type EvalLedgerRuntime = "claude-code" | "codex" | "pi";

/** A measured non-negative integer token count, or `"unmeasured"` when unavailable/corrupt (never zero-filled). */
export type LedgerMeasureValue = number | "unmeasured";

/** Inclusive strict ISO-8601 UTC (or explicit offset) timestamp bounds for one task run: prompt delivery through final idle. */
export interface TaskTokenWindow {
  readonly startIso: string;
  readonly endIso: string;
}

export interface ParsedTaskTokenWindow {
  readonly startMs: number;
  readonly endMs: number;
}

/**
 * Pure domain seat identity passed through the `TaskTokenLedger` outbound port.
 * Storage technology details (transcript paths, SQLite DB paths, Pi session locators, or in-memory
 * test stores) live on each adapter's constructor dependencies at the composition root — never here.
 */
export interface TaskTokenSeatRef {
  readonly runtime: string;
  readonly sessionName: string;
  /** Optional launch generation UUID scoping a resumed seat occupant. */
  readonly occupantGeneration?: string;
}

/**
 * Normalized token and cost shape shared across all runtimes.
 * Property names explicitly declare inclusion semantics (uncached input vs cache buckets;
 * output includes thinking/reasoning tokens).
 */
export interface NormalizedTaskTokens {
  /** Uncached prompt input tokens ONLY (excludes `cacheReadTokens` and `cacheWriteTokens`). */
  readonly uncachedInputTokens: LedgerMeasureValue;
  /** Total output tokens INCLUDING thinking/reasoning tokens across Claude, Codex, and Pi. */
  readonly outputTokensIncludingReasoning: LedgerMeasureValue;
  /** Prompt tokens served from cache (disjoint from `uncachedInputTokens` and `cacheWriteTokens`). */
  readonly cacheReadTokens: LedgerMeasureValue;
  /** Prompt tokens written to cache (disjoint from `uncachedInputTokens` and `cacheReadTokens`). */
  readonly cacheWriteTokens: LedgerMeasureValue;
  /**
   * Authoritative USD cost total when every counted call reported a finite non-negative cost
   * (e.g. Pi `cost_total`), or `null` when absent/unpriced/unmeasured on any call (never zero-filled).
   */
  readonly costTotalUsd: number | null;
}

export interface TaskTokenMeasurement extends NormalizedTaskTokens {
  /** Count of distinct non-synthetic LLM API calls counted inside the window. */
  readonly turns: number;
  /** Concrete provenance string naming the record source that produced this measurement. */
  readonly source: string;
  /** Model ID observed on the counted calls, or `null` if none/mixed/absent. */
  readonly model: string | null;
  /** Explicit diagnostics when a boundary straddle, counter reset, corrupt line, or missing field occurred. */
  readonly warnings: readonly string[];
}

/** Outbound port implemented by each runtime ledger adapter and by CompositeTaskTokenLedger. */
export interface TaskTokenLedger {
  measure(seat: TaskTokenSeatRef, window: TaskTokenWindow): Promise<TaskTokenMeasurement>;
}

const STRICT_ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * Parses a strict ISO-8601 timestamp with an explicit timezone (`Z` or `±HH:MM`) and rejects
 * timezone-naive strings, non-ISO shorthands, and calendar overflows (e.g. Feb 30).
 */
export function parseStrictIsoTimestampMs(iso: string): number | null {
  const m = STRICT_ISO_TIMESTAMP_RE.exec(iso);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  // Verify calendar date did not overflow (e.g. 2026-02-30 -> 2026-03-02).
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
  ) {
    return null;
  }
  if (m[8] !== "Z") {
    const offH = Number(m[10]);
    const offM = Number(m[11]);
    if (offH > 23 || offM > 59) return null;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** Strict parser for TaskTokenWindow; refuses non-ISO, timezone-naive, unparseable, or inverted windows loudly. */
export function parseTaskTokenWindow(window: TaskTokenWindow): ParsedTaskTokenWindow {
  const startMs = parseStrictIsoTimestampMs(window.startIso);
  if (startMs === null) {
    throw new Error(`TaskTokenLedger: invalid window.startIso "${window.startIso}" (strict ISO-8601 with Z or ±HH:MM required)`);
  }
  const endMs = parseStrictIsoTimestampMs(window.endIso);
  if (endMs === null) {
    throw new Error(`TaskTokenLedger: invalid window.endIso "${window.endIso}" (strict ISO-8601 with Z or ±HH:MM required)`);
  }
  if (endMs < startMs) {
    throw new Error(`TaskTokenLedger: inverted window (${window.startIso} > ${window.endIso})`);
  }
  return { startMs, endMs };
}

/** Returns a non-negative safe integer, or `null` when missing/null/NaN/negative/fractional (signals `"unmeasured"`). */
export function safeTokenCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

/** Returns a finite non-negative USD cost, or `null` when absent/null/non-finite/negative (never zero-filled). */
export function safeCostUsd(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return value;
}

/** Combines a running column total with a newly observed value; any `null` taints the column to `"unmeasured"`. */
export function addTokenColumn(current: LedgerMeasureValue, delta: number | null): LedgerMeasureValue {
  if (current === "unmeasured" || delta === null) return "unmeasured";
  const next = current + delta;
  return Number.isSafeInteger(next) && next >= 0 ? next : "unmeasured";
}

/**
 * Combines running USD cost across counted calls. Any call with `null` cost taints the aggregate
 * to `null` so an unpriced/missing call is never silently zero-filled into a partial sum.
 */
export function addCostUsd(current: number | null, delta: number | null): number | null {
  if (current === null || delta === null) return null;
  const next = current + delta;
  return Number.isFinite(next) && next >= 0 ? next : null;
}

/** Builds an all-unmeasured fail-closed result when the record is unreadable, corrupt, or straddled. */
export function unmeasuredResult(source: string, warnings: readonly string[]): TaskTokenMeasurement {
  return {
    uncachedInputTokens: "unmeasured",
    outputTokensIncludingReasoning: "unmeasured",
    cacheReadTokens: "unmeasured",
    cacheWriteTokens: "unmeasured",
    costTotalUsd: null,
    turns: 0,
    source,
    model: null,
    warnings,
  };
}

/** Routes `measure(seat, window)` to the runtime's adapter and refuses unsupported runtimes loudly. */
export class CompositeTaskTokenLedger implements TaskTokenLedger {
  private readonly adapters: ReadonlyMap<string, TaskTokenLedger>;

  constructor(adapters: Readonly<Record<EvalLedgerRuntime, TaskTokenLedger>>) {
    this.adapters = new Map(Object.entries(adapters));
  }

  async measure(seat: TaskTokenSeatRef, window: TaskTokenWindow): Promise<TaskTokenMeasurement> {
    parseTaskTokenWindow(window);
    const adapter = this.adapters.get(seat.runtime);
    if (!adapter) {
      throw new Error(
        `TaskTokenLedger: unsupported runtime "${seat.runtime}" (supported: ${[...this.adapters.keys()].sort().join(", ")})`,
      );
    }
    return adapter.measure(seat, window);
  }
}

// 51-08 A1 — writer for the append-only per-seat usage series (migration 062).
//
// ADVANCE-ONLY is the load-bearing property: a sample byte-identical to the
// seat's latest row in the same lane (and window, for the provider lane) is
// refused, so an idle seat adds zero rows and the series length measures actual
// movement. History is never mutated — unlike context_usage (018), whose
// destructive upsert stays the point-in-time lane; this store is its
// over-time twin.
//
// OPTION-A BAR: inputs carry seat/node identity only. No account identity
// exists in the schema and none is accepted here.
import type { ClaudeWindowSample } from "./provider/ports.js";
import type { NodeId } from "./node-id.js";
import type { Instant, StoredTime, TimeText } from "./time-values.js";

export interface ContextSampleInput {
  nodeId: NodeId;
  seatSession: string;
  source: string | null;
  /** The reading's own time as its source wrote it, stored as that text (a write input: TimeText, workspaces-ucdw). */
  sampledAt: TimeText | null;
  totalInputTokens: number | null;
  totalOutputTokens: number | null;
  usedPercentage: number | null;
  /** The native session the sample belongs to (Claude session id, Codex thread id). */
  nativeSessionId?: string | null;
  /** Claude's cumulative client-side cost estimate for that session; null when none is reported. */
  clientCostEstimateUsd?: number | null;
}

export interface ProviderWindowSampleInput {
  seatSession: string;
  window: "five_hour" | "weekly";
  usedPercent: number | null;
  /** The window's reset as the status line wrote it, stored as that text (a write input: TimeText, workspaces-ucdw). */
  resetsAt: TimeText | null;
  asOf: string;
}

/** A usage sample write contains an invalid numeric field. */
export class UsageSampleNumericError extends Error {
  readonly code = "usage_sample_numeric_invalid";
  readonly field: string;
  constructor(field: string) {
    super(`usage_sample_numeric_invalid: ${field}`);
    this.name = "UsageSampleNumericError";
    this.field = field;
  }
}

/** A persisted usage number cannot be safely interpreted. */
export class StoredUsageNumericUnavailableError extends Error {
  readonly code = "stored_numeric_unavailable";
  constructor(field: string) {
    super(`stored_numeric_unavailable: ${field}`);
    this.name = "StoredUsageNumericUnavailableError";
  }
}

/** Validate write facts before a usage-series adapter persists them. */
export function assertValidContextSample(input: ContextSampleInput): void {
  for (const [field, value] of [["totalInputTokens", input.totalInputTokens], ["totalOutputTokens", input.totalOutputTokens]] as const) {
    if (value !== null && (typeof value !== "number" || !Number.isSafeInteger(value))) throw new UsageSampleNumericError(field);
  }
  for (const [field, value] of [["usedPercentage", input.usedPercentage], ["clientCostEstimateUsd", input.clientCostEstimateUsd ?? null]] as const) {
    if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) throw new UsageSampleNumericError(field);
  }
}

export function assertValidProviderWindowSample(input: ProviderWindowSampleInput): void {
  const value = input.usedPercent;
  if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) throw new UsageSampleNumericError("usedPercent");
}

/** A persisted usage number that cannot be interpreted safely. */
export interface UnavailableUsageNumber { kind: "unavailable"; reason: "stored usage number is invalid" }

/** One stored sample of the usage series, camelCase (what the telemetry route serves). */
export interface UsageSeriesRow {
  id: number;
  lane: string;
  seatSession: string;
  nodeId: string | null;
  source: string | null;
  sampledAt: StoredTime | null;
  capturedAt: StoredTime;
  totalInputTokens: number | UnavailableUsageNumber | null;
  totalOutputTokens: number | UnavailableUsageNumber | null;
  usedPercentage: number | UnavailableUsageNumber | null;
  window: string | null;
  windowUsedPercent: number | UnavailableUsageNumber | null;
  resetsAt: StoredTime | null;
  /** Present once the cost columns exist: the sample's native session and Claude's cost estimate for it (history). */
  nativeSessionId?: string | null;
  clientCostEstimateUsd?: number | UnavailableUsageNumber | null;
}

/** A usage-series row as the telemetry route serves it: each time is the text the store holds, in its own position. */
export type UsageSeriesRowView = Omit<UsageSeriesRow, "sampledAt" | "capturedAt" | "resetsAt"> & {
  sampledAt: string | null;
  capturedAt: string;
  resetsAt: string | null;
};

/** The served form of a row: the stored texts, each key where the row has it. */
export function usageSeriesRowView(row: UsageSeriesRow): UsageSeriesRowView {
  return { ...row, sampledAt: row.sampledAt?.text ?? null, capturedAt: row.capturedAt.text, resetsAt: row.resetsAt?.text ?? null };
}

export interface UsageSeriesQuery {
  seatSession?: string | undefined;
  lane?: "context" | "provider_window" | undefined;
  sinceIso?: TimeText | undefined;
  untilIso?: TimeText | undefined;
  limit?: number | undefined;
}

/** A context-lane sample as the cost view reads it. */
export interface ContextCostSample {
  id: number;
  seatSession: string;
  source: string | null;
  sampledAt: StoredTime | null;
  capturedAt: StoredTime;
  totalInputTokens: number | UnavailableUsageNumber | null;
  totalOutputTokens: number | UnavailableUsageNumber | null;
  nativeSessionId: string | null;
  clientCostEstimateUsd: number | UnavailableUsageNumber | null;
}

/**
 * workspaces-pocg.9 U6a: what the daemon asks of the append-only per-seat usage series (usage_samples, migrations 062 and 105), in the
 * domain's words. The SQLite side is adapters/sqlite-usage-samples.ts. History is never mutated: a sample identical to the seat's latest
 * row in its lane (and window) is refused, so an idle seat adds no row.
 */
export interface UsageSamples {
  /** Append the context-lane sample IFF it advanced past the seat's latest row. Returns whether a row was added. */
  appendContextSample(sample: ContextSampleInput, capturedAt: Instant): boolean;
  /** Append the provider-window sample IFF it advanced past the seat's latest row for that window. */
  appendProviderWindowSample(sample: ProviderWindowSampleInput, capturedAt: Instant): boolean;
  /** The stored rows, oldest first, at most `query.limit` (default 10,000). Bounds are absolute on captured_at (since `>=`, until `<`). */
  series(query: UsageSeriesQuery): UsageSeriesRow[];
  /** The same rows without the page cap: the internal projections must not inherit the public cap. */
  completeSeries(query: UsageSeriesQuery): UsageSeriesRow[];
  /** Every seat that ever left a sample, in any lane. */
  seatsWithSamples(): string[];
  /** The context-lane samples, ordered by seat then arrival, for the cost view (one seat when named). */
  contextCostSamples(seatSession?: string): ContextCostSample[];
  /** Whether this database records Claude's client cost estimate and native session (migration 105; an older one has neither). */
  recordsCostEstimates(): boolean;
  /** Each seat's latest provider-window sample per window (lane provider_window); steps seat to seat, never walks the series. */
  latestWindowSamples(): ClaudeWindowSample[];
}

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
import type { ClaudeWindowSample } from "./provider/claude-usage-windows.js";
import type { ProviderSignal } from "./provider/provider-types.js";
import type { NodeId } from "./node-id.js";

export interface ContextSampleInput {
  nodeId: NodeId;
  seatSession: string;
  source: string | null;
  sampledAt: string | null;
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
  resetsAt: string | null;
  asOf: string;
}

/** One stored sample of the usage series, camelCase (what the telemetry route serves). */
export interface UsageSeriesRow {
  id: number;
  lane: string;
  seatSession: string;
  nodeId: string | null;
  source: string | null;
  sampledAt: string | null;
  capturedAt: string;
  totalInputTokens: number | null;
  totalOutputTokens: number | null;
  usedPercentage: number | null;
  window: string | null;
  windowUsedPercent: number | null;
  resetsAt: string | null;
  /** Present once the cost columns exist: the sample's native session and Claude's cost estimate for it (history). */
  nativeSessionId?: string | null;
  clientCostEstimateUsd?: number | null;
}

export interface UsageSeriesQuery {
  seatSession?: string;
  lane?: "context" | "provider_window";
  sinceIso?: string;
  untilIso?: string;
  limit?: number;
}

/** A context-lane sample as the cost view reads it. */
export interface ContextCostSample {
  id: number;
  seatSession: string;
  source: string | null;
  sampledAt: string | null;
  capturedAt: string;
  totalInputTokens: number | null;
  totalOutputTokens: number | null;
  nativeSessionId: string | null;
  clientCostEstimateUsd: number | null;
}

/**
 * workspaces-pocg.9 U6a: what the daemon asks of the append-only per-seat usage series (usage_samples, migrations 062 and 105), in the
 * domain's words. The SQLite side is adapters/sqlite-usage-samples.ts. History is never mutated: a sample identical to the seat's latest
 * row in its lane (and window) is refused, so an idle seat adds no row.
 */
export interface UsageSamples {
  /** Append the context-lane sample IFF it advanced past the seat's latest row. Returns whether a row was added. */
  appendContextSample(sample: ContextSampleInput, capturedAt: string): boolean;
  /** Append the provider-window sample IFF it advanced past the seat's latest row for that window. */
  appendProviderWindowSample(sample: ProviderWindowSampleInput, capturedAt: string): boolean;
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

/** Map the read model's statusline signals to window-sample inputs. Only the two
 *  normalized subscription windows ride the series; rows without a seat identity
 *  or an asOf stamp are skipped (nothing is fabricated — the Option-A bar). */
export function providerWindowSamplesFromSignals(signals: ProviderSignal[]): ProviderWindowSampleInput[] {
  const out: ProviderWindowSampleInput[] = [];
  for (const sig of signals) {
    if (!sig.seatSession || !sig.asOf) continue;
    // SignalWindow admits provider-native strings; only the two normalized
    // windows ride the series (an explicit re-literal narrows the open union).
    const window = sig.window === "five_hour" ? "five_hour" : sig.window === "weekly" ? "weekly" : null;
    if (!window) continue;
    out.push({
      seatSession: sig.seatSession,
      window,
      usedPercent: typeof sig.usedPercent === "number" ? sig.usedPercent : null,
      resetsAt: sig.resetsAt ?? null,
      asOf: sig.asOf,
    });
  }
  return out;
}

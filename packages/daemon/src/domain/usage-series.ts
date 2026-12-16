// 51-08 A3 — the over-time query + top-N burn projection over usage_samples.
//
// ONE projection serves the HTTP route and the CLI (PM decisions 3+4): the rig
// serves FACTS — raw rows, token deltas, per-window velocities, sample spans —
// and the detector/edge owns thresholds and judgments (serve the fact, derive
// at the edge; no fifth copy of tier constants).
//
// HONESTY RAILS (contract item 5): a seat without enough in-window samples is
// an explicit `unknown` entry with its reason — never a fabricated zero row. A
// totals reset (session restart) never produces negative burn: consecutive
// POSITIVE deltas sum; resets are counted and reported as a fact.
//
// OPTION-A BAR: rows carry seat/node identity only; no account field exists in
// any served shape.
import type { ContextCostSample, UsageSamples, UsageSeriesQuery, UsageSeriesRow } from "./usage-samples.js";
export type { UsageSeriesQuery, UsageSeriesRow } from "./usage-samples.js";
import { PiStoredNumericUnavailableError, type PiUsage, type PiUsageEntry } from "./provider/ports.js";
import { openRouterChargeTarget } from "./openrouter-charge.js";
import { timeTextOf } from "./time-values.js";

/** Serve the RAW stored rows, oldest first. Bounds are absolute on captured_at (since inclusive-of-later, i.e. `>=`; until exclusive `<`). */
export function queryUsageSeries(samples: UsageSamples, q: UsageSeriesQuery): UsageSeriesRow[] {
  return samples.series(q);
}

export interface TopBurnQuery {
  windowHours: number;
  nowIso: string;
  topN?: number | undefined;
}

export interface WindowVelocity {
  window: string;
  usedPercentFirst: number | null;
  usedPercentLast: number | null;
  /** percent-points per hour over the actual sample span; null when unmeasurable */
  percentPerHour: number | null;
  resetsAt: string | null;
}

export interface SeatBurn {
  seatSession: string;
  /** summed POSITIVE consecutive token deltas over the actual sample span, per hour */
  tokensPerHour: number;
  /** total positive token delta inside the window */
  tokensDelta: number;
  /** count of negative total-token transitions (session restarts) inside the window */
  resets: number;
  /** actual span between first and last in-window context sample, hours */
  spanHours: number;
  samples: number;
  windows: WindowVelocity[];
}

export interface UnknownSeat {
  seatSession: string;
  reason: "no_fresh_samples" | "insufficient_samples" | "stored_numeric_unavailable";
}

export interface TopBurnResult {
  windowHours: number;
  sinceIso: string;
  ranked: SeatBurn[];
  unknown: UnknownSeat[];
  /** total seats that ranked BEFORE the topN cap — truncation is never silent */
  totalRankedSeats: number;
}

function hoursBetween(aIso: string, bIso: string): number {
  return (new Date(bIso).getTime() - new Date(aIso).getTime()) / 3_600_000;
}

/** The money question: top-N seats by token burn over the last H hours. */
export function computeTopBurn(samples: UsageSamples, q: TopBurnQuery): TopBurnResult {
  const nowMs = new Date(q.nowIso).getTime();
  const sinceIso = timeTextOf(new Date(nowMs - q.windowHours * 3_600_000).toISOString());
  // Stored captures use millisecond ISO timestamps; retain the exact endpoint.
  const untilIso = timeTextOf(new Date(nowMs + 1).toISOString());

  const seats = samples.seatsWithSamples();

  const ranked: SeatBurn[] = [];
  const unknown: UnknownSeat[] = [];

  for (const seat of seats) {
    const rawContext = samples.completeSeries({ seatSession: seat, lane: "context", sinceIso, untilIso });
    if (rawContext.length === 0) {
      // history exists (the seat appeared in the census) but nothing fresh
      unknown.push({ seatSession: seat, reason: "no_fresh_samples" });
      continue;
    }
    if (rawContext.some((row) => (row.totalInputTokens !== null && typeof row.totalInputTokens !== "number") ||
      (row.totalOutputTokens !== null && typeof row.totalOutputTokens !== "number"))) {
      unknown.push({ seatSession: seat, reason: "stored_numeric_unavailable" });
      continue;
    }
    // Missing counters are unknown observations, not a restart to zero.
    const ctx = rawContext.filter((row): row is UsageSeriesRow & {
      totalInputTokens: number; totalOutputTokens: number;
    } => Number.isFinite(row.totalInputTokens) && Number.isFinite(row.totalOutputTokens));
    if (ctx.length < 2) {
      unknown.push({ seatSession: seat, reason: "insufficient_samples" });
      continue;
    }
    let tokensDelta = 0;
    let resets = 0;
    // A seat name can be reused by a later rig. Cumulative counters only
    // describe movement within one node; crossing node baselines invents burn.
    const previousByNode: Map<string | null, number> = new Map();
    let pairs = 0;
    for (const row of ctx) {
      const cur = row.totalInputTokens + row.totalOutputTokens;
      const prev = previousByNode.get(row.nodeId);
      if (prev !== undefined) {
        pairs += 1;
        const delta = cur - prev;
        if (delta >= 0) tokensDelta += delta;
        else resets += 1; // a restart dropped the totals — never negative burn
      }
      previousByNode.set(row.nodeId, cur);
    }
    const firstCtx = ctx[0];
    const lastCtx = ctx.at(-1);
    if (pairs === 0 || !firstCtx || !lastCtx) {
      unknown.push({ seatSession: seat, reason: "insufficient_samples" });
      continue;
    }
    const spanHours = hoursBetween(firstCtx.capturedAt.text, lastCtx.capturedAt.text);
    const tokensPerHour = spanHours > 0 ? tokensDelta / spanHours : 0;

    const windows: WindowVelocity[] = [];
    const providerRows = samples.completeSeries({ seatSession: seat, lane: "provider_window", sinceIso, untilIso });
    if (providerRows.some((row) => row.windowUsedPercent !== null && typeof row.windowUsedPercent !== "number")) {
      unknown.push({ seatSession: seat, reason: "stored_numeric_unavailable" });
      continue;
    }
    for (const w of ["five_hour", "weekly"] as const) {
      const rows = providerRows.filter(
        (r) => r.window === w,
      );
      const first = rows[0];
      const last = rows.at(-1);
      if (!first || !last) continue;
      const wSpan = hoursBetween(first.capturedAt.text, last.capturedAt.text);
      const firstPercent = typeof first.windowUsedPercent === "number" ? first.windowUsedPercent : null;
      const lastPercent = typeof last.windowUsedPercent === "number" ? last.windowUsedPercent : null;
      const measurable = rows.length >= 2 && wSpan > 0 && firstPercent !== null && lastPercent !== null;
      windows.push({
        window: w,
        usedPercentFirst: firstPercent,
        usedPercentLast: lastPercent,
        percentPerHour: measurable ? (lastPercent - firstPercent) / wSpan : null,
        resetsAt: last.resetsAt?.text ?? null,
      });
    }

    ranked.push({ seatSession: seat, tokensPerHour, tokensDelta, resets, spanHours, samples: ctx.length, windows });
  }

  ranked.sort((a, b) => b.tokensPerHour - a.tokensPerHour);
  const totalRankedSeats = ranked.length;
  const capped = q.topN && q.topN > 0 ? ranked.slice(0, q.topN) : ranked;
  return { windowHours: q.windowHours, sinceIso, ranked: capped, unknown, totalRankedSeats };
}

// ---------------------------------------------------------------------------
// OPR.0.7.0.2 (cost reporting, first atom): what each seat's harness reports about cost, beside its tokens.
// Read from the context lane only. Every figure names its kind, source, window and coverage; a missing figure
// is reported as missing and an old one as stale, never as zero. Nothing here is an invoice, and no
// subscription window is ever turned into dollars.

/** A Claude estimate older than this reads stale (it stays shown, as history). Matches context freshness. */
export const COST_STALE_AFTER_MS: number = 10 * 60_000;

export const CODEX_NO_COST_NOTE = "no cost reported by the inspected method (Codex token_count events carry tokens only)";

export type SeatCost =
  | {
      seatSession: string;
      runtime: "claude-code";
      status: "reported";
      kind: "client-side estimate";
      source: "Claude statusline cost.total_cost_usd";
      costUsd: number;
      /** The estimate is cumulative for one native Claude session, since its last reset. */
      window: { nativeSessionId: string; since: string; asOf: string };
      coverage: string;
      resets: number;
      stale: boolean;
      ageSeconds: number | null;
      tokens: { input: number | null; output: number | null };
    }
  | {
      seatSession: string;
      runtime: "claude-code";
      status: "absent";
      reason: string;
      window: { nativeSessionId: string | null; asOf: string | null };
      tokens: { input: number | null; output: number | null };
    }
  | {
      seatSession: string;
      runtime: "codex";
      status: "no-cost-method";
      note: string;
      window: { nativeSessionId: string | null; asOf: string | null };
      tokens: { input: number | null; output: number | null };
    }
  | PiSeatCost
  | { seatSession: string; runtime: "pi"; status: "unknown"; reason: "stored_numeric_unavailable" }
  | { seatSession: string; runtime: null | "claude-code"; status: "unknown"; reason: string };

/** OPR.0.7.0.2 (Pi atom): a Pi seat's model-priced estimate from its persisted entries. */
export interface PiSeatCost {
  seatSession: string;
  runtime: "pi";
  status: "reported" | "absent";
  kind: "model-priced estimate";
  source: "Pi persisted session entries (usage.cost.total)";
  /** The occupant's own entries in this Pi session that carried a cost, summed; absent when none did. */
  costUsd?: number;
  reason?: string;
  window: { piSessionId: string; since: string | null; asOf: string | null };
  coverage: string;
  /** Own entries by kind (all the usage-bearing kinds Pi records). */
  kinds: Record<"assistant" | "usage" | "tool_result" | "compaction" | "branch_summary", number>;
  entries: {
    own: number;
    /** Own entries Pi recorded without a cost: not counted as zero, and named. */
    ownWithoutCost: number;
    /** Own assistant entries that ended in an error or abort; their reported usage is included. */
    errorOrAborted: number;
    /** Entries a fork or branch copied in from the parent session: history, not this occupant's spend. */
    inherited: { count: number; costUsd: number | null };
    /** Entries whose origin couldn't be told (the session header wasn't readable): kept apart from the total. */
    unknownOrigin: { count: number; costUsd: number | null };
  };
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** OPR.0.7.0.2 K4: OpenRouter's actual charge for this session's own requests, BESIDE the estimate (never added
   *  to it). Present once the store can hold charges. */
  providerCharge?: PiProviderChargeView;
}

export interface PiProviderChargeView {
  kind: "provider charge";
  source: "OpenRouter GET /api/v1/generation (data.total_cost, USD)";
  /** What the lookup covers and the case it can't observe. */
  coverage: string;
  /** reported: every covered request charged; partial: some; pending: lookups not finished; unavailable: none
   *  could be charged; none: no lookups recorded; not-applicable: no OpenRouter requests in this session. */
  status: "reported" | "partial" | "pending" | "unavailable" | "none" | "not-applicable";
  /** The charged requests' total, in USD; absent when none is charged. */
  costUsd?: number;
  /** Pi's estimate for exactly the charged requests, to read beside costUsd. */
  estimateForChargedUsd?: number | null;
  requests: {
    openRouter: number;
    covered: number;
    charged: number;
    pending: number;
    unavailable: { count: number; reasons: Record<string, number> };
    notCovered: { count: number; reasons: Record<string, number> };
  };
  /** Who was charged, as far as the lookups establish it: the generating credential's name (never a value) and
   *  the workspace(s) OpenRouter attributed the generations to. */
  accountContext: { credentialSources: string[]; workspaceIds: string[]; byokRequests: number };
}

export const PI_COST_COVERAGE_WITH_CHARGE = "this Pi session's own persisted entries of every usage-bearing kind Pi records (assistant, usage, tool result, compaction, branch summary), each counted once; a model-priced estimate from catalog rates, not a provider charge (OpenRouter's actual charge, where established, is in providerCharge beside it, never added)";

export const PI_PROVIDER_CHARGE_COVERAGE = "OpenRouter requests Pi made through its openai-completions API with a recorded generation id, looked up with the key OpenRig forwarded only when the runner's observations before and after the request show that key as Pi's credential and no extension, credential-bearing models.json OpenRouter entry or unclassifiable credential source, and none has been seen, nor any reading failed, in the runner's life (models.json is read as Pi reads it, comments included). Conservatively excluded too: any settings.json package entry, and an explicit models.json apiKey even when it names OPENROUTER_API_KEY. Anthropic-messages requests, other credentials, inherited and unknown-origin entries are not looked up. Not observable: a credential Pi loads and drops between two of the runner's observations (an extension, a models.json entry, or a stored key added and removed within one gap), including runtime effects Pi keeps after it; Pi records no per-request credential";

export const PI_COST_COVERAGE = "this Pi session's own persisted entries of every usage-bearing kind Pi records (assistant, usage, tool result, compaction, branch summary), each counted once; a model-priced estimate from catalog rates, not a provider charge (an OpenRouter actual charge isn't correlated here)";

export interface CostViewResult {
  seats: SeatCost[];
  note: string;
}

export function computeCostView(samples: UsageSamples, pi: PiUsage, q: { nowIso: string; seatSession?: string | undefined; staleAfterMs?: number }): CostViewResult {
  const note = "Costs are what each harness reports: a client-side estimate is not an invoice, and no subscription window is shown in dollars.";
  const withCost = samples.recordsCostEstimates();
  const rows = samples.contextCostSamples(q.seatSession);
  const bySeat: Map<string, ContextCostSample[]> = new Map();
  for (const row of rows) bySeat.set(row.seatSession, [...(bySeat.get(row.seatSession) ?? []), row]);
  const now = Date.parse(q.nowIso);
  const staleAfter = q.staleAfterMs ?? COST_STALE_AFTER_MS;
  const seats: SeatCost[] = [];
  for (const [seatSession, seatRows] of bySeat) {
    const latest = seatRows.at(-1);
    if (!latest) continue;
    if (seatRows.some((row) => (row.totalInputTokens !== null && typeof row.totalInputTokens !== "number") ||
      (row.totalOutputTokens !== null && typeof row.totalOutputTokens !== "number"))) {
      seats.push({ seatSession, runtime: null, status: "unknown", reason: "stored_numeric_unavailable" });
      continue;
    }
    const tokens = { input: typeof latest.totalInputTokens === "number" ? latest.totalInputTokens : null,
      output: typeof latest.totalOutputTokens === "number" ? latest.totalOutputTokens : null };
    const asOf = (latest.sampledAt ?? latest.capturedAt).text;
    if (latest.source === "codex_token_count_jsonl") {
      seats.push({ seatSession, runtime: "codex", status: "no-cost-method", note: CODEX_NO_COST_NOTE,
        window: { nativeSessionId: latest.nativeSessionId, asOf }, tokens });
      continue;
    }
    if (latest.source !== "claude_statusline_json") {
      seats.push({ seatSession, runtime: null, status: "unknown", reason: `samples from source ${latest.source ?? "(none)"} carry no cost` });
      continue;
    }
    // The latest native session's estimates, in order. A drop within the session is a reset: the window restarts.
    const session = latest.nativeSessionId;
    if (session && seatRows.some((row) => row.nativeSessionId === session && row.clientCostEstimateUsd !== null && typeof row.clientCostEstimateUsd !== "number")) {
      seats.push({ seatSession, runtime: "claude-code", status: "unknown", reason: "stored_numeric_unavailable" });
      continue;
    }
    const estimates = session ? seatRows.filter((r): r is ContextCostSample & { clientCostEstimateUsd: number } =>
      r.nativeSessionId === session && typeof r.clientCostEstimateUsd === "number") : [];
    const firstEstimate = estimates[0];
    const last = estimates.at(-1);
    if (!session || !firstEstimate || !last) {
      seats.push({ seatSession, runtime: "claude-code", status: "absent",
        reason: !withCost ? "this daemon's usage series has no cost columns yet"
          : !session ? "the latest sample names no native session"
          : "Claude's statusline has reported no cost for this session",
        window: { nativeSessionId: session, asOf }, tokens });
      continue;
    }
    let resets = 0;
    let since = (firstEstimate.sampledAt ?? firstEstimate.capturedAt).text;
    for (let i = 1; i < estimates.length; i += 1) {
      const curEstimate = estimates[i];
      const prevEstimate = estimates[i - 1];
      if (curEstimate && prevEstimate && curEstimate.clientCostEstimateUsd < prevEstimate.clientCostEstimateUsd) {
        resets += 1;
        since = (curEstimate.sampledAt ?? curEstimate.capturedAt).text;
      }
    }
    const lastAt = (last.sampledAt ?? last.capturedAt).text;
    const age = Number.isNaN(now) || Number.isNaN(Date.parse(lastAt)) ? null : Math.max(0, Math.round((now - Date.parse(lastAt)) / 1000));
    seats.push({
      seatSession, runtime: "claude-code", status: "reported", kind: "client-side estimate", source: "Claude statusline cost.total_cost_usd",
      costUsd: last.clientCostEstimateUsd,
      window: { nativeSessionId: session, since, asOf: lastAt },
      coverage: "this native Claude session since its last reset, as Claude's client estimates it; not an invoice, and not the seat's other sessions",
      resets, stale: age === null ? true : age * 1000 > staleAfter, ageSeconds: age,
      tokens: { input: typeof last.totalInputTokens === "number" ? last.totalInputTokens : null,
        output: typeof last.totalOutputTokens === "number" ? last.totalOutputTokens : null },
    });
  }
  for (const piSeat of piSeatCosts(pi, q.seatSession)) {
    const at = seats.findIndex((seat) => seat.seatSession === piSeat.seatSession);
    if (at >= 0) seats[at] = piSeat; else seats.push(piSeat);
  }
  return { seats, note };
}

/** OpenRouter's charge for one seat's Pi session: own assistant requests only, charged ones summed apart from
 *  the estimate, every other request counted with its reason. */
function providerChargeView(pi: PiUsage, seat: string, piSession: string): PiProviderChargeView {
  const rows = pi.openRouterRequests(seat, piSession);
  const tally = (into: Record<string, number>, key: string) => { into[key] = (into[key] ?? 0) + 1; };
  const notCovered: Record<string, number> = {};
  const unavailable: Record<string, number> = {};
  const covered = rows.filter((row) => {
    const target = openRouterChargeTarget({ kind: row.kind, provider: row.provider, api: row.api, responseId: row.responseId });
    if ("notCovered" in target) tally(notCovered, target.notCovered);
    return "generationId" in target;
  });
  const charged = covered.filter((row) => row.status === "charged" && row.generationId === row.responseId);
  for (const row of covered) if (row.status === "unavailable") tally(unavailable, row.reason ?? "unavailable");
  const unavailableCount = covered.filter((row) => row.status === "unavailable").length;
  const pending = covered.length - charged.length - unavailableCount;
  const looked = covered.some((row) => row.status !== null);
  const status: PiProviderChargeView["status"] = rows.length === 0 ? "not-applicable"
    : charged.length > 0 && charged.length === covered.length ? "reported"
    : charged.length > 0 ? "partial"
    : !looked ? "none"
    : pending > 0 ? "pending" : "unavailable";
  const priced = charged.filter((row): row is (typeof charged)[number] & { costTotal: number } => row.costTotal !== null);
  const distinct = (values: (string | null)[]) => [...new Set(values.filter((v): v is string => !!v))].sort();
  return {
    kind: "provider charge",
    source: "OpenRouter GET /api/v1/generation (data.total_cost, USD)",
    coverage: PI_PROVIDER_CHARGE_COVERAGE,
    status,
    ...(charged.length > 0 ? {
      costUsd: charged.reduce((t, row) => t + (row.totalCostUsd ?? 0), 0),
      estimateForChargedUsd: priced.length === charged.length ? priced.reduce((t, row) => t + row.costTotal, 0) : null,
    } : {}),
    requests: {
      openRouter: rows.length, covered: covered.length, charged: charged.length, pending,
      unavailable: { count: unavailableCount, reasons: unavailable },
      notCovered: { count: rows.length - covered.length, reasons: notCovered },
    },
    accountContext: {
      credentialSources: distinct(covered.map((row) => row.credentialSource)),
      workspaceIds: distinct(charged.map((row) => row.workspaceId)),
      byokRequests: charged.filter((row) => row.isByok === true).length,
    },
  };
}

/** Each Pi seat's latest Pi session: the one whose facts first arrived most recently (a late entry for an older
 *  session doesn't make it current again). Earlier sessions stay stored as history. */
function piSeatCosts(pi: PiUsage, seatSession?: string): SeatCost[] {
  const latest = pi.latestSessions(seatSession);
  const sum = (rows: PiUsageEntry[]): number | null => {
    const priced = rows.filter((r): r is PiUsageEntry & { costTotal: number } => r.costTotal !== null);
    return priced.length ? priced.reduce((total, r) => total + r.costTotal, 0) : null;
  };
  return latest.map(({ seatSession: seat, piSessionId: piSession }) => {
    try {
      const rows = pi.sessionEntries(seat, piSession);
      const own = rows.filter((r) => r.origin === "own");
      let firstTime: PiUsageEntry["entryTimestamp"] | null = null;
      let lastTime: PiUsageEntry["entryTimestamp"] | null = null;
      for (const { entryTimestamp: time } of own) {
        if (!time.at) continue;
        if (!firstTime || (firstTime.at && time.at < firstTime.at)) firstTime = time;
        if (!lastTime || (lastTime.at && time.at >= lastTime.at)) lastTime = time;
      }
      const charged = pi.hasChargeOutcome(piSession);
      const inherited = rows.filter((r) => r.origin === "inherited");
      const unknown = rows.filter((r) => r.origin === "unknown");
      const kinds = { assistant: 0, usage: 0, tool_result: 0, compaction: 0, branch_summary: 0 };
      for (const r of own) kinds[r.kind] += 1;
      const ownCost = sum(own);
      return {
        seatSession: seat, runtime: "pi" as const,
        status: ownCost === null ? "absent" as const : "reported" as const,
        kind: "model-priced estimate" as const, source: "Pi persisted session entries (usage.cost.total)" as const,
        ...(ownCost === null
          ? { reason: own.length === 0 ? "no own entries with usage are stored for this Pi session yet" : "Pi recorded no cost on this session's own entries" }
          : { costUsd: ownCost }),
        window: { piSessionId: piSession, since: firstTime?.text ?? null, asOf: lastTime?.text ?? null },
        coverage: charged ? PI_COST_COVERAGE_WITH_CHARGE : PI_COST_COVERAGE,
        kinds,
        entries: {
          own: own.length,
          ownWithoutCost: own.filter((r) => r.costTotal === null).length,
          errorOrAborted: own.filter((r) => r.kind === "assistant" && (r.stopReason === "error" || r.stopReason === "aborted")).length,
          inherited: { count: inherited.length, costUsd: sum(inherited) },
          unknownOrigin: { count: unknown.length, costUsd: sum(unknown) },
        },
        tokens: {
          input: own.reduce((t, r) => t + r.inputTokens, 0), output: own.reduce((t, r) => t + r.outputTokens, 0),
          cacheRead: own.reduce((t, r) => t + r.cacheReadTokens, 0), cacheWrite: own.reduce((t, r) => t + r.cacheWriteTokens, 0),
        },
        // Only once this session has a charge outcome, so with the charge lookup off the view is unchanged.
        ...(charged ? { providerCharge: providerChargeView(pi, seat, piSession) } : {}),
      };
    } catch (error) {
      if (error instanceof PiStoredNumericUnavailableError) {
        return { seatSession: seat, runtime: "pi" as const, status: "unknown" as const, reason: "stored_numeric_unavailable" as const };
      }
      throw error;
    }
  });
}

// OPR.0.7.0.2 (cost reporting, Pi atom): Pi's persisted-entry usage facts (migration 107), as a ledger the daemon records and reads.
// workspaces-pocg.9 U6b: the port PiUsage (below) is what the daemon asks of that ledger; the SQLite side is adapters/sqlite-pi-usage.ts.
// One row per (pi_session_id, entry_id): an entry Pi returns again (catch-up, the refresh after every turn, a
// runner restart, a replay) is never stored or counted twice. The only change ever made to a stored row is an
// "unknown" origin settling to own or inherited once the session header could be read.
import type { PiUsageFact, PiUsageFactFields, PiUsageFactKind, PiUsageOrigin } from "./pi-usage-facts.js";
import { OPENROUTER_TEXT_LIMIT, type PiProviderCharge, type PiProviderChargeFields } from "../../openrouter-charge.js";
import type { NodeId } from "../../node-id.js";
import { timeTextOf, type Instant, type StoredTime, type TimeText } from "../../time-values.js";

const KINDS: ReadonlySet<PiUsageFactKind> = new Set(["assistant", "usage", "tool_result", "compaction", "branch_summary"]);
const ORIGINS: ReadonlySet<PiUsageOrigin> = new Set(["own", "inherited", "unknown"]);

/** A posted charge outcome, checked field by field; null when it doesn't have the shape the runner sends. */
export function validPiProviderCharge(raw: unknown): PiProviderCharge | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const f = raw as Record<string, unknown>;
  const s = (k: string) => (typeof f[k] === "string" && (f[k]).length > 0 ? f[k] : null);
  const n = (k: string) => (typeof f[k] === "number" && Number.isFinite(f[k]) ? f[k] : null);
  const ok = (k: string, test: (v: unknown) => boolean) => f[k] === null || f[k] === undefined || test(f[k]);
  const optional = ["upstreamInferenceCostUsd", "cacheDiscountUsd", "totalCostUsd"];
  const optionalText = ["providerName", "model", "apiType", "workspaceId", "generationCreatedAt", "reason"];
  const entryId = s("entryId"); const generationId = s("generationId"); const credentialSource = s("credentialSource");
  const status = f["status"];
  if (!entryId || !generationId || !credentialSource || (status !== "charged" && status !== "unavailable")) return null;
  if (!optional.every((k) => ok(k, (v) => typeof v === "number" && Number.isFinite(v)))) return null;
  // Bounded like the reply fields the runner keeps (OPENROUTER_TEXT_LIMIT); a reason is the runner's own text.
  if (!optionalText.every((k) => ok(k, (v) => typeof v === "string" && v.length <= (k === "reason" ? 512 : OPENROUTER_TEXT_LIMIT)))) return null;
  if ([entryId, generationId, credentialSource].some((v) => v.length > 256)) return null;
  if (!ok("isByok", (v) => typeof v === "boolean")) return null;
  const total = n("totalCostUsd");
  if (status === "charged" && (total === null || total < 0)) return null;
  if (status === "unavailable" && !s("reason")) return null;
  return {
    entryId, generationId, status, credentialSource,
    totalCostUsd: status === "charged" ? total : null,
    upstreamInferenceCostUsd: n("upstreamInferenceCostUsd"), cacheDiscountUsd: n("cacheDiscountUsd"),
    isByok: typeof f["isByok"] === "boolean" ? f["isByok"] : null,
    providerName: s("providerName"), model: s("model"), apiType: s("apiType"), workspaceId: s("workspaceId"),
    generationCreatedAt: s("generationCreatedAt"), reason: s("reason"),
  };
}

/** A posted fact, checked field by field; null when it doesn't have the shape the runner sends. */
export function validPiUsageFact(raw: unknown): PiUsageFact | null {
  if (raw === null || typeof raw !== "object") return null;
  const f = raw as Record<string, unknown>;
  const s = (k: string) => (typeof f[k] === "string" && (f[k]).length > 0 ? f[k] : null);
  const n = (k: string) => (typeof f[k] === "number" && Number.isFinite(f[k]) ? f[k] : null);
  // OF-90: a token count is a safe integer (a 2**53 count would store a rounded, wrong total); a cost stays a finite number.
  const count = (k: string) => (typeof f[k] === "number" && Number.isSafeInteger(f[k]) ? f[k] : null);
  const nullable = (k: string) => (f[k] === null || f[k] === undefined ? null : s(k));
  const entryId = s("entryId");
  const entryTimestamp = s("entryTimestamp");
  const kind = s("kind") as PiUsageFactKind | null;
  const origin = s("origin") as PiUsageOrigin | null;
  const input = count("input");
  const output = count("output");
  // An absent cache count is 0 (as before); one that is present must be a safe integer, else the fact is refused.
  const cache = (k: string) => (f[k] === null || f[k] === undefined ? 0 : count(k));
  const cacheRead = cache("cacheRead");
  const cacheWrite = cache("cacheWrite");
  if (!entryId || !entryTimestamp || !kind || !KINDS.has(kind) || !origin || !ORIGINS.has(origin) || input === null || output === null || cacheRead === null || cacheWrite === null) return null;
  const cost = f["costTotal"] === null || f["costTotal"] === undefined ? null : n("costTotal");
  if (f["costTotal"] !== null && f["costTotal"] !== undefined && cost === null) return null;
  return {
    entryId, entryTimestamp, kind, origin, input, output,
    parentEntryId: nullable("parentEntryId"), usageCategory: nullable("usageCategory"),
    provider: nullable("provider"), model: nullable("model"),
    cacheRead, cacheWrite,
    costTotal: cost, stopReason: nullable("stopReason"),
    api: nullable("api"), responseId: nullable("responseId"),
  };
}

/** A usage fact as the ledger is asked to record it: the entry's time is the text Pi wrote, a TimeText the ledger stores verbatim. */
export interface PiLedgerFact extends PiUsageFactFields {
  entryTimestamp: TimeText;
}

/** A charge outcome as the ledger is asked to record it: OpenRouter's created_at text, a TimeText the ledger stores verbatim. */
export interface PiLedgerCharge extends PiProviderChargeFields {
  generationCreatedAt: TimeText | null;
}

/** Refuse invalid numeric facts before a ledger adapter writes any part of a batch. */
export class PiUsageNumericError extends Error {
  readonly code = "pi_usage_numeric_invalid";
  readonly field: string;
  constructor(field: string) {
    super(`pi_usage_numeric_invalid: ${field}`);
    this.name = "PiUsageNumericError";
    this.field = field;
  }
}

/** A stored Pi usage fact cannot be represented safely. */
export class PiStoredNumericUnavailableError extends Error {
  readonly code = "stored_numeric_unavailable";
  constructor(field: string) {
    super(`stored_numeric_unavailable: ${field}`);
    this.name = "PiStoredNumericUnavailableError";
  }
}

export function assertValidPiLedgerFactNumbers(fact: PiLedgerFact): void {
  for (const [field, value] of [["input", fact.input], ["output", fact.output], ["cacheRead", fact.cacheRead], ["cacheWrite", fact.cacheWrite]] as const) {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new PiUsageNumericError(field);
  }
  if (fact.costTotal !== null && (typeof fact.costTotal !== "number" || !Number.isFinite(fact.costTotal))) throw new PiUsageNumericError("costTotal");
}

export function assertValidPiLedgerChargeNumbers(charge: PiLedgerCharge): void {
  for (const [field, value] of [["totalCostUsd", charge.totalCostUsd], ["upstreamInferenceCostUsd", charge.upstreamInferenceCostUsd],
    ["cacheDiscountUsd", charge.cacheDiscountUsd]] as const) {
    if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) throw new PiUsageNumericError(field);
  }
}

/** A posted fact (already validated) as the ledger records it. The wire keeps Pi's text as a string; the ledger takes it as a TimeText. */
export function piLedgerFactOf(fact: PiUsageFact): PiLedgerFact {
  return { ...fact, entryTimestamp: timeTextOf(fact.entryTimestamp) };
}

/** A posted charge outcome (already validated) as the ledger records it. */
export function piLedgerChargeOf(charge: PiProviderCharge): PiLedgerCharge {
  return { ...charge, generationCreatedAt: charge.generationCreatedAt === null ? null : timeTextOf(charge.generationCreatedAt) };
}

export type PiChargeStatus = "charged" | "unavailable";

/** Stored facts read inside the owning transaction for one (piSessionId, entryId) before recording a charge (F616). */
export interface PiChargeTransitionFacts {
  /** The stored usage entry's response_id for this seat and Pi session; undefined when no matching entry exists. */
  readonly entryResponseId: string | null | undefined;
  /** The currently stored charge row for (piSessionId, entryId), or null when none exists yet. */
  readonly existing: { readonly status: PiChargeStatus; readonly reason: string | null } | null;
}

export type PiChargeTransitionDecision =
  | { readonly kind: "refuse"; readonly acknowledged: false }
  | { readonly kind: "unchanged"; readonly acknowledged: true }
  | { readonly kind: "insert"; readonly acknowledged: true }
  | { readonly kind: "update"; readonly acknowledged: true };

/**
 * Pure domain charge finality decider (workspaces-pocg.37, F616).
 * Matches the PiUsage.recordCharges contract strictly:
 * - Unknown entry for this seat/session, or mismatched generationId -> refuse (not acknowledged).
 * - No existing charge row -> insert (acknowledged).
 * - Existing "unavailable" and incoming "charged" -> update (acknowledged).
 * - Existing "charged", or "unavailable" -> "unavailable" replay -> unchanged (acknowledged; original reason & timestamp kept).
 */
export function decideChargeTransition(
  facts: PiChargeTransitionFacts,
  incoming: Pick<PiLedgerCharge, "generationId" | "status" | "reason">,
): PiChargeTransitionDecision {
  if (facts.entryResponseId === undefined || facts.entryResponseId !== incoming.generationId) {
    return { kind: "refuse", acknowledged: false };
  }
  if (!facts.existing) {
    return { kind: "insert", acknowledged: true };
  }
  if (facts.existing.status === "unavailable" && incoming.status === "charged") {
    return { kind: "update", acknowledged: true };
  }
  return { kind: "unchanged", acknowledged: true };
}

export type PiEntryKind = PiUsageFactKind;

/** One stored entry of a Pi session, as the cost view reads it. */
export interface PiUsageEntry {
  id: number;
  seatSession: string;
  piSessionId: string;
  /** The entry's time as Pi wrote it, stored as that text. */
  entryTimestamp: StoredTime;
  kind: PiUsageFactKind;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costTotal: number | null;
  stopReason: string | null;
  origin: PiUsageOrigin;
}

/** One OpenRouter-priced assistant request of a seat's Pi session, with OpenRouter's recorded outcome for it (null status: none yet). */
export interface PiOpenRouterRequest {
  kind: string;
  provider: string | null;
  api: string | null;
  responseId: string | null;
  costTotal: number | null;
  status: "charged" | "unavailable" | null;
  totalCostUsd: number | null;
  reason: string | null;
  credentialSource: string | null;
  workspaceId: string | null;
  isByok: boolean | null;
  generationId: string | null;
}

/**
 * workspaces-pocg.9 U6b: what the daemon asks of Pi's usage ledger, in the domain's words. Each (Pi session, entry) is stored once; the only
 * change ever made to a stored row is an `unknown` origin settling to own or inherited. Writes are one atomic move each (the adapter owns the
 * transaction); the reads are the questions the cost view asks, returning read-models.
 */
export interface PiUsage {
  /** Whether this database holds Pi's usage entries (an older one does not): the post is refused with 503 when not. */
  holdsEntries(): boolean;
  /** Whether this database holds Pi's provider charges (migration 108). */
  holdsCharges(): boolean;
  /** Store each fact once. Returns how many were new (or had an unknown origin settled) and how many were already stored. */
  record(input: { seatSession: string; nodeId: NodeId | null; generation: string | null; piSessionId: string; facts: PiLedgerFact[] }, recordedAt: Instant):
    { stored: number; duplicates: number };
  /** Record charge outcomes for entries already stored for this seat and session. A charged row is final; an unavailable one can become
   *  charged; anything else is a replay and changes nothing. Facts never stored, or stored for another seat, are refused. */
  recordCharges(input: { seatSession: string; piSessionId: string; charges: PiLedgerCharge[] }, recordedAt: Instant):
    { stored: number; unchanged: number; refused: number; acknowledged: string[] };
  /** Of these entries, the ones that already have a recorded OpenRouter charge (a restarted runner skips them). */
  chargedEntryIds(piSessionId: string, entryIds: string[]): string[];
  /** Each Pi seat's latest Pi session: the one whose facts first arrived most recently (a late entry for an older session does not make it
   *  current again). One seat when named. Empty when the ledger is not held. */
  latestSessions(seatSession?: string): { seatSession: string; piSessionId: string }[];
  /** The seat's entries of that Pi session, by entry time then arrival. */
  sessionEntries(seatSession: string, piSessionId: string): PiUsageEntry[];
  /** Whether any OpenRouter charge outcome is recorded for that Pi session (false when the charges are not held). */
  hasChargeOutcome(piSessionId: string): boolean;
  /** The seat's own OpenRouter assistant requests in that Pi session, each with its recorded charge outcome. */
  openRouterRequests(seatSession: string, piSessionId: string): PiOpenRouterRequest[];
}

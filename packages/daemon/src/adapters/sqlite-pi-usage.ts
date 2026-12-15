// workspaces-pocg.9 U6b: the SQLite side of Pi's usage ledger port (domain/provider/pi/pi-usage-ledger.ts): pi_usage_entries (migration 107) and
// pi_usage_charges (migration 108). The writes and the SQL are the old store's, unchanged; the reads are the questions the cost view asks.
import type { Database } from "better-sqlite3";
import type { PiUsageFactKind, PiUsageOrigin } from "../domain/provider/pi/pi-usage-facts.js";
import {
  assertValidPiLedgerChargeNumbers,
  assertValidPiLedgerFactNumbers,
  decideChargeTransition,
  PiStoredNumericUnavailableError,
  type PiChargeStatus,
  type PiLedgerCharge,
  type PiLedgerFact,
  type PiOpenRouterRequest,
  type PiUsage,
  type PiUsageEntry,
} from "../domain/provider/pi/pi-usage-ledger.js";
import type { NodeId } from "../domain/node-id.js";
import { storedTimeOf, type Instant } from "../domain/time-values.js";

function hasTable(db: Database, name: string): boolean {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  } catch {
    return false;
  }
}

function checkedPiInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value)) throw new PiStoredNumericUnavailableError(field);
  return value;
}

function checkedPiCost(value: number | null, field: string): number | null {
  if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) throw new PiStoredNumericUnavailableError(field);
  return value;
}

export class SqlitePiUsage implements PiUsage {
  private readonly db: Database;
  private readonly chargeColumns: boolean;
  constructor(db: Database) {
    this.db = db;
    this.chargeColumns = hasTable(db, "pi_usage_charges");
  }

  holdsEntries(): boolean {
    return hasTable(this.db, "pi_usage_entries");
  }

  holdsCharges(): boolean {
    return this.chargeColumns;
  }

  /** Of these entries, the ones that already have a recorded OpenRouter charge (a restarted runner skips them). */
  chargedEntryIds(piSessionId: string, entryIds: string[]): string[] {
    if (!this.chargeColumns || entryIds.length === 0) return [];
    const charged = new Set((this.db.prepare(
      "SELECT entry_id FROM pi_usage_charges WHERE pi_session_id = ? AND status = 'charged'",
    ).all(piSessionId) as { entry_id: string }[]).map((row) => row.entry_id));
    return entryIds.filter((id) => charged.has(id));
  }

  /** Record charge outcomes for entries already stored for this seat and session. Finality is decided by
   *  `decideChargeTransition` in `domain/provider/pi/pi-usage-ledger.ts` (F616): a charged row is final, an
   *  unavailable row can become charged, anything else is a replay and changes nothing. */
  recordCharges(input: { seatSession: string; piSessionId: string; charges: PiLedgerCharge[] }, recordedAt: Instant):
    { stored: number; unchanged: number; refused: number; acknowledged: string[] } {
    for (const charge of input.charges) assertValidPiLedgerChargeNumbers(charge);
    const readFacts = this.db.prepare(
      `SELECT e.response_id, c.status, c.reason
         FROM pi_usage_entries e
         LEFT JOIN pi_usage_charges c
           ON c.pi_session_id = e.pi_session_id AND c.entry_id = e.entry_id
        WHERE e.pi_session_id = ? AND e.entry_id = ? AND e.seat_session = ?`,
    );
    const insertCharge = this.db.prepare(
      `INSERT INTO pi_usage_charges
         (pi_session_id, entry_id, generation_id, status, total_cost_usd, upstream_inference_cost_usd, cache_discount_usd,
          is_byok, provider_name, model, api_type, workspace_id, generation_created_at, credential_source, reason,
          seat_session, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const updateCharge = this.db.prepare(
      `UPDATE pi_usage_charges
          SET generation_id = ?, status = ?, total_cost_usd = ?, upstream_inference_cost_usd = ?, cache_discount_usd = ?,
              is_byok = ?, provider_name = ?, model = ?, api_type = ?, workspace_id = ?,
              generation_created_at = ?, credential_source = ?, reason = ?, recorded_at = ?
        WHERE pi_session_id = ? AND entry_id = ?`,
    );
    let stored = 0;
    let refused = 0;
    const acknowledged: string[] = [];
    this.db.transaction(() => {
      for (const c of input.charges) {
        const row = readFacts.get(input.piSessionId, c.entryId, input.seatSession) as
          | { response_id: string | null; status: PiChargeStatus | null; reason: string | null }
          | undefined;
        const decision = decideChargeTransition(
          {
            entryResponseId: row ? row.response_id : undefined,
            existing: row && row.status !== null ? { status: row.status, reason: row.reason } : null,
          },
          c,
        );
        if (decision.acknowledged) acknowledged.push(c.entryId);
        const byok = c.isByok === null ? null : c.isByok ? 1 : 0;
        if (decision.kind === "refuse") {
          refused += 1;
        } else if (decision.kind === "insert") {
          stored += insertCharge.run(
            input.piSessionId, c.entryId, c.generationId, c.status, c.totalCostUsd, c.upstreamInferenceCostUsd,
            c.cacheDiscountUsd, byok, c.providerName, c.model, c.apiType, c.workspaceId,
            c.generationCreatedAt, c.credentialSource, c.reason, input.seatSession, recordedAt,
          ).changes;
        } else if (decision.kind === "update") {
          stored += updateCharge.run(
            c.generationId, c.status, c.totalCostUsd, c.upstreamInferenceCostUsd,
            c.cacheDiscountUsd, byok, c.providerName, c.model, c.apiType, c.workspaceId,
            c.generationCreatedAt, c.credentialSource, c.reason, recordedAt,
            input.piSessionId, c.entryId,
          ).changes;
        }
      }
    })();
    return { stored, unchanged: input.charges.length - stored - refused, refused, acknowledged };
  }

  /** Store each fact once. Returns how many were new (or had an unknown origin settled) and how many were already stored. */
  record(input: { seatSession: string; nodeId: NodeId | null; generation: string | null; piSessionId: string; facts: PiLedgerFact[] }, recordedAt: Instant):
    { stored: number; duplicates: number } {
    for (const fact of input.facts) assertValidPiLedgerFactNumbers(fact);
    const insert = this.db.prepare(
      `INSERT INTO pi_usage_entries
         (pi_session_id, entry_id, parent_entry_id, entry_timestamp, kind, usage_category, provider, model,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_total, stop_reason, origin,
          seat_session, node_id, occupant_generation, recorded_at${this.chargeColumns ? ", api, response_id" : ""})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${this.chargeColumns ? ", ?, ?" : ""})
       ON CONFLICT(pi_session_id, entry_id) DO UPDATE SET origin = excluded.origin
         WHERE pi_usage_entries.origin = 'unknown' AND excluded.origin <> 'unknown'`,
    );
    // K4 (rows stored before migration 108): a replay of the same entry fills the request correlation it didn't
    // have. Same means it agrees with every fact field stored for the entry: seat, parent entry, time, kind,
    // usage category, provider, model, all four token counts, estimate and stop reason (origin settles on its
    // own), and with any correlation value already stored. A value already there is never overwritten; cost and
    // origin are never changed here.
    const backfill = this.chargeColumns ? this.db.prepare(
      `UPDATE pi_usage_entries SET api = COALESCE(api, ?), response_id = COALESCE(response_id, ?)
        WHERE pi_session_id = ? AND entry_id = ? AND seat_session = ? AND parent_entry_id IS ? AND entry_timestamp = ?
          AND kind = ? AND usage_category IS ? AND provider IS ? AND model IS ?
          AND input_tokens = ? AND output_tokens = ? AND cache_read_tokens = ? AND cache_write_tokens = ?
          AND cost_total IS ? AND stop_reason IS ?
          AND (api IS NULL OR api IS ?) AND (response_id IS NULL OR response_id IS ?)
          AND ((api IS NULL AND ? IS NOT NULL) OR (response_id IS NULL AND ? IS NOT NULL))`,
    ) : null;
    let stored = 0;
    this.db.transaction(() => {
      for (const fact of input.facts) {
        const changes = insert.run(input.piSessionId, fact.entryId, fact.parentEntryId, fact.entryTimestamp, fact.kind, fact.usageCategory,
          fact.provider, fact.model, fact.input, fact.output, fact.cacheRead, fact.cacheWrite, fact.costTotal, fact.stopReason,
          fact.origin, input.seatSession, input.nodeId, input.generation, recordedAt,
          ...(this.chargeColumns ? [fact.api ?? null, fact.responseId ?? null] : [])).changes;
        stored += changes;
        // Also when this replay just settled the row's origin (a change of its own): correlation is separate.
        if (backfill) {
          const api = fact.api ?? null;
          const responseId = fact.responseId ?? null;
          backfill.run(api, responseId, input.piSessionId, fact.entryId, input.seatSession, fact.parentEntryId, fact.entryTimestamp,
            fact.kind, fact.usageCategory, fact.provider, fact.model, fact.input, fact.output, fact.cacheRead, fact.cacheWrite,
            fact.costTotal, fact.stopReason, api, responseId, api, responseId);
        }
      }
    })();
    return { stored, duplicates: input.facts.length - stored };
  }

  latestSessions(seatSession?: string): { seatSession: string; piSessionId: string }[] {
    if (!this.holdsEntries()) return [];
    const rows = this.db.prepare(
      `WITH s AS (SELECT seat_session, pi_session_id, MIN(id) AS first_id FROM pi_usage_entries
                  ${seatSession ? "WHERE seat_session = ? " : ""}GROUP BY seat_session, pi_session_id)
       SELECT seat_session, pi_session_id FROM s
        WHERE first_id = (SELECT MAX(first_id) FROM s s2 WHERE s2.seat_session = s.seat_session)
        ORDER BY seat_session ASC`,
    ).all(...(seatSession ? [seatSession] : [])) as { seat_session: string; pi_session_id: string }[];
    return rows.map((r) => ({ seatSession: r.seat_session, piSessionId: r.pi_session_id }));
  }

  sessionEntries(seatSession: string, piSessionId: string): PiUsageEntry[] {
    const rows = this.db.prepare(
      `SELECT id, seat_session, pi_session_id, entry_timestamp, kind, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
              cost_total, stop_reason, origin
         FROM pi_usage_entries WHERE seat_session = ? AND pi_session_id = ? ORDER BY entry_timestamp ASC, id ASC`,
    ).all(seatSession, piSessionId) as {
      id: number; seat_session: string; pi_session_id: string; entry_timestamp: string; kind: PiUsageFactKind; input_tokens: number;
      output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; cost_total: number | null; stop_reason: string | null;
      origin: PiUsageOrigin;
    }[];
    return rows.map((r) => ({
      id: checkedPiInteger(r.id, "pi_usage_entries.id"), seatSession: r.seat_session, piSessionId: r.pi_session_id, entryTimestamp: storedTimeOf(r.entry_timestamp), kind: r.kind,
      inputTokens: checkedPiInteger(r.input_tokens, "input_tokens"), outputTokens: checkedPiInteger(r.output_tokens, "output_tokens"),
      cacheReadTokens: checkedPiInteger(r.cache_read_tokens, "cache_read_tokens"), cacheWriteTokens: checkedPiInteger(r.cache_write_tokens, "cache_write_tokens"),
      costTotal: checkedPiCost(r.cost_total, "cost_total"), stopReason: r.stop_reason, origin: r.origin,
    }));
  }

  hasChargeOutcome(piSessionId: string): boolean {
    return this.chargeColumns && !!this.db.prepare("SELECT 1 FROM pi_usage_charges WHERE pi_session_id = ? LIMIT 1").get(piSessionId);
  }

  openRouterRequests(seatSession: string, piSessionId: string): PiOpenRouterRequest[] {
    const rows = this.db.prepare(
      `SELECT e.kind, e.provider, e.api, e.response_id, e.cost_total, c.status, c.total_cost_usd, c.reason,
              c.credential_source, c.workspace_id, c.is_byok, c.generation_id
         FROM pi_usage_entries e
         LEFT JOIN pi_usage_charges c ON c.pi_session_id = e.pi_session_id AND c.entry_id = e.entry_id
        WHERE e.seat_session = ? AND e.pi_session_id = ? AND e.origin = 'own' AND e.kind = 'assistant' AND e.provider = 'openrouter'`,
    ).all(seatSession, piSessionId) as { kind: string; provider: string | null; api: string | null; response_id: string | null;
      cost_total: number | null; status: "charged" | "unavailable" | null; total_cost_usd: number | null; reason: string | null;
      credential_source: string | null; workspace_id: string | null; is_byok: number | null; generation_id: string | null }[];
    return rows.map((r) => ({
      kind: r.kind, provider: r.provider, api: r.api, responseId: r.response_id, costTotal: checkedPiCost(r.cost_total, "cost_total"), status: r.status,
      totalCostUsd: checkedPiCost(r.total_cost_usd, "total_cost_usd"), reason: r.reason, credentialSource: r.credential_source, workspaceId: r.workspace_id,
      isByok: r.is_byok === null ? null : r.is_byok === 1, generationId: r.generation_id,
    }));
  }
}

// workspaces-pocg.9 U6b: the SQLite side of the pda usage ledger port (domain/pda-usage-ledger.ts): pda_usage_entries (migration 116). The write
// and its SQL are the old store's, unchanged; the reads are the questions the cost view asks.
import type { Database } from "better-sqlite3";
import type { PdaUsage, PdaUsageEntry } from "../domain/pda-usage-ledger.js";
import type { PdaUsageFact } from "../domain/runner-vocabulary.js";
import type { NodeId } from "../domain/node-id.js";

export class SqlitePdaUsage implements PdaUsage {
  constructor(private readonly db: Database) {}

  holdsEntries(): boolean {
    try {
      return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pda_usage_entries'").get();
    } catch {
      return false;
    }
  }

  /** Store each fact once. Returns how many were new (or had an unknown origin settled) and how many were
   *  already stored. A fact whose (conversation, entry) another seat stored first is a duplicate, never moved. */
  record(
    input: { seatSession: string; nodeId: NodeId | null; generation: string | null; agent: string; facts: PdaUsageFact[] },
    recordedAt: string,
  ): { stored: number; duplicates: number } {
    const insert = this.db.prepare(
      `INSERT INTO pda_usage_entries
         (conversation_id, entry_id, agent, entry_timestamp, kind, provider, model, api, response_id, stop_reason,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_total, cost_basis, origin,
          seat_session, node_id, occupant_generation, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(conversation_id, entry_id) DO UPDATE SET origin = excluded.origin
         WHERE pda_usage_entries.origin = 'unknown' AND excluded.origin <> 'unknown'
           AND pda_usage_entries.seat_session = excluded.seat_session`,
    );
    let stored = 0;
    this.db.transaction(() => {
      for (const f of input.facts) {
        stored += insert.run(
          f.conversationId, f.entryId, input.agent, f.entryTimestamp, f.kind, f.provider, f.model, f.api, f.responseId, f.stopReason,
          f.input, f.output, f.cacheRead, f.cacheWrite, f.costTotal, f.costBasis, f.origin,
          input.seatSession, input.nodeId, input.generation, recordedAt,
        ).changes;
      }
    })();
    return { stored, duplicates: input.facts.length - stored };
  }

  latestConversations(seatSession?: string): Array<{ seatSession: string; conversationId: string }> {
    if (!this.holdsEntries()) return [];
    const rows = this.db.prepare(
      `WITH s AS (SELECT seat_session, conversation_id, MIN(id) AS first_id FROM pda_usage_entries
                  ${seatSession ? "WHERE seat_session = ? " : ""}GROUP BY seat_session, conversation_id)
       SELECT seat_session, conversation_id FROM s
        WHERE first_id = (SELECT MAX(first_id) FROM s s2 WHERE s2.seat_session = s.seat_session)
        ORDER BY seat_session ASC`,
    ).all(...(seatSession ? [seatSession] : [])) as Array<{ seat_session: string; conversation_id: string }>;
    return rows.map((r) => ({ seatSession: r.seat_session, conversationId: r.conversation_id }));
  }

  conversationEntries(seatSession: string, conversationId: string): PdaUsageEntry[] {
    const rows = this.db.prepare(
      `SELECT seat_session, conversation_id, agent, entry_timestamp, input_tokens, output_tokens, cache_read_tokens,
              cache_write_tokens, cost_total, cost_basis, stop_reason, origin
         FROM pda_usage_entries WHERE seat_session = ? AND conversation_id = ? ORDER BY entry_timestamp ASC, id ASC`,
    ).all(seatSession, conversationId) as Array<{
      seat_session: string; conversation_id: string; agent: string; entry_timestamp: string; input_tokens: number; output_tokens: number;
      cache_read_tokens: number; cache_write_tokens: number; cost_total: number | null; cost_basis: string; stop_reason: string | null;
      origin: "own" | "other" | "unknown";
    }>;
    return rows.map((r) => ({
      seatSession: r.seat_session, conversationId: r.conversation_id, agent: r.agent, entryTimestamp: r.entry_timestamp,
      inputTokens: r.input_tokens, outputTokens: r.output_tokens, cacheReadTokens: r.cache_read_tokens, cacheWriteTokens: r.cache_write_tokens,
      costTotal: r.cost_total, costBasis: r.cost_basis, stopReason: r.stop_reason, origin: r.origin,
    }));
  }
}

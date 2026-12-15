import type Database from "better-sqlite3";
import { assertValidContextUsageWrite, type ContextUsageRecord, type ContextUsageRecords, type ContextUsageWrite } from "../domain/context-usage-records.js";
import { nodeId, type NodeId } from "../domain/node-id.js";
import { storedTimeOf } from "../domain/time-values.js";
import type { ContextUsage } from "../domain/context-usage-types.js";

interface ContextUsageRow {
  node_id: string; session_id: string | null; session_name: string | null; availability: string; reason: string | null;
  source: string | null; used_percentage: number | null; remaining_percentage: number | null; context_window_size: number | null;
  total_input_tokens: number | null; total_output_tokens: number | null; current_usage: string | null; transcript_path: string | null;
  sampled_at: string | null;
}
function fromRow(row: ContextUsageRow): ContextUsageRecord {
  const fractional = [row.used_percentage, row.remaining_percentage];
  const integer = [row.context_window_size, row.total_input_tokens, row.total_output_tokens];
  const corrupt = fractional.some((value) => value !== null && (typeof value !== "number" || !Number.isFinite(value)))
    || integer.some((value) => value !== null && (typeof value !== "number" || !Number.isSafeInteger(value)));
  if (corrupt) {
    return { nodeId: nodeId(row.node_id), sessionId: row.session_id, sessionName: row.session_name,
      availability: "unknown", reason: "stored_numeric_unavailable", source: row.source as ContextUsage["source"],
      usedPercentage: null, remainingPercentage: null, contextWindowSize: null, totalInputTokens: null, totalOutputTokens: null,
      currentUsage: row.current_usage, transcriptPath: row.transcript_path,
      sampledAt: row.sampled_at === null ? null : storedTimeOf(row.sampled_at) };
  }
  return { nodeId: nodeId(row.node_id), sessionId: row.session_id, sessionName: row.session_name,
    availability: row.availability as ContextUsage["availability"], reason: row.reason as ContextUsage["reason"],
    source: row.source as ContextUsage["source"], usedPercentage: row.used_percentage, remainingPercentage: row.remaining_percentage,
    contextWindowSize: row.context_window_size, totalInputTokens: row.total_input_tokens, totalOutputTokens: row.total_output_tokens,
    currentUsage: row.current_usage, transcriptPath: row.transcript_path,
    sampledAt: row.sampled_at === null ? null : storedTimeOf(row.sampled_at) };
}

export class SqliteContextUsageRecords implements ContextUsageRecords {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }
  save(nodeId: NodeId, usage: ContextUsageWrite): void {
    assertValidContextUsageWrite(usage);
    this.db.prepare(`
      INSERT INTO context_usage (
        node_id, session_id, session_name, availability, reason, source,
        used_percentage, remaining_percentage, context_window_size,
        total_input_tokens, total_output_tokens, current_usage,
        transcript_path, sampled_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(node_id) DO UPDATE SET
        session_id = excluded.session_id, session_name = excluded.session_name,
        availability = excluded.availability, reason = excluded.reason, source = excluded.source,
        used_percentage = excluded.used_percentage, remaining_percentage = excluded.remaining_percentage,
        context_window_size = excluded.context_window_size, total_input_tokens = excluded.total_input_tokens,
        total_output_tokens = excluded.total_output_tokens, current_usage = excluded.current_usage,
        transcript_path = excluded.transcript_path, sampled_at = excluded.sampled_at, updated_at = datetime('now')
    `).run(nodeId, usage.sessionId, usage.sessionName, usage.availability, usage.reason, usage.source, usage.usedPercentage,
      usage.remainingPercentage, usage.contextWindowSize, usage.totalInputTokens, usage.totalOutputTokens, usage.currentUsage,
      usage.transcriptPath, usage.sampledAt);
  }
  get(nodeId: NodeId): ContextUsageRecord | null {
    const row = this.db.prepare("SELECT * FROM context_usage WHERE node_id = ?").get(nodeId) as ContextUsageRow | undefined;
    return row ? fromRow(row) : null;
  }
  getMany(nodeIds: NodeId[]): ContextUsageRecord[] {
    if (nodeIds.length === 0) return [];
    const rows = this.db.prepare(`SELECT * FROM context_usage WHERE node_id IN (${nodeIds.map(() => "?").join(",")})`).all(...nodeIds) as ContextUsageRow[];
    return rows.map(fromRow);
  }
}

// The SQLite adapter of the audit browse's search port (domain/mission-control/audit-browse.ts): the filtering, the paging by insertion order and
// the naming of damaged scope notes, over mission_control_actions. Read-only. The verb check and the page-size clamp are the domain's.

import type Database from "better-sqlite3";
import { NAMED_ROWS_LIMIT } from "../domain/named-rows.js";
import type { AuditQueryResult, AuditSearch, MissionControlAuditSearch } from "../domain/mission-control/audit-browse.js";
import { type ActionRow, actionRowToEntry } from "./sqlite-mission-control-action-store.js";

export class SqliteMissionControlAuditSearch implements MissionControlAuditSearch {
  constructor(private readonly db: Database.Database) {}

  search(input: AuditSearch): AuditQueryResult {
    const { limit } = input;
    const where: string[] = [];
    const params: Array<string | number> = [];
    // The conditions that are NOT scope filters, in order, for the damaged-notes naming below (same text, same parameters).
    const plain: Array<{ sql: string; param?: string | number }> = [];
    const addPlain = (sql: string, param?: string | number): void => {
      where.push(sql);
      if (param !== undefined) params.push(param);
      plain.push(param === undefined ? { sql } : { sql, param });
    };
    if (input.qitemId) {
      addPlain("qitem_id = ?", input.qitemId);
    }
    if (input.actionVerb) {
      addPlain("action_verb = ?", input.actionVerb);
    }
    if (input.actorSession) {
      addPlain("actor_session = ?", input.actorSession);
    }
    // OPR.0.4.4.19 FR-9 — filter on the pinned audit_notes_json shape via
    // SQLite JSON1 (ships with better-sqlite3). NULL audit_notes_json rows
    // simply don't match. OF-117: neither do damaged ones (json_extract throws "malformed JSON" for the whole listing).
    if (input.scopeTier) {
      where.push("json_valid(audit_notes_json) AND json_extract(audit_notes_json, '$.scope_tier') = ?");
      params.push(input.scopeTier);
    }
    if (input.scopeId) {
      where.push("json_valid(audit_notes_json) AND json_extract(audit_notes_json, '$.scope_id') = ?");
      params.push(input.scopeId);
    }
    if (input.scopePath) {
      where.push("json_valid(audit_notes_json) AND json_extract(audit_notes_json, '$.scope_path') = ?");
      params.push(input.scopePath);
    }
    if (input.approvalScope) {
      where.push("json_valid(audit_notes_json) AND json_extract(audit_notes_json, '$.approval_scope') = ?");
      params.push(input.approvalScope);
    }
    if (input.since) {
      addPlain("acted_at >= ?", input.since);
    }
    if (input.until) {
      addPlain("acted_at <= ?", input.until);
    }
    if (input.beforeId) {
      // Look up the cursor row's rowid so pagination uses SQLite's
      // monotonic insertion order (deterministic) rather than ULID
      // action_id (whose same-ms tail is random; non-deterministic
      // for tiebreaks). Filed lesson:
      // feedback_ulid_tiebreaker_nondeterministic.md.
      addPlain("rowid < (SELECT rowid FROM mission_control_actions WHERE action_id = ?)", input.beforeId);
    }
    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    // Fetch limit+1 to detect hasMore without a separate count query.
    // ORDER BY acted_at DESC primary; rowid DESC tiebreak (deterministic
    // insertion order; safer than ULID action_id for same-ms ties).
    const sql = `SELECT * FROM mission_control_actions ${whereClause}
       ORDER BY acted_at DESC, rowid DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params, limit + 1) as ActionRow[];
    const hasMore = rows.length > limit;
    const trimmed = hasMore ? rows.slice(0, limit) : rows;
    const nextBeforeId = hasMore && trimmed.length > 0 ? trimmed[trimmed.length - 1]!.action_id : null;
    const scoped = Boolean(input.scopeTier || input.scopeId || input.scopePath || input.approvalScope);
    let unreadableAuditNotes: string[] = [];
    let unreadableAuditNotesMore = 0;
    if (scoped) {
      const damagedWhere = `audit_notes_json IS NOT NULL AND NOT json_valid(audit_notes_json)${plain.map((c) => ` AND ${c.sql}`).join("")}`;
      const plainParams = plain.flatMap((c) => (c.param === undefined ? [] : [c.param]));
      unreadableAuditNotes = (this.db.prepare(`SELECT action_id FROM mission_control_actions WHERE ${damagedWhere} ORDER BY acted_at DESC, rowid DESC LIMIT ?`)
        .all(...plainParams, NAMED_ROWS_LIMIT) as Array<{ action_id: string }>).map((r) => r.action_id);
      if (unreadableAuditNotes.length === NAMED_ROWS_LIMIT) {
        const total = (this.db.prepare(`SELECT count(*) AS n FROM mission_control_actions WHERE ${damagedWhere}`).get(...plainParams) as { n: number }).n;
        unreadableAuditNotesMore = total - NAMED_ROWS_LIMIT;
      }
    }
    return {
      rows: trimmed.map(actionRowToEntry),
      hasMore,
      nextBeforeId,
      ...(unreadableAuditNotes.length > 0 ? { unreadableAuditNotes } : {}),
      ...(unreadableAuditNotesMore > 0 ? { unreadableAuditNotesMore } : {}),
    };
  }
}

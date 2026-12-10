// The SQLite adapter of the audit browse's search port (domain/mission-control/audit-browse.ts): the filtering, the paging by insertion order and
// the naming of damaged scope notes, over mission_control_actions. Read-only. The verb check and the page-size clamp are the domain's.

import type Database from "better-sqlite3";
import { NAMED_ROWS_LIMIT } from "../domain/named-rows.js";
import type { ApprovalRecordedQuestion, AuditQueryResult, AuditSearch, MissionControlActionQuestions, MissionControlAuditSearch, OperatorActionRecord } from "../domain/mission-control/audit-browse.js";
import type { QitemId } from "../domain/qitem-id.js";
import { storedTimeOf } from "../domain/time-values.js";
import { type ActionRow, actionRowToEntry } from "./sqlite-mission-control-action-store.js";

export class SqliteMissionControlAuditSearch implements MissionControlAuditSearch, MissionControlActionQuestions {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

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
  hasApprovalRecorded(question: ApprovalRecordedQuestion): boolean {
    const { approvalScope, sliceId, sliceName } = question;
    return (
      this.db
        .prepare(
          `SELECT 1 FROM mission_control_actions
           WHERE action_verb='approve'
             AND audit_notes_json LIKE ?
             AND (audit_notes_json LIKE ? OR audit_notes_json LIKE ?)
           LIMIT 1`,
        )
        .get(
          `%"approval_scope":"${approvalScope}"%`,
          // A null slice id must never match an empty scope_id row.
          sliceId ? `%"scope_id":"${sliceId}"%` : `%"scope_id":"${sliceName}"%`,
          `%${sliceName}%`,
        ) !== undefined
    );
  }

  actionsOnQitemsOldestFirst(qitemIds: readonly string[]): OperatorActionRecord[] {
    return this.actionsOn(qitemIds, "ORDER BY acted_at, rowid");
  }

  actionsOnQitemsNewestFirst(qitemIds: readonly string[]): OperatorActionRecord[] {
    return this.actionsOn(qitemIds, "ORDER BY acted_at DESC, rowid DESC");
  }

  private actionsOn(qitemIds: readonly string[], order: string): OperatorActionRecord[] {
    // A store that never had the action log has no actions: an ordinary empty. A log that exists but cannot be read throws, and the caller names it.
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mission_control_actions'").get() === undefined) return [];
    const hasProvenance = (
      this.db.prepare("PRAGMA table_info(mission_control_actions)").all() as Array<{ name: string }>
    ).some((c) => c.name === "identity_provenance");
    const provenanceColumn = hasProvenance ? "identity_provenance" : "NULL AS identity_provenance";
    const placeholders = qitemIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT action_id, acted_at, qitem_id, action_verb, actor_session,
                before_state_json, after_state_json, reason, annotation, ${provenanceColumn}
           FROM mission_control_actions WHERE qitem_id IN (${placeholders})
           ${order}`,
      )
      .all(...qitemIds) as Array<{
      action_id: string; acted_at: string; qitem_id: QitemId; action_verb: string; actor_session: string;
      before_state_json: string | null; after_state_json: string | null; reason: string | null; annotation: string | null;
      identity_provenance: string | null;
    }>;
    return rows.map((r) => ({
      actionId: r.action_id,
      actedAt: storedTimeOf(r.acted_at),
      qitemId: r.qitem_id,
      actionVerb: r.action_verb,
      actorSession: r.actor_session,
      beforeStateJson: r.before_state_json,
      afterStateJson: r.after_state_json,
      reason: r.reason,
      annotation: r.annotation,
      ...(r.identity_provenance != null ? { identityProvenance: r.identity_provenance } : {}),
    }));
  }
}

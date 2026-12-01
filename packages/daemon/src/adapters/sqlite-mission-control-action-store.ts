// The SQLite adapter of the mission-control action log's store port (domain/mission-control/mission-control-action-log.ts): the SQL and the
// snake_case row of mission_control_actions. The log's rules (verbs, required fields, the action id) stay in the domain; this only keeps rows.
// Append-only: the one write is an INSERT, there is no UPDATE or DELETE.

import type Database from "better-sqlite3";
import { readStoredJsonObject } from "../domain/stored-json.js";
import type { QitemId } from "../domain/qitem-id.js";
import type {
  MissionControlActionEntry,
  MissionControlActionStore,
  MissionControlVerb,
  StoredMissionControlAction,
} from "../domain/mission-control/mission-control-action-log.js";
import { storedTimeOf } from "../domain/time-values.js";

/** One row of mission_control_actions, as stored. Shared with the audit-browse adapter, which reads the same table. */
export interface ActionRow {
  action_id: string;
  action_verb: string;
  qitem_id: QitemId | null;
  actor_session: string;
  acted_at: string;
  before_state_json: string | null;
  after_state_json: string | null;
  reason: string | null;
  annotation: string | null;
  notify_attempted: number;
  notify_result: string | null;
  audit_notes_json: string | null;
  identity_provenance?: string | null;
}

export function actionRowToEntry(row: ActionRow): StoredMissionControlAction {
  return {
    actionId: row.action_id,
    actionVerb: row.action_verb as MissionControlVerb,
    qitemId: row.qitem_id,
    actorSession: row.actor_session,
    actedAt: storedTimeOf(row.acted_at),
    // OF-51: a damaged state column reads as no recorded state, never a 500 for the whole audit listing.
    beforeState: readStoredJsonObject(row.before_state_json),
    afterState: readStoredJsonObject(row.after_state_json),
    reason: row.reason,
    annotation: row.annotation,
    notifyAttempted: row.notify_attempted !== 0,
    notifyResult: row.notify_result,
    auditNotes: readStoredJsonObject(row.audit_notes_json),
    identityProvenance: row.identity_provenance ?? null,
  };
}

/** Defensive additive-column detect: a harness whose db predates migration 065 lacks
 *  identity_provenance, so the writer degrades (omits it) instead of throwing. */
function hasIdentityProvenanceColumn(db: Database.Database): boolean {
  try {
    return db.prepare("PRAGMA table_info(mission_control_actions)").all()
      .some((row) => (row as { name?: string }).name === "identity_provenance");
  } catch {
    return false;
  }
}

export class SqliteMissionControlActionStore implements MissionControlActionStore {
  private readonly hasProvenanceCol: boolean;
  constructor(private readonly db: Database.Database) {
    this.hasProvenanceCol = hasIdentityProvenanceColumn(db);
  }

  append(entry: MissionControlActionEntry): void {
    const baseCols = [
      entry.actionId,
      entry.actionVerb,
      entry.qitemId,
      entry.actorSession,
      entry.actedAt,
      entry.beforeState ? JSON.stringify(entry.beforeState) : null,
      entry.afterState ? JSON.stringify(entry.afterState) : null,
      entry.reason,
      entry.annotation,
      entry.notifyAttempted ? 1 : 0,
      entry.notifyResult,
      entry.auditNotes ? JSON.stringify(entry.auditNotes) : null,
    ];
    if (this.hasProvenanceCol) {
      this.db
        .prepare(
          `INSERT INTO mission_control_actions (
             action_id, action_verb, qitem_id, actor_session, acted_at,
             before_state_json, after_state_json, reason, annotation,
             notify_attempted, notify_result, audit_notes_json, identity_provenance
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(...baseCols, entry.identityProvenance);
    } else {
      this.db
        .prepare(
          `INSERT INTO mission_control_actions (
             action_id, action_verb, qitem_id, actor_session, acted_at,
             before_state_json, after_state_json, reason, annotation,
             notify_attempted, notify_result, audit_notes_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(...baseCols);
    }
  }

  listRecent(limit: number): StoredMissionControlAction[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM mission_control_actions
         ORDER BY acted_at DESC, rowid DESC LIMIT ?`,
      )
      .all(limit) as ActionRow[];
    return rows.map(actionRowToEntry);
  }

  listForQitem(qitemId: QitemId, limit: number): StoredMissionControlAction[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM mission_control_actions WHERE qitem_id = ?
         ORDER BY acted_at DESC, rowid DESC LIMIT ?`,
      )
      .all(qitemId, limit) as ActionRow[];
    return rows.map(actionRowToEntry);
  }

  listForActor(actorSession: string, limit: number): StoredMissionControlAction[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM mission_control_actions WHERE actor_session = ?
         ORDER BY acted_at DESC, rowid DESC LIMIT ?`,
      )
      .all(actorSession, limit) as ActionRow[];
    return rows.map(actionRowToEntry);
  }

  /** TRANSITIONAL (pocg.9, deleted with pocg.18): the write contract's same-connection guard. */
  sharesConnectionWith(handle: object): boolean {
    return handle === this.db;
  }

  countAll(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM mission_control_actions`)
      .get() as { n: number };
    return row.n;
  }
}

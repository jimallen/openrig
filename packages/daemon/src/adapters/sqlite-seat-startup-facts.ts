import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import type { LogicalId } from "../domain/logical-id.js";
import type { EligibleSession, SeatStartupFacts, SessionStartupRow } from "../domain/seat-startup-facts.js";
import { registeredPaneSql } from "./sqlite-binding-pane.js";
import { SqliteSessionNameLookup } from "./sqlite-session-name-lookup.js";
import { timeTextOf } from "../domain/time-values.js";

const startupFactsDbs = new WeakMap<SeatStartupFacts, Database.Database>();

const UNBOUND_STARTUP_FACTS_CONNECTION: { sharesConnectionWith(handle: unknown): boolean } = Object.freeze({
  sharesConnectionWith: (): boolean => false,
});

function boundStartupFactsConnection(db: Database.Database): { sharesConnectionWith(handle: unknown): boolean } {
  return { sharesConnectionWith: (handle: unknown): boolean => handle === db };
}

/** Adapter-edge connection identity for SeatStartupFacts (workspaces-pocg.9 S32). Unknown/non-SQLite facts fail closed. */
export function sqliteConnectionForSeatStartupFacts(facts: SeatStartupFacts): { sharesConnectionWith(handle: unknown): boolean } {
  const db = startupFactsDbs.get(facts);
  return db === undefined ? UNBOUND_STARTUP_FACTS_CONNECTION : boundStartupFactsConnection(db);
}

export class SqliteSeatStartupFacts implements SeatStartupFacts {
  constructor(private readonly db: Database.Database) {
    startupFactsDbs.set(this, db);
  }
  contextPollingCandidates(nodeId?: NodeId): EligibleSession[] {
    const rows = this.db.prepare(`
      SELECT
        n.id as node_id,
        s.id as session_id,
        s.session_name,
        n.runtime,
        s.resume_token,
        n.cwd,
        s.startup_status,
        s.status,
        s.startup_completed_at,
        b.id AS binding_id,
        COALESCE(b.attachment_type, 'tmux') AS binding_attachment_type,
        b.tmux_session AS binding_session,
        ${registeredPaneSql(this.db)} AS binding_pane,
        b.tmux_window AS binding_window,
        b.updated_at AS binding_updated_at,
        (SELECT generation_uuid FROM occupant_tenures t WHERE t.node_id = n.id
          ORDER BY generation_ordinal DESC LIMIT 1) AS generation_uuid,
        (SELECT MAX(seq) FROM events e WHERE e.node_id = n.id
          AND e.type IN ('node.startup_pending', 'node.startup_ready', 'node.startup_failed')) AS startup_event_seq
      FROM nodes n
      JOIN rigs r ON r.id = n.rig_id
      JOIN sessions s ON s.node_id = n.id
        AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
      LEFT JOIN bindings b ON b.node_id = n.id
      WHERE (
          (n.runtime = 'claude-code' AND s.status = 'running')
          OR (n.runtime = 'stub' AND s.status = 'running')
          OR (
            n.runtime = 'codex'
            AND (
              s.resume_token IS NOT NULL
              OR s.startup_status IN ('failed', 'attention_required')
            )
          )
        )
        AND (r.archived_at IS NULL OR s.status = 'running')
        AND COALESCE(b.attachment_type, 'tmux') IN ('tmux', 'hc')
        AND COALESCE(b.tmux_session, s.session_name) IS NOT NULL
        ${nodeId === undefined ? "" : "AND n.id = ?"}
    `).all(...(nodeId === undefined ? [] : [nodeId])) as Array<
      Omit<EligibleSession, "startup_completed_at" | "binding_updated_at"> & {
        startup_completed_at: string | null;
        binding_updated_at: string | null;
      }
    >;
    return rows.map((row) => ({
      ...row,
      startup_completed_at: row.startup_completed_at === null ? null : timeTextOf(row.startup_completed_at),
      binding_updated_at: row.binding_updated_at === null ? null : timeTextOf(row.binding_updated_at),
    }));
  }
  latestSessionNamed(sessionName: string): SessionStartupRow | undefined {
    const latest = new SqliteSessionNameLookup(this.db).latest(sessionName);
    return latest ? this.db.prepare(
      `SELECT s.id, s.node_id, n.rig_id, n.logical_id, n.runtime, s.resume_token, ${registeredPaneSql(this.db)} AS tmux_pane, s.startup_status, s.status,
              (SELECT e.payload FROM events e WHERE e.node_id = s.node_id AND e.type IN ('node.startup_attention_required','node.startup_failed') ORDER BY e.seq DESC LIMIT 1) as latest_error_payload
       FROM sessions s
       JOIN nodes n ON n.id = s.node_id
       LEFT JOIN bindings b ON b.node_id = s.node_id
       WHERE s.id = ?`
    ).get(latest.id) as {
      id: string;
      node_id: NodeId;
      rig_id: RigId;
      logical_id: LogicalId;
      startup_status: string;
      status: string;
      runtime: string | null;
      resume_token: string | null;
      tmux_pane: string | null;
      latest_error_payload: string | null;
    } | undefined : undefined;
  }
}

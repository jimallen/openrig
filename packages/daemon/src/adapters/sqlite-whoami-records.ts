import type Database from "better-sqlite3";
import { hasTerminalAddress } from "./sqlite-binding-pane.js";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import type { SessionName } from "../domain/session-name.js";
import type { SessionNameLookup } from "../domain/session-name-lookup.js";
import type { PodRepository } from "../domain/pod-repository.js";
import { storedTimeOf } from "../domain/time-values.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import type {
  WhoamiBindingRow,
  WhoamiEdgeRow,
  WhoamiNodeRow,
  WhoamiOccupantRow,
  WhoamiRecords,
  WhoamiResumeRow,
} from "../domain/whoami-service.js";

export class SqliteWhoamiRecords implements WhoamiRecords {
  constructor(
    private readonly db: Database.Database,
    collaborators?: {
      sessionNames: SessionNameLookup;
      podRepo: PodRepository;
    },
  ) {
    if (collaborators) {
      if (!sqliteConnectionOf(collaborators.sessionNames).sharesConnectionWith(db)) throw new Error("WhoamiService: sessionNames must share the same db handle");
      if (!sqliteConnectionOf(collaborators.podRepo).sharesConnectionWith(db)) throw new Error("WhoamiService: podRepo must share the same db handle");
    }
  }

  getNodeById(nodeId: NodeId): WhoamiNodeRow | undefined {
    return this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(nodeId) as WhoamiNodeRow | undefined;
  }

  bindingOf(nodeId: NodeId): WhoamiBindingRow | undefined {
    return this.db
      .prepare("SELECT attachment_type, tmux_session, external_session_name FROM bindings WHERE node_id = ?")
      .get(nodeId) as WhoamiBindingRow | undefined;
  }

  listEdgesForRig(rigId: RigId): WhoamiEdgeRow[] {
    return this.db
      .prepare("SELECT source_id, target_id, kind FROM edges WHERE rig_id = ?")
      .all(rigId) as WhoamiEdgeRow[];
  }

  getLatestResumeRow(nodeId: NodeId): WhoamiResumeRow | null {
    try {
      const row = this.db
        .prepare("SELECT resume_token, resume_type, resume_last_probe_status FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1")
        .get(nodeId) as WhoamiResumeRow | undefined;
      return row ?? null;
    } catch {
      return null;
    }
  }

  getCurrentOccupantContext(nodeId: NodeId): WhoamiOccupantRow | undefined {
    const row = this.db.prepare(`
      SELECT s.id as sessionId, s.session_name as sessionName, s.created_at as sessionCreatedAt,
             b.tmux_pane as bindingTmuxPane, b.attachment_type as bindingAttachmentType, ${hasTerminalAddress(this.db) ? "b.terminal_address" : "NULL"} as bindingTerminalAddress, n.handover_at as handoverAt
      FROM nodes n
      LEFT JOIN sessions s ON s.node_id = n.id
        AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
      LEFT JOIN bindings b ON b.node_id = n.id
      WHERE n.id = ?
    `).get(nodeId) as {
      sessionId: string | null;
      sessionName: SessionName | null;
      sessionCreatedAt: string | null;
      bindingTmuxPane: string | null;
      bindingAttachmentType: string | null;
      bindingTerminalAddress: string | null;
      handoverAt: string | null;
    } | undefined;
    if (!row) return undefined;
    return {
      ...row,
      sessionCreatedAt: row.sessionCreatedAt === null ? null : storedTimeOf(row.sessionCreatedAt),
      handoverAt: row.handoverAt === null ? null : storedTimeOf(row.handoverAt),
    };
  }

  getLatestSessionStatus(nodeId: NodeId, sessionName: string): string | undefined {
    const row = this.db
      .prepare("SELECT status FROM sessions WHERE node_id = ? AND session_name = ? ORDER BY id DESC LIMIT 1")
      .get(nodeId, sessionName) as { status: string } | undefined;
    return row?.status;
  }

  getLatestSessionName(nodeId: NodeId): SessionName | null {
    const sess = this.db
      .prepare("SELECT session_name FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1")
      .get(nodeId) as { session_name: SessionName } | undefined;
    return sess?.session_name ?? null;
  }
}

import type Database from "better-sqlite3";
import { hasTerminalAddress } from "./sqlite-binding-pane.js";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import type { LogicalId } from "../domain/logical-id.js";
import type { SessionName } from "../domain/session-name.js";
import type { SessionNameLookup } from "../domain/session-name-lookup.js";
import type { PodRepository } from "../domain/pod-repository.js";
import { storedTimeOf } from "../domain/time-values.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import type {
  WhoamiBinding,
  WhoamiEdge,
  WhoamiNode,
  WhoamiOccupant,
  WhoamiRecords,
  WhoamiResume,
} from "../domain/whoami-service.js";

interface SqlWhoamiNodeRow {
  id: NodeId;
  rig_id: RigId;
  logical_id: LogicalId;
  role: string | null;
  runtime: string | null;
  cwd: string | null;
  pod_id: string | null;
  agent_ref: string | null;
  profile: string | null;
  label: string | null;
  resolved_spec_name: string | null;
  resolved_spec_version: string | null;
}

interface SqlWhoamiBindingRow {
  attachment_type: string | null;
  tmux_session: SessionName | null;
  external_session_name: SessionName | null;
}

interface SqlWhoamiEdgeRow {
  source_id: string;
  target_id: string;
  kind: string;
}

interface SqlWhoamiResumeRow {
  resume_token: string | null;
  resume_type: string | null;
  resume_last_probe_status: string | null;
}

export class SqliteWhoamiRecords implements WhoamiRecords {
  private readonly db: Database.Database;
  constructor(
    db: Database.Database,
    collaborators?: {
      sessionNames: SessionNameLookup;
      podRepo: PodRepository;
    },
  ) {
    this.db = db;
    if (collaborators) {
      if (!sqliteConnectionOf(collaborators.sessionNames).sharesConnectionWith(db)) throw new Error("WhoamiService: sessionNames must share the same db handle");
      if (!sqliteConnectionOf(collaborators.podRepo).sharesConnectionWith(db)) throw new Error("WhoamiService: podRepo must share the same db handle");
    }
  }

  getNodeById(nodeId: NodeId): WhoamiNode | undefined {
    const row = this.db
      .prepare(
        `SELECT id, rig_id, logical_id, role, runtime, cwd, pod_id, agent_ref, profile, label, resolved_spec_name, resolved_spec_version
         FROM nodes WHERE id = ?`,
      )
      .get(nodeId) as SqlWhoamiNodeRow | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      rigId: row.rig_id,
      logicalId: row.logical_id,
      role: row.role,
      runtime: row.runtime,
      cwd: row.cwd,
      podId: row.pod_id,
      agentRef: row.agent_ref,
      profile: row.profile,
      label: row.label,
      resolvedSpecName: row.resolved_spec_name,
      resolvedSpecVersion: row.resolved_spec_version,
    };
  }

  bindingOf(nodeId: NodeId): WhoamiBinding | undefined {
    const row = this.db
      .prepare("SELECT attachment_type, tmux_session, external_session_name FROM bindings WHERE node_id = ?")
      .get(nodeId) as SqlWhoamiBindingRow | undefined;
    if (!row) return undefined;
    return {
      attachmentType: row.attachment_type,
      tmuxSession: row.tmux_session,
      externalSessionName: row.external_session_name,
    };
  }

  listEdgesForRig(rigId: RigId): WhoamiEdge[] {
    const rows = this.db
      .prepare("SELECT source_id, target_id, kind FROM edges WHERE rig_id = ?")
      .all(rigId) as SqlWhoamiEdgeRow[];
    return rows.map((row) => ({
      sourceId: row.source_id,
      targetId: row.target_id,
      kind: row.kind,
    }));
  }

  getLatestResumeRow(nodeId: NodeId): WhoamiResume | null {
    try {
      const row = this.db
        .prepare("SELECT resume_token, resume_type, resume_last_probe_status FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1")
        .get(nodeId) as SqlWhoamiResumeRow | undefined;
      if (!row) return null;
      return {
        resumeToken: row.resume_token,
        resumeType: row.resume_type,
        resumeLastProbeStatus: row.resume_last_probe_status,
      };
    } catch {
      return null;
    }
  }

  getCurrentOccupantContext(nodeId: NodeId): WhoamiOccupant | undefined {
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

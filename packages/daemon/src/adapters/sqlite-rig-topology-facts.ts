// workspaces-pocg.9 (TopologyDb cluster): SQLite adapter for `RigTopologyFacts` (domain/rig-chief-of-staff.ts).
// Translates `rigs`, `nodes`, `edges` (`delegates_to`), and `sessions` rows into typed domain facts at the edge.
import type Database from "better-sqlite3";
import type { LogicalId } from "../domain/logical-id.js";
import type { NodeId } from "../domain/node-id.js";
import type {
  RigChiefOfStaffCandidateNode,
  RigChiefOfStaffTopology,
  RigDelegationEdge,
  RigTopologyFacts,
} from "../domain/rig-chief-of-staff.js";
import type { RigId } from "../domain/rig-id.js";
import type { SessionName } from "../domain/session-name.js";

interface RigHeaderRow {
  name: string;
  archived_at: string | null;
}

interface CandidateNodeRow {
  id: NodeId;
  logical_id: LogicalId;
  role: string | null;
  agent_ref: string | null;
}

interface DelegationEdgeRow {
  source_id: NodeId;
  target_id: NodeId;
}

interface LatestSessionRow {
  session_name: SessionName;
}

export class SqliteRigTopologyFacts implements RigTopologyFacts {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  readRigTopology(rigId: RigId): RigChiefOfStaffTopology | null {
    const rig = this.db
      .prepare("SELECT name, archived_at FROM rigs WHERE id = ?")
      .get(rigId) as RigHeaderRow | undefined;
    if (!rig) return null;

    const nodeRows = this.db
      .prepare("SELECT id, logical_id, role, agent_ref FROM nodes WHERE rig_id = ? ORDER BY logical_id")
      .all(rigId) as CandidateNodeRow[];

    const edgeRows = this.db
      .prepare("SELECT source_id, target_id FROM edges WHERE rig_id = ? AND kind = 'delegates_to'")
      .all(rigId) as DelegationEdgeRow[];

    const nodes: RigChiefOfStaffCandidateNode[] = nodeRows.map((row) => ({
      id: row.id,
      logicalId: row.logical_id,
      role: row.role,
      agentRef: row.agent_ref,
    }));

    const delegatesToEdges: RigDelegationEdge[] = edgeRows.map((row) => ({
      sourceId: row.source_id,
      targetId: row.target_id,
    }));

    return {
      name: rig.name,
      archived: rig.archived_at !== null,
      nodes,
      delegatesToEdges,
    };
  }

  latestSessionNameOfNode(nodeId: NodeId): SessionName | null {
    const row = this.db
      .prepare("SELECT session_name FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
      .get(nodeId) as LatestSessionRow | undefined;
    return row ? row.session_name : null;
  }
}

import type Database from "better-sqlite3";
import { sessionNameNodeIds, renderSessionNameAmbiguity } from "../domain/session-name-lookup.js";
import { SqliteSessionNameLookup } from "./sqlite-session-name-lookup.js";
import type { RigRepository } from "../domain/rig-repository.js";
import type { RigId } from "../domain/rig-id.js";
import type { NodeId } from "../domain/node-id.js";
import type { SessionName } from "../domain/session-name.js";
import type { TranscriptSessionResolution, TranscriptSessions } from "../domain/transcript-sessions.js";

export class SqliteTranscriptSessions implements TranscriptSessions {
  private readonly db: Database.Database;
  private readonly rigs: RigRepository;
  constructor(db: Database.Database, rigs: RigRepository) {
    this.db = db;
    this.rigs = rigs;
  }
  resolve(sessionName: string): TranscriptSessionResolution {
    const lookup = new SqliteSessionNameLookup(this.db);
    const rows = lookup.matches(sessionName);
    const missing = () => ({ error: `Session '${sessionName}' not found. Check session names with: rig ps --nodes`, status: 404 });
    const first = rows[0];
    if (!first) return missing();
    if (sessionNameNodeIds(rows).length > 1) return { error: renderSessionNameAmbiguity(sessionName, rows, lookup.rigFacts(rows)), status: 409 };
    const nodeId = first.nodeId;
    const node = this.db.prepare("SELECT rig_id, runtime FROM nodes WHERE id = ?").get(nodeId) as { rig_id: RigId; runtime: string | null } | undefined;
    const rig = node ? this.rigs.getRig(node.rig_id) : null;
    return node && rig ? { rigName: rig.rig.name, nodeId, runtime: node.runtime } : missing();
  }
  binding(nodeId: NodeId): { attachmentType: string | null; sessionName: SessionName | null } | null {
    const row = this.db.prepare("SELECT attachment_type, tmux_session FROM bindings WHERE node_id = ?").get(nodeId) as
      { attachment_type: string | null; tmux_session: SessionName | null } | undefined;
    return row ? { attachmentType: row.attachment_type, sessionName: row.tmux_session } : null;
  }
}

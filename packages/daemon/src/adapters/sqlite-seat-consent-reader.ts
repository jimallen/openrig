// The consent revision's reads (workspaces-pocg.8 F1): the node row, its session history and its startup context, read as the
// seat-start rules (domain/seat/seat-start-consent.ts) need them. SQL stays here, at the edge.
import type Database from "better-sqlite3";
import type { Node } from "../domain/types.js";
import { consentRevision, type ConsentState, type ConsentStateReader } from "../domain/seat/seat-start-consent.js";
import type { NodeId } from "../domain/node-id.js";

export function sqliteConsentStateReader(db: Database.Database): ConsentStateReader {
  return {
    read(nodeId: NodeId): ConsentState {
      const node = db.prepare("SELECT * FROM nodes WHERE id = ?").get(nodeId);
      const history = db.prepare("SELECT id, status, resume_type, resume_token FROM sessions WHERE node_id = ? ORDER BY id").all(nodeId);
      const context = db.prepare("SELECT runtime, projection_entries_json, resolved_files_json, startup_actions_json FROM node_startup_context WHERE node_id = ?").get(nodeId);
      return { node, history, context };
    },
  };
}

/** A consent version derived from consumed state, never a second owner ledger. */
export function startupRevision(db: Database.Database, node: Node): string {
  return consentRevision(sqliteConsentStateReader(db).read(node.id));
}

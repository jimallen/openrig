import type Database from "better-sqlite3";
import type { SeatRotationStore } from "../domain/seat-attention-reconciler.js";
import type { NodeId } from "../domain/node-id.js";
import type { ClaudeResumeRotation } from "../domain/native-process-lineage.js";
import { CLAUDE_RESUME_ROTATION_COLUMNS, claudeResumeRotation } from "../domain/session-registry.js";

export class SqliteSeatRotationStore implements SeatRotationStore {
  constructor(private readonly db: Database.Database) {}

  storedRotation(nodeId: NodeId, expectedToken: string): ClaudeResumeRotation | null {
    try {
      const row = this.db.prepare(
        `SELECT ${CLAUDE_RESUME_ROTATION_COLUMNS} FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1`,
      ).get(nodeId) as Parameters<typeof claudeResumeRotation>[0];
      return row?.resume_token === expectedToken ? claudeResumeRotation(row) : null;
    } catch {
      return null;
    }
  }

  sharesConnectionWith(handle: unknown): boolean {
    return handle === this.db;
  }

  isConnectionSharedBy(collaborator: { sharesConnectionWith(handle: unknown): boolean }): boolean {
    return collaborator.sharesConnectionWith(this.db);
  }
}

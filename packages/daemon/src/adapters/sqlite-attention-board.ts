import type Database from "better-sqlite3";
import type { AttentionBoard } from "../domain/attention-board.js";
import { archiveWhereClause } from "../domain/rig-repository.js";

export type ComposedAttentionBoard = AttentionBoard & {
  sharesConnectionWith(handle: unknown): boolean;
};

export class SqliteAttentionBoard implements ComposedAttentionBoard {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }
  sharesConnectionWith(handle: unknown): boolean { return handle === this.db; }
  activeRigIds(): string[] {
    return (this.db.prepare(`SELECT id FROM rigs WHERE ${archiveWhereClause("archived_at")}`).all() as Array<{ id: string }>).map((row) => row.id);
  }
  recentBoundWorkflowIds(): string[] {
    return (this.db.prepare("SELECT instance_id FROM workflow_instances WHERE lifecycle_binding_json IS NOT NULL ORDER BY created_at DESC LIMIT 201").all() as Array<{ instance_id: string }>).map((row) => row.instance_id);
  }
  rigName(rigId: string): string | null {
    return (this.db.prepare("SELECT name FROM rigs WHERE id = ?").get(rigId) as { name: string } | undefined)?.name ?? null;
  }
}

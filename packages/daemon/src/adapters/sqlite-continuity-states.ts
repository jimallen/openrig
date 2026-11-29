import type Database from "better-sqlite3";
import type { ContinuityStates } from "../domain/continuity-states.js";
import type { NodeId } from "../domain/node-id.js";

export class SqliteContinuityStates implements ContinuityStates {
  constructor(private readonly db: Database.Database) {}

  statusOf(podId: string, nodeId: NodeId): string | undefined {
    const row = this.db.prepare("SELECT status FROM continuity_state WHERE pod_id = ? AND node_id = ?").get(podId, nodeId) as { status: string } | undefined;
    return row?.status;
  }
}

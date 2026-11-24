// The SeatId a test node stands for, read from its row (workspaces-pocg.10.5.6): rebindAndVerifyPaneIdentity takes the seat it records the pane observation for.
import type Database from "better-sqlite3";
import { seatId, type SeatId } from "../../src/domain/seat/seat.js";
import type { LogicalId } from "../../src/domain/logical-id.js";
import type { RigId } from "../../src/domain/rig-id.js";

export function seatOfNode(db: Database.Database, nodeId: string): SeatId {
  const row = db.prepare("SELECT rig_id, logical_id FROM nodes WHERE id = ?").get(nodeId) as { rig_id: RigId; logical_id: LogicalId } | undefined;
  if (!row) throw new Error(`seatOfNode: no node ${nodeId}`);
  return seatId(row.rig_id, row.logical_id);
}

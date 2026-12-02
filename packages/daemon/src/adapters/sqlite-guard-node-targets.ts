import type Database from "better-sqlite3";
import { registeredPaneSql } from "../domain/binding-pane.js";
import type { NodeId } from "../domain/node-id.js";
import type { GuardTarget } from "../domain/seat-delivery-guard.js";

/** Facts about one recorded node and its HC address, read on the guard's connection. */
export class SqliteGuardNodeTargets {
  constructor(private readonly db: Database.Database) {}

  targetOfNode(id: NodeId): GuardTarget | null {
    return this.db.prepare(`SELECT n.id AS nodeId,
        coalesce(b.tmux_session, replace(n.logical_id,'.','-') || '@' || r.name) AS session,
        ${registeredPaneSql(this.db)} AS pane,
        (SELECT generation_uuid FROM occupant_tenures t WHERE t.node_id=n.id ORDER BY generation_ordinal DESC LIMIT 1) AS occupant
      FROM nodes n JOIN rigs r ON r.id=n.rig_id LEFT JOIN bindings b ON b.node_id=n.id
      WHERE n.id=? AND r.archived_at IS NULL`).get(id) as GuardTarget | undefined ?? null;
  }

  terminalAddressIsUnique(id: NodeId, address: string): boolean {
    const columns = this.db.pragma("table_info(bindings)") as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "terminal_address")) return false;
    const rows = this.db.prepare(`SELECT n.id AS nodeId FROM nodes n JOIN rigs r ON r.id=n.rig_id
      JOIN bindings b ON b.node_id=n.id WHERE r.archived_at IS NULL AND b.attachment_type='hc' AND b.terminal_address = ?`).all(address) as Array<{ nodeId: NodeId }>;
    return rows.length === 1 && rows[0]!.nodeId === id;
  }
}

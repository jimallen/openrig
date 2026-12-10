import type Database from "better-sqlite3";
import { registeredPaneSql } from "./sqlite-binding-pane.js";
import type { NodeId } from "../domain/node-id.js";
import type { GuardTarget } from "../domain/seat-delivery-guard.js";
import type { SessionRecords } from "../domain/session-records.js";
import { composeSeatNameSql } from "./sqlite-seat-name-sql.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

/** Facts about one recorded node and its HC address, read on the guard's connection. */
export class SqliteGuardNodeTargets {
  private readonly db: Database.Database;
  private readonly sessionRecords: Pick<SessionRecords, "currentTenureOf">;
  constructor(db: Database.Database, sessionRecords: Pick<SessionRecords, "currentTenureOf">) {
    this.db = db;
    this.sessionRecords = sessionRecords;
    if (!sqliteConnectionOf(sessionRecords).sharesConnectionWith(db)) throw new Error("SqliteGuardNodeTargets: session records must share the same database connection");
  }

  targetOfNode(id: NodeId): GuardTarget | null {
    const row = this.db.prepare(`SELECT n.id AS nodeId,
        coalesce(b.tmux_session, ${composeSeatNameSql("n.logical_id", "r.name")}) AS session,
        ${registeredPaneSql(this.db)} AS pane
      FROM nodes n JOIN rigs r ON r.id=n.rig_id LEFT JOIN bindings b ON b.node_id=n.id
      WHERE n.id=? AND r.archived_at IS NULL`).get(id) as Omit<GuardTarget, "occupant"> | undefined;
    return row ? { ...row, occupant: this.sessionRecords.currentTenureOf(id)?.generationUuid ?? null } : null;
  }

  terminalAddressIsUnique(id: NodeId, address: string): boolean {
    const columns = this.db.pragma("table_info(bindings)") as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "terminal_address")) return false;
    const rows = this.db.prepare(`SELECT n.id AS nodeId FROM nodes n JOIN rigs r ON r.id=n.rig_id
      JOIN bindings b ON b.node_id=n.id WHERE r.archived_at IS NULL AND b.attachment_type='hc' AND b.terminal_address = ?`).all(address) as Array<{ nodeId: NodeId }>;
    return rows.length === 1 && rows[0]!.nodeId === id;
  }
}

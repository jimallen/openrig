import type Database from "better-sqlite3";
import { field, type TelemetryBounds, type TelemetryHistoryFacts, type QueueTransitionTelemetry, type Row } from "../domain/finite-telemetry.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

const eventFields = [field("rig_id", "rigId"), field("node_id", "nodeId"), field("type", "type", 128), field("created_at", "originalTimestamp", 128)].join(",");
const tenureFields = [field("node_id", "nodeId"), field("generation_uuid", "generationUuid"), field("kind", "kind", 128),
    field("native_session_id_at_boot", "nativeSessionIdAtBoot"), field("boot_at", "originalTimestamp", 128)].join(",");
// Export the exact statements for query-plan controls. No payload, note, body,
// current-owner join, or history window function enters this projection.
export const TELEMETRY_PAGE_SQL = {
    events: `SELECT CAST(seq AS TEXT) AS _id, ${eventFields} FROM events WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?`,
    tenures: `SELECT CAST(generation_ordinal AS TEXT) AS _id, ${tenureFields} FROM occupant_tenures WHERE node_id = ? AND generation_ordinal < ? AND generation_ordinal <= ? ORDER BY generation_ordinal DESC LIMIT ?`,
};

function bounds(db: Database.Database, table: string, key: string, nodeId?: string): TelemetryBounds {
    const where = nodeId === undefined ? "" : "WHERE node_id = ?";
    const args = nodeId === undefined ? [] : [nodeId, nodeId];
    // Separate indexed min/max seeks: a combined MIN/MAX aggregate can scan all rows.
    return db.prepare(`SELECT
    (SELECT CAST(${key} AS TEXT) FROM ${table} ${where} ORDER BY ${key} LIMIT 1) AS low,
    COALESCE((SELECT CAST(${key} AS TEXT) FROM ${table} ${where} ORDER BY ${key} DESC LIMIT 1), '0') AS high`).get(...args) as TelemetryBounds;
}

export class SqliteTelemetryHistoryFacts implements TelemetryHistoryFacts {
  private readonly db: Database.Database;
  readonly queueTransitions: QueueTransitionTelemetry | undefined;
  constructor(db: Database.Database, queue?: QueueTransitionTelemetry) {
    this.db = db;
    if (queue !== undefined && !sqliteConnectionOf(queue).sharesConnectionWith(this.db)) {
      throw new Error("telemetry_queue_source_unavailable");
    }
    this.queueTransitions = queue;
  }
  inSnapshot<T>(read: () => T): T { return this.db.transaction(read)(); }
  bounds(stream: "events" | "tenures", nodeId?: string): TelemetryBounds {
    return stream === "events" ? bounds(this.db, "events", "seq") : bounds(this.db, "occupant_tenures", "generation_ordinal", nodeId);
  }
  eventPage(after: bigint, through: bigint, limit: number): Row[] { return this.db.prepare(TELEMETRY_PAGE_SQL.events).all(after, through, limit) as Row[]; }
  tenurePage(nodeId: string, after: bigint, through: bigint, limit: number, previous: boolean): Row[] {
    const query = previous ? TELEMETRY_PAGE_SQL.tenures : TELEMETRY_PAGE_SQL.tenures.replace("generation_ordinal < ? AND ", "");
    return this.db.prepare(query).all(...(previous ? [nodeId, after, through, limit] : [nodeId, through, limit])) as Row[];
  }
}

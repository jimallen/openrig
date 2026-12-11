import type Database from "better-sqlite3";
import { field, type QueueTransitionTelemetry, type Row, type TelemetryBounds } from "../domain/finite-telemetry.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";

// Column names and caps are source-owned, never request SQL. The CASE prevents oversized legacy metadata from being materialized, not just from being sent.
const transitionFields = [field("qitem_id", "qitemId"), field("ts", "originalTimestamp", 128), field("state", "state", 128),
    field("actor_session", "actorSession", 512), field("identity_provenance", "identityProvenance", 128),
    field("closure_reason", "closureReason", 128), field("closure_target", "closureTarget", 512)].join(",");

/** The exact statements the finite telemetry page reads for the queue-transitions stream, exported for the query-plan controls. */
export const QUEUE_TRANSITION_TELEMETRY_SQL: { readonly active: string; readonly archive: string } = {
    active: `SELECT CAST(transition_id AS TEXT) AS _id, ${transitionFields} FROM queue_transitions WHERE transition_id > ? AND transition_id <= ? ORDER BY transition_id LIMIT ?`,
    archive: `SELECT CAST(transition_id AS TEXT) AS _id, ${transitionFields} FROM queue_transitions_archive WHERE transition_id > ? AND transition_id <= ? ORDER BY transition_id LIMIT ?`,
} as const;

const TABLE = { active: "queue_transitions", archive: "queue_transitions_archive" } as const;

/** SQLite adapter for the queue-transitions telemetry stream (the live log and its archive). SQL moved verbatim from finite-telemetry.ts. */
export class SqliteQueueTransitionTelemetry implements QueueTransitionTelemetry {
    private readonly db: Database.Database;
    constructor(db: Database.Database) {
        this.db = db;
        bindSqliteConnection(this, db);
    }

    bounds(table: "active" | "archive"): TelemetryBounds {
        const name = TABLE[table];
        // Separate indexed min/max seeks: a combined MIN/MAX aggregate can scan all rows.
        return this.db.prepare(`SELECT
    (SELECT CAST(transition_id AS TEXT) FROM ${name}  ORDER BY transition_id LIMIT 1) AS low,
    COALESCE((SELECT CAST(transition_id AS TEXT) FROM ${name}  ORDER BY transition_id DESC LIMIT 1), '0') AS high`).get() as TelemetryBounds;
    }

    page(table: "active" | "archive", after: bigint, through: bigint, limit: number): Row[] {
        return this.db.prepare(QUEUE_TRANSITION_TELEMETRY_SQL[table]).all(after, through, limit) as Row[];
    }
}

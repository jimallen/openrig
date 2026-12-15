import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";
import { RAW_PERSONA_DIGEST_PREFIX, type PersonaLaunchWriter } from "../domain/persona-release-drift.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";
import { SqliteNumericUnavailableError } from "./sqlite-safe-integer.js";

export class SqlitePersonaLaunchWriter implements PersonaLaunchWriter {
  private readonly db: Database.Database;
  private readonly nonce: () => string;
  constructor(db: Database.Database, nonce: () => string = () => randomBytes(16).toString("hex")) {
    this.db = db;
    this.nonce = nonce;
    bindSqliteConnection(this, db);
  }

  bindOccupant(node: NodeId, sessionId: string, bind: () => void): void {
    this.db.transaction(() => {
      bind();
      try { this.beginOccupant(node, sessionId); }
      catch (error) { console.error(`[openrig] persona launch identity unavailable: ${error instanceof Error ? error.message : String(error)}`); }
    })();
  }

  /** Called inside the transaction that makes the new occupant current. */
  beginOccupant(node: NodeId, sessionId: string): string {
    const unsafeEvent = this.db.prepare(`
      SELECT 1 FROM events WHERE node_id = ?
        AND type IN ('seat.restart_in_place_started', 'seat.handover_started')
        AND (typeof(seq) != 'integer' OR seq > ? OR seq < ?)
      LIMIT 1
    `).get(node, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER);
    if (unsafeEvent !== undefined) throw new SqliteNumericUnavailableError("events.seq");
    const nonce = this.nonce();
    const result = this.db.prepare(`UPDATE bindings SET launch_nonce = ?, persona_session_id = ?, covered_started_seq = (
      SELECT COALESCE(MAX(seq), 0) FROM events WHERE node_id = ?
        AND type IN ('seat.restart_in_place_started', 'seat.handover_started')
    ) WHERE node_id = ?`).run(nonce, sessionId, node, node);
    if (result.changes !== 1) throw new Error("cannot bind persona identity without an occupant binding");
    return nonce;
  }

  nonceForSession(node: NodeId, sessionId: string): string | null {
    // Match the newest inserted registration, not a possibly skewed timestamp.
    const row = this.db.prepare(`SELECT launch_nonce FROM bindings WHERE node_id = ? AND persona_session_id = ?
      AND persona_session_id = (SELECT id FROM sessions WHERE node_id = ? ORDER BY rowid DESC LIMIT 1)`)
      .get(node, sessionId, node) as { launch_nonce: string | null } | undefined;
    return row?.launch_nonce ?? null;
  }

  /** Failure leaves the newly minted identity with no record, so reads remain unknown. */
  recordDelivered(node: NodeId, nonce: string, evidence: { occupantGeneration: string; roleRealpath: string; releaseId: string; relativePath: string; digest: string }): void {
    try {
      this.db.prepare(`INSERT INTO persona_launch_provenance
        (launch_nonce, node_id, occupant_generation, role_realpath, release_id, relative_path, digest) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(nonce, node, evidence.occupantGeneration, evidence.roleRealpath, evidence.releaseId, evidence.relativePath, RAW_PERSONA_DIGEST_PREFIX + evidence.digest);
    } catch (error) {
      console.error(`[openrig] persona provenance unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

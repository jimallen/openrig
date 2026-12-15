import type Database from "better-sqlite3";
import type { SessionRecords } from "../domain/session-records.js";
import type { NodeId } from "../domain/node-id.js";
import { RAW_PERSONA_DIGEST_PREFIX, agentsReleaseIdOf, personaDigestOf, type LaunchedPersona, type LaunchedPersonaPort } from "../domain/persona-release-drift.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

/** Reads the launch record only through the binding that made its occupant current. */
export class SqliteLaunchedPersona implements LaunchedPersonaPort {
  private readonly db: Database.Database;
  private readonly sessionRecords: Pick<SessionRecords, "currentTenureOf">;
  constructor(db: Database.Database, sessionRecords: Pick<SessionRecords, "currentTenureOf">) {
    this.db = db;
    this.sessionRecords = sessionRecords;
    if (!sqliteConnectionOf(sessionRecords).sharesConnectionWith(db)) throw new Error("SqliteLaunchedPersona: sessionRecords must share the same db handle");
  }

  launchedPersonaOf(node: NodeId): LaunchedPersona {
    // The session ledger and provenance are read in one SQLite snapshot.
    return this.db.transaction(() => this.readSnapshot(node))();
  }

  private readSnapshot(node: NodeId): LaunchedPersona {
    const unsafeStartEvent = this.db.prepare(`
      SELECT 1 FROM events WHERE node_id = ?
        AND type IN ('seat.restart_in_place_started', 'seat.handover_started')
        AND (typeof(seq) != 'integer' OR seq > ? OR seq < ?)
      LIMIT 1
    `).get(node, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER);
    if (unsafeStartEvent !== undefined) return { kind: "unknown", reason: "stored_numeric_unavailable" };
    // sessions is a rowid table; insertion order remains truthful across wall-clock changes.
    const row = this.db.prepare(`
      SELECT b.covered_started_seq AS covered, p.release_id, p.relative_path, p.digest, p.occupant_generation,
        (SELECT COALESCE(MAX(e.seq), 0) FROM events e WHERE e.node_id = b.node_id
          AND e.type IN ('seat.restart_in_place_started', 'seat.handover_started')) AS started
      FROM bindings b JOIN persona_launch_provenance p
        ON p.launch_nonce = b.launch_nonce AND p.node_id = b.node_id
      JOIN sessions s ON s.id = b.persona_session_id AND s.node_id = b.node_id
        AND s.id = (SELECT id FROM sessions WHERE node_id = b.node_id ORDER BY rowid DESC LIMIT 1)
      WHERE b.node_id = ?
    `).get(node) as { covered: unknown; started: unknown; release_id: string; relative_path: string; digest: string; occupant_generation: string } | undefined;
    if (!row || row.covered === null) return { kind: "unknown", reason: "launch provenance unavailable or superseded" };
    if (typeof row.covered !== "number" || !Number.isSafeInteger(row.covered) || typeof row.started !== "number" || !Number.isSafeInteger(row.started)) {
      return { kind: "unknown", reason: "stored_numeric_unavailable" };
    }
    if (row.started > row.covered || this.sessionRecords.currentTenureOf(node)?.generationUuid !== row.occupant_generation) return { kind: "unknown", reason: "launch provenance unavailable or superseded" };
    const releaseId = agentsReleaseIdOf(row.release_id);
    const digest = row.digest.startsWith(RAW_PERSONA_DIGEST_PREFIX) ? personaDigestOf(row.digest.slice(RAW_PERSONA_DIGEST_PREFIX.length)) : null;
    if (!releaseId || !digest || !row.relative_path) return { kind: "unknown", reason: "launch provenance malformed" };
    return { kind: "known", releaseId, relativePath: row.relative_path, digest };
  }
}

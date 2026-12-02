import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";
import { agentsReleaseIdOf, personaDigestOf, type LaunchedPersona, type LaunchedPersonaPort } from "../domain/persona-release-drift.js";

/** Reads the launch record only through the binding that made its occupant current. */
export class SqliteLaunchedPersona implements LaunchedPersonaPort {
  constructor(private readonly db: Database.Database) {}

  launchedPersonaOf(node: NodeId): LaunchedPersona {
    // sessions is a rowid table; insertion order remains truthful across wall-clock changes.
    const row = this.db.prepare(`
      SELECT b.covered_started_seq AS covered, p.release_id, p.relative_path, p.digest,
        (SELECT COALESCE(MAX(e.seq), 0) FROM events e WHERE e.node_id = b.node_id
          AND e.type IN ('seat.restart_in_place_started', 'seat.handover_started')) AS started
      FROM bindings b JOIN persona_launch_provenance p
        ON p.launch_nonce = b.launch_nonce AND p.node_id = b.node_id
      JOIN sessions s ON s.id = b.persona_session_id AND s.node_id = b.node_id
        AND s.id = (SELECT id FROM sessions WHERE node_id = b.node_id ORDER BY rowid DESC LIMIT 1)
      JOIN occupant_tenures t ON t.node_id = b.node_id AND t.generation_uuid = p.occupant_generation
        AND t.generation_ordinal = (SELECT MAX(generation_ordinal) FROM occupant_tenures WHERE node_id = b.node_id)
      WHERE b.node_id = ?
    `).get(node) as { covered: number | null; started: number; release_id: string; relative_path: string; digest: string } | undefined;
    if (!row || row.covered === null || row.started > row.covered) return { kind: "unknown", reason: "launch provenance unavailable or superseded" };
    const releaseId = agentsReleaseIdOf(row.release_id);
    const digest = personaDigestOf(row.digest);
    if (!releaseId || !digest || !row.relative_path) return { kind: "unknown", reason: "launch provenance malformed" };
    return { kind: "known", releaseId, relativePath: row.relative_path, digest };
  }
}

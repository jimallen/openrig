// Test fixture (workspaces-pocg.10.5.5): the SeatIdentityStore lost its write SQL when the last production writer moved to the SeatWriter port, so
// a test that needs a stored verdict, including one for a node row that does not exist or in a table-less fixture it creates itself, seeds the
// row here. It is a fixture, not a second writer: it is never imported by src, and a test of what production WRITES goes through the port.
import type Database from "better-sqlite3";
import { SqliteSeatIdentityVerdicts as SeatIdentityStore } from "../../src/adapters/sqlite-seat-identity-verdicts.js";
import type { SeatIdentityVerdict } from "../../src/domain/types.js";

export class SeededSeatIdentityStore extends SeatIdentityStore {
  constructor(private readonly handle: Database.Database) {
    super(handle);
  }

  /** Upsert one node's verdict, last writer wins per node (what the store's own write did before its removal). */
  upsert(v: SeatIdentityVerdict): void {
    this.handle.prepare(`
      INSERT INTO seat_identity_verdicts
        (node_id, verdict, evidence_source, reason, registered_pane, observed_pid, observed_command, matched_layer, session_name, observed_at)
      VALUES (@node_id, @verdict, @evidence_source, @reason, @registered_pane, @observed_pid, @observed_command, @matched_layer, @session_name, @observed_at)
      ON CONFLICT(node_id) DO UPDATE SET
        verdict = excluded.verdict, evidence_source = excluded.evidence_source, reason = excluded.reason,
        registered_pane = excluded.registered_pane, observed_pid = excluded.observed_pid, observed_command = excluded.observed_command,
        matched_layer = excluded.matched_layer, session_name = excluded.session_name, observed_at = excluded.observed_at
    `).run({
      node_id: v.nodeId,
      verdict: v.verdict,
      evidence_source: v.evidenceSource,
      reason: v.reason,
      registered_pane: v.evidence.registeredPane,
      observed_pid: v.evidence.observedPid,
      observed_command: v.evidence.observedCommand,
      matched_layer: v.evidence.matchedLayer,
      session_name: v.sessionName,
      observed_at: v.observedAt,
    });
  }
}

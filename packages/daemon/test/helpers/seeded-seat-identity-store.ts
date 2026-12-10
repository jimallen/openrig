// Test fixture (workspaces-pocg.10.5.5, updated pocg.10.30): seeds seat_identity_verdicts rows for tests
// that need a pre-stored verdict (including orphan rows or partial-schema fixtures), and delegates reads to
// SqliteSeatReader (SeatReader is the sole production reader). Never imported by src.
import type Database from "better-sqlite3";
import { bindSqliteConnection } from "../../src/adapters/sqlite-connection-identity.js";
import { SqliteSeatReader } from "../../src/adapters/sqlite-seat-reader.js";
import type { NodeId } from "../../src/domain/node-id.js";
import type { SeatIdentity } from "../../src/domain/seat/seat.js";
import type { SeatIdentityReader } from "../../src/domain/seat/seat-reader.js";
import type { SeatIdentityVerdict } from "../../src/domain/seat/seat-identity-verdict.js";

export class SeededSeatIdentityStore implements SeatIdentityReader {
  private readonly handle: Database.Database;
  private readonly reader: SqliteSeatReader;

  constructor(handle: Database.Database) {
    this.handle = handle;
    this.reader = new SqliteSeatReader(handle);
    bindSqliteConnection(this, handle);
  }

  identityForNode(nodeId: NodeId): SeatIdentity | null {
    return this.reader.identityForNode(nodeId);
  }

  /** Test-fixture convenience alias delegating to SqliteSeatReader.identityForNode. */
  getForNode(nodeId: NodeId): SeatIdentity | null {
    return this.reader.identityForNode(nodeId);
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

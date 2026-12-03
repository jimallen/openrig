import type Database from "better-sqlite3";
import type { SeatIdentityVerdicts } from "../domain/seat-identity-store.js";
import type { SeatIdentityVerdict } from "../domain/types.js";
import type { RigId } from "../domain/rig-id.js";
import type { NodeId } from "../domain/node-id.js";
import type { SessionName } from "../domain/session-name.js";
import { storedInstantOf } from "../domain/time-values.js";

interface VerdictRow {
  node_id: NodeId;
  verdict: string;
  evidence_source: string | null;
  reason: string | null;
  registered_pane: string | null;
  observed_pid: number | null;
  observed_command: string | null;
  matched_layer: number | null;
  session_name: SessionName | null;
  observed_at: string;
}

/** The verdict a row holds, or null when its observed_at has no reading as a moment (workspaces-pocg.15): a verdict whose time is unknown
 *  cannot be gated to an occupant, so it is no verdict, the store's fail-open (never down-ranks). */
function rowToVerdict(row: VerdictRow): SeatIdentityVerdict | null {
  const observedAt = storedInstantOf(row.observed_at);
  if (observedAt === null) return null;
  return {
    nodeId: row.node_id,
    verdict: row.verdict as SeatIdentityVerdict["verdict"],
    evidenceSource: row.evidence_source as SeatIdentityVerdict["evidenceSource"],
    reason: row.reason as SeatIdentityVerdict["reason"],
    evidence: {
      registeredPane: row.registered_pane,
      observedPid: row.observed_pid,
      observedCommand: row.observed_command,
      matchedLayer: row.matched_layer,
    },
    sessionName: row.session_name,
    observedAt,
  };
}

/**
 * OPR.0.4.3.19 — explicit, durable store for the per-node liveness identity
 * verdict (migration 046 `seat_identity_verdicts`). READ side only: every write
 * goes through the SeatWriter port (SqliteSeatWriter, workspaces-pocg.10.5.5);
 * node-inventory reads. Kept as a thin, stateless wrapper over the table so
 * the liveness truth lives in the DB, never in transient in-memory state
 * (dev-guard plan-review caveat).
 *
 * Reads are DEFENSIVE: fixtures that bypass the canonical migration list (no
 * `seat_identity_verdicts` table) get an empty map/undefined rather than a
 * crash — the projection degrades to "no verdict" (never down-ranks), matching
 * the fail-open-on-unknown contract.
 */
export class SqliteSeatIdentityVerdicts implements SeatIdentityVerdicts {
  constructor(private readonly db: Database.Database) {}
  sharesConnectionWith(handle: unknown): boolean { return handle === this.db; }

  /** Read all verdicts for the nodes of a rig, keyed by node_id. Defensive. */
  getForRig(rigId: RigId): Map<string, SeatIdentityVerdict> {
    const out = new Map<string, SeatIdentityVerdict>();
    try {
      const rows = this.db.prepare(`
        SELECT v.* FROM seat_identity_verdicts v
        JOIN nodes n ON n.id = v.node_id
        WHERE n.rig_id = ?
      `).all(rigId) as VerdictRow[];
      for (const row of rows) {
        const verdict = rowToVerdict(row);
        if (verdict) out.set(row.node_id, verdict);
      }
    } catch {
      // Table absent (partial fixture) — degrade to no verdicts.
    }
    return out;
  }

  /**
   * FS-1 W1.2 — all rigs' verdicts in ONE query, keyed rigId → (nodeId →
   * verdict). Same JOIN + `rowToVerdict` as `getForRig`, minus the per-rig
   * WHERE — so a per-rig `getForAllRigs().get(rigId)` is equivalent to
   * `getForRig(rigId)` (empty map when a rig has no verdicts). Defensive.
   */
  getForAllRigs(): Map<string, Map<string, SeatIdentityVerdict>> {
    const out = new Map<string, Map<string, SeatIdentityVerdict>>();
    try {
      const rows = this.db.prepare(`
        SELECT v.*, n.rig_id as owning_rig_id FROM seat_identity_verdicts v
        JOIN nodes n ON n.id = v.node_id
      `).all() as Array<VerdictRow & { owning_rig_id: string }>;
      for (const row of rows) {
        let m = out.get(row.owning_rig_id);
        if (!m) { m = new Map<string, SeatIdentityVerdict>(); out.set(row.owning_rig_id, m); }
        const verdict = rowToVerdict(row);
        if (verdict) m.set(row.node_id, verdict);
      }
    } catch {
      // Table absent (partial fixture) — degrade to no verdicts.
    }
    return out;
  }

  /** Read a single node's verdict, or null. Defensive. */
  getForNode(nodeId: NodeId): SeatIdentityVerdict | null {
    try {
      const row = this.db.prepare(
        "SELECT * FROM seat_identity_verdicts WHERE node_id = ?",
      ).get(nodeId) as VerdictRow | undefined;
      return row ? rowToVerdict(row) : null;
    } catch {
      return null;
    }
  }
}

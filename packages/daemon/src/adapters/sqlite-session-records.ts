// The SQLite adapter of SessionRecords (workspaces-pocg.9 U12c, slice 1). It owns the ownership question's SQL (moved verbatim from session-owner.ts) and
// hands the four writes to the SessionRegistry that still writes the session and binding rows on the SAME connection; the registry's other methods move
// behind this adapter in the later U12c slices, as the rig repository stays the writer of its rows behind SqliteRigRecords. The writes carry no
// transaction of their own, so an adapter composing a cross-aggregate write runs them inside its own `db.transaction`.
import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";
import type { OwnerLookup, SessionOwner, SessionRecords } from "../domain/session-records.js";
import type { SessionRegistry, StatusTransitionResult } from "../domain/session-registry.js";
import { INACTIVE_SESSION_STATUSES, sqlStatusList } from "../domain/session-status.js";

export class SqliteSessionRecords implements SessionRecords {
  constructor(private readonly db: Database.Database, private readonly registry: SessionRegistry) {
    if (registry.db !== db) throw new Error("SqliteSessionRecords: the session registry must share the adapter's db handle");
  }

  ownerOtherThan(sessionName: string, seat: NodeId, opts?: OwnerLookup): SessionOwner | null {
    const live = opts?.ignoreArchived ? " AND r.archived_at IS NULL" : "";
    const released = opts?.countReleased ? " OR (s.status = 'detached' AND s.origin = 'claimed')" : "";
    const excluded = [seat, ...(opts?.excludeNodeIds ?? [])];
    const notExcluded = `n.id NOT IN (${excluded.map(() => "?").join(", ")})`;
    const bindingOwner = this.db.prepare(`
      SELECT n.id AS node_id, n.logical_id, r.name AS rig_name, r.id AS rig_id
      FROM bindings b
      JOIN nodes n ON n.id = b.node_id
      JOIN rigs r ON r.id = n.rig_id
      WHERE b.tmux_session = ? AND ${notExcluded}${live}
      LIMIT 1
    `).get(sessionName, ...excluded) as SessionOwner | undefined;
    if (bindingOwner) return bindingOwner;

    return this.db.prepare(`
      SELECT n.id AS node_id, n.logical_id, r.name AS rig_name, r.id AS rig_id
      FROM sessions s
      JOIN nodes n ON n.id = s.node_id
      JOIN rigs r ON r.id = n.rig_id
      WHERE s.session_name = ? AND ${notExcluded} AND (s.status NOT IN (${sqlStatusList(INACTIVE_SESSION_STATUSES)})${released})${live}
      LIMIT 1
    `).get(sessionName, ...excluded) as SessionOwner | undefined ?? null;
  }

  markDetached(sessionId: string): StatusTransitionResult {
    return this.registry.markDetached(sessionId);
  }

  markSuperseded(sessionId: string): StatusTransitionResult {
    return this.registry.markSuperseded(sessionId);
  }

  supersedeLiveSessions(seat: NodeId): string[] {
    return this.registry.supersedeLiveSessions(seat);
  }

  clearBinding(seat: NodeId): void {
    this.registry.clearBinding(seat);
  }

  /** TRANSITIONAL (see SessionRecords.sharesConnectionWith). */
  sharesConnectionWith(handle: object): boolean {
    return handle === this.db;
  }
}

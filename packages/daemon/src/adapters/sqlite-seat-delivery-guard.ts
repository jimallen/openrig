import { systemClock } from "./system-clock.js";
import type { Clock } from "../domain/time-values.js";
import type Database from "better-sqlite3";
import { registeredPaneSql } from "./sqlite-binding-pane.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";
import type { NodeId } from "../domain/node-id.js";
import type { SeatNameResolution } from "../domain/seat-name-resolution.js";
import type { Instant } from "../domain/time-values.js";
import { NodeDeliveryLeaseScope } from "./node-delivery-lease-scope.js";
import {
  SeatDeliveryGuard,
  selectGuardTarget,
  type DeliveryLeaseScope,
  type GuardPreference,
  type GuardTarget,
  type GuardTargetCandidate,
  type SeatDeliveryGuardStorage,
} from "../domain/seat-delivery-guard.js";

export class SqliteSeatDeliveryGuardStorage implements SeatDeliveryGuardStorage {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
  }

  recoverActivation(effectiveAt: Instant): void {
    this.db.transaction(() => {
      this.db.prepare("UPDATE seat_delivery_guards SET effective = desired WHERE effective != desired").run();
      this.db.prepare("UPDATE seat_delivery_guard_changes SET effective_at = ? WHERE effective_at IS NULL")
        .run(effectiveAt);
    })();
  }

  preference(nodeId: NodeId): GuardPreference {
    const row = this.db.prepare("SELECT desired, effective FROM seat_delivery_guards WHERE node_id = ?")
      .get(nodeId) as { desired: number; effective: number } | undefined;
    return { nodeId, desired: !!row?.desired, effective: !!row?.effective, pending: row !== undefined && row.desired !== row.effective };
  }

  recordPreferenceChange(nodeId: NodeId, enabled: boolean, actor: string, reason: string, at: Instant): number | bigint {
    return this.db.transaction(() => {
      const old = this.preference(nodeId);
      this.db.prepare(`INSERT INTO seat_delivery_guards(node_id, desired, effective, actor, reason, changed_at)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(node_id) DO UPDATE SET
        desired=excluded.desired, actor=excluded.actor, reason=excluded.reason, changed_at=excluded.changed_at`)
        .run(nodeId, Number(enabled), Number(old.effective), actor, reason, at);
      const id = this.db.prepare(`INSERT INTO seat_delivery_guard_changes(node_id, desired, previous_desired, previous_effective, actor, reason, requested_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(nodeId, Number(enabled), Number(old.desired), Number(old.effective), actor, reason, at).lastInsertRowid;
      if ((typeof id === "number" && !Number.isSafeInteger(id)) ||
          (typeof id === "bigint" && (id > BigInt(Number.MAX_SAFE_INTEGER) || id < BigInt(Number.MIN_SAFE_INTEGER)))) {
        throw new SeatDeliveryGuardNumericUnavailableError();
      }
      return id;
    })();
  }

  activatePreferenceChange(nodeId: NodeId, enabled: boolean, changeId: number | bigint, effectiveAt: Instant): void {
    if ((typeof changeId === "number" && !Number.isSafeInteger(changeId)) ||
        (typeof changeId === "bigint" && (changeId > BigInt(Number.MAX_SAFE_INTEGER) || changeId < BigInt(Number.MIN_SAFE_INTEGER)))) {
      throw new SeatDeliveryGuardNumericUnavailableError();
    }
    this.db.transaction(() => {
      // Later requests are serialized too. Apply each accepted transition, in order.
      this.db.prepare("UPDATE seat_delivery_guards SET effective = ? WHERE node_id = ?").run(Number(enabled), nodeId);
      this.db.prepare("UPDATE seat_delivery_guard_changes SET effective_at = ? WHERE id = ?")
        .run(effectiveAt, changeId);
    })();
  }
}

export class SeatDeliveryGuardNumericUnavailableError extends Error {
  readonly code = "stored_numeric_unavailable";
  constructor() {
    super("stored_numeric_unavailable: seat delivery guard change id");
    this.name = "SeatDeliveryGuardNumericUnavailableError";
  }
}

export function composeSeatDeliveryGuard(
  db: Database.Database,
  resolve: (target: string) => GuardTarget | null,
  resolveNode?: (id: NodeId) => GuardTarget | null,
  uniqueTerminal?: (id: NodeId, address: string) => boolean,
  leaseScope: DeliveryLeaseScope = new NodeDeliveryLeaseScope(),
  clock: Clock = systemClock,
): SeatDeliveryGuard {
  return new SeatDeliveryGuard(
    new SqliteSeatDeliveryGuardStorage(db),
    resolve,
    leaseScope,
    clock,
    resolveNode,
    uniqueTerminal,
  );
}

/** Current binding, never a latest historical session-name guess. Unbound seats
 * resolve by node/canonical address for preferences and lifecycle preflight.
 *
 * #174: an archived rig can keep a binding to the same session name as a live
 * seat, so unarchived matches win; archived ones count only when nothing else
 * matches, and then exactly one match is required.
 *
 * Fork note (identity-era regression, observed 2026-09-30): same-name relaunches
 * leave stale rows behind — a stopped rig kept its binding, and clause-5 catches
 * every old unbound node of the same name. The strict ambiguity refusal must not
 * change for pane-duplicates or same-rig collisions (see #141 tests); among
 * unarchived rows, when a SESSION NAME or pane matches bound rows across
 * DIFFERENT rigs (history stacking), resolve to the binding whose session is
 * running — never to the dead row. */
export function resolveGuardTarget(db: Database.Database, name: string, resolved?: SeatNameResolution): GuardTarget | null {
  // An hc seat has no pane (migration 121 clears `tmux_pane`): its terminal address stands in as the pane, so the lease
  // still names exactly one terminal and a seat relaunched under a new address is a changed target, as a recycled pane is.
  const rows = db.prepare(`SELECT n.id AS nodeId, n.rig_id AS rigId, n.logical_id AS logicalId,
      coalesce(b.tmux_session, replace(n.logical_id,'.','-') || '@' || r.name) AS session,
      ${registeredPaneSql(db)} AS pane,
      s.id AS liveSessionId,
      (SELECT generation_uuid FROM occupant_tenures t WHERE t.node_id=n.id ORDER BY generation_ordinal DESC LIMIT 1) AS occupant,
      r.archived_at AS archivedAt
    FROM nodes n JOIN rigs r ON r.id=n.rig_id LEFT JOIN bindings b ON b.node_id=n.id
    LEFT JOIN sessions s ON s.node_id=n.id AND s.status='running'
    WHERE n.id=? OR b.tmux_session=? OR ${registeredPaneSql(db)}=? OR n.logical_id=?
      OR (b.tmux_session IS NULL AND replace(n.logical_id,'.','-') || '@' || r.name=?) OR n.id=?
    ORDER BY (CASE WHEN b.tmux_session = ? AND s.id IS NOT NULL THEN 0 ELSE 1 END),
             (b.tmux_session IS NOT NULL) DESC, r.created_at DESC`)
    .all(name, name, name, name, name, resolved?.kind === "unique" ? resolved.nodeId : null, name) as GuardTargetCandidate[];
  return selectGuardTarget(rows, name, resolved);
}

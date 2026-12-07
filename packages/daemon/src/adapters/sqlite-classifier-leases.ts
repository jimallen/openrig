import type Database from "better-sqlite3";
import type { EventBus } from "../domain/event-bus.js";
import type { PersistedEvent, RigEvent } from "../domain/types.js";
import type { ClassifierLeases, NewClassifierLease } from "../domain/classification-ports.js";
import type { ClassifierLease, LeaseState } from "../domain/classifier-lease-manager.js";
import { storedTimeOf, type Instant } from "../domain/time-values.js";

// workspaces-pocg.9 U5: the SQLite side of the ClassifierLeases port (domain/classification-ports.ts), the classifier_leases table (at most one
// `active` row: the partial unique index idx_classifier_leases_active_singleton). Each lifecycle write composes the event bus's
// persistWithinTransaction in its own transaction on the same connection, so the lease change and its event commit together; the domain notifies after.

interface ClassifierLeaseRow {
  lease_id: string;
  classifier_session: string;
  acquired_at: string;
  expires_at: string;
  last_heartbeat: string;
  state: string;
  reclaimed_by_session: string | null;
  reclaim_reason: string | null;
}

export class SqliteClassifierLeases implements ClassifierLeases {
  constructor(
    private readonly db: Database.Database,
    private readonly eventBus: EventBus,
  ) {}

  findActive(): ClassifierLease | null {
    const row = this.db
      .prepare(`SELECT * FROM classifier_leases WHERE state = 'active' LIMIT 1`)
      .get() as ClassifierLeaseRow | undefined;
    return row ? toLease(row) : null;
  }

  findById(leaseId: string): ClassifierLease | null {
    const row = this.db
      .prepare(`SELECT * FROM classifier_leases WHERE lease_id = ?`)
      .get(leaseId) as ClassifierLeaseRow | undefined;
    return row ? toLease(row) : null;
  }

  list(opts: { classifierSession?: string; limit: number }): ClassifierLease[] {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (opts.classifierSession) {
      conditions.push("classifier_session = ?");
      params.push(opts.classifierSession);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    params.push(opts.limit);
    const rows = this.db
      .prepare(`SELECT * FROM classifier_leases ${where} ORDER BY acquired_at DESC LIMIT ?`)
      .all(...params) as ClassifierLeaseRow[];
    return rows.map(toLease);
  }

  issue(lease: NewClassifierLease, acquired: RigEvent): PersistedEvent {
    return this.db.transaction(() => this.insertActive(lease, acquired))();
  }

  replaceExpired(expiredLeaseId: string, expired: RigEvent, lease: NewClassifierLease, acquired: RigEvent): PersistedEvent[] {
    return this.db.transaction(() => {
      this.db
        .prepare(`UPDATE classifier_leases SET state = 'expired' WHERE lease_id = ? AND state = 'active'`)
        .run(expiredLeaseId);
      const expiredEvent = this.eventBus.persistWithinTransaction(expired);
      return [expiredEvent, this.insertActive(lease, acquired)];
    })();
  }

  expire(leaseId: string, events: RigEvent[]): PersistedEvent[] {
    return this.db.transaction(() => {
      this.db
        .prepare(`UPDATE classifier_leases SET state = 'expired' WHERE lease_id = ? AND state = 'active'`)
        .run(leaseId);
      return events.map((event) => this.eventBus.persistWithinTransaction(event));
    })();
  }

  reclaim(leaseId: string, bySession: string, reason: string, event: RigEvent): PersistedEvent {
    return this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE classifier_leases
             SET state = 'reclaimed',
                 reclaimed_by_session = ?,
                 reclaim_reason = ?
           WHERE lease_id = ? AND state = 'active'`,
        )
        .run(bySession, reason, leaseId);
      return this.eventBus.persistWithinTransaction(event);
    })();
  }

  extend(leaseId: string, lastHeartbeat: Instant, expiresAt: Instant): void {
    this.db
      .prepare(
        `UPDATE classifier_leases
           SET last_heartbeat = ?, expires_at = ?
         WHERE lease_id = ?`,
      )
      .run(lastHeartbeat, expiresAt, leaseId);
  }

  private insertActive(lease: NewClassifierLease, acquired: RigEvent): PersistedEvent {
    this.db
      .prepare(
        `INSERT INTO classifier_leases (
          lease_id, classifier_session, acquired_at, expires_at,
          last_heartbeat, state
        ) VALUES (?, ?, ?, ?, ?, 'active')`,
      )
      .run(lease.leaseId, lease.classifierSession, lease.acquiredAt, lease.expiresAt, lease.acquiredAt);
    return this.eventBus.persistWithinTransaction(acquired);
  }
}

function toLease(row: ClassifierLeaseRow): ClassifierLease {
  return {
    leaseId: row.lease_id,
    classifierSession: row.classifier_session,
    acquiredAt: storedTimeOf(row.acquired_at),
    expiresAt: storedTimeOf(row.expires_at),
    lastHeartbeat: storedTimeOf(row.last_heartbeat),
    state: row.state as LeaseState,
    reclaimedBySession: row.reclaimed_by_session,
    reclaimReason: row.reclaim_reason,
  };
}

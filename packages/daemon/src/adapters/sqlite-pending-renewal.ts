import type Database from "better-sqlite3";
import type { PendingRenewal } from "../domain/seat-pending-renewal.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";

/** A compare-and-set claim is committed before the existing handover touches the retiring process. */
export class SqlitePendingRenewal {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
  }

  create(row: PendingRenewal): void {
    this.db.prepare(`INSERT INTO pending_renewals (id, seat, requested_at, expires_at, source, reason, requested_by, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`).run(row.id, row.seat, row.requestedAt, row.expiresAt, row.source, row.reason, row.requestedBy);
  }

  list(seat?: string): PendingRenewal[] {
    const projection = "SELECT id, seat, requested_at AS requestedAt, expires_at AS expiresAt, source, reason, requested_by AS requestedBy, state, detail FROM pending_renewals";
    return (seat === undefined
      ? this.db.prepare(`${projection} ORDER BY rowid`).all()
      : this.db.prepare(`${projection} WHERE seat = ? ORDER BY rowid`).all(seat)) as PendingRenewal[];
  }

  pending(): PendingRenewal[] {
    return this.db.prepare(`SELECT id, seat, requested_at AS requestedAt, expires_at AS expiresAt, source, reason, requested_by AS requestedBy, state, detail
      FROM pending_renewals WHERE state = 'pending' ORDER BY rowid`).all() as PendingRenewal[];
  }

  cancel(id: string): boolean {
    return this.db.prepare("UPDATE pending_renewals SET state = 'cancelled' WHERE id = ? AND state = 'pending'").run(id).changes === 1;
  }

  defer(id: string, detail: string): void {
    this.db.prepare("UPDATE pending_renewals SET detail = ? WHERE id = ? AND state = 'pending'").run(detail, id);
  }

  failPending(id: string, detail: string): void {
    this.db.prepare("UPDATE pending_renewals SET state = 'failed', detail = ? WHERE id = ? AND state = 'pending'").run(detail, id);
  }

  /** Expiry keeps what the request last waited on (workspaces-exp7): a bare "expired" named no reason. */
  expireDue(now: string): void {
    this.db.prepare(`UPDATE pending_renewals SET state = 'expired',
      detail = 'The renewal expired without executing.' || CASE WHEN detail IS NULL OR detail = '' THEN '' ELSE ' ' || detail END
      WHERE state = 'pending' AND expires_at <= ?`).run(now);
  }

  claim(id: string, now: string): boolean {
    return this.db.prepare("UPDATE pending_renewals SET state = 'claimed' WHERE id = ? AND state = 'pending' AND expires_at > ?").run(id, now).changes === 1;
  }

  finish(id: string, state: "completed" | "failed", detail: string | null = null): void {
    this.db.prepare("UPDATE pending_renewals SET state = ?, detail = ? WHERE id = ? AND state = 'claimed'").run(state, detail, id);
  }
}

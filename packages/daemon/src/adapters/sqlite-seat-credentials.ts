// workspaces-8en0: the SQLite store for per-seat launch credentials (domain/seat-identity/seat-credentials.ts, SeatCredentialStore), over the
// seat_credentials table (migration 137). It keeps the sha256 digest of each value, never the value, and finds a presented credential by its
// digest: a 256-bit random value hashed to 256 bits is found by equality on a unique index, and no value is ever compared byte by byte.
import { createHash, randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import type { PersistedEvent } from "../domain/rig-event-types.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";
import type { SeatCredential } from "../domain/seat-identity/seat-credential.js";
import type {
  SeatCredentialRevokeReason, SeatCredentialSource, SeatCredentialStore, SeatLaunchKind, StoredSeatCredential,
} from "../domain/seat-identity/seat-credentials.js";
import {
  decideRevocations, isLiveCredential, respawnGiveBackRestores, type CredentialRevocations, type StoredCredentialRevocation,
} from "../domain/seat-identity/seat-credential-revocation.js";

const REVOCATION_COLUMNS = "id, revoked_at AS revokedAt, revoke_reason AS reason";

/**
 * Record the revocations the domain rule decided: its reason on exactly its record ids, and on no other. It chooses nothing. The caller holds
 * the transaction that read the records the decision was made over. Returns how many were recorded.
 */
export function applyRevocations(db: Database.Database, revocations: CredentialRevocations): number {
  const stamp = db.prepare("UPDATE seat_credentials SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), revoke_reason = ? WHERE id = ?");
  let count = 0;
  for (const id of revocations.ids) count += stamp.run(revocations.reason, id).changes;
  return count;
}

/** The stored credential records of every seat of a rig, read as they are: what archiving that rig revokes is decided over these. */
export function rigCredentialRecords(db: Database.Database, rigId: RigId): StoredCredentialRevocation[] {
  return db.prepare(`SELECT ${REVOCATION_COLUMNS} FROM seat_credentials WHERE node_id IN (SELECT id FROM nodes WHERE rig_id = ?)`).all(rigId) as StoredCredentialRevocation[];
}

function digestOf(credential: SeatCredential): string {
  return createHash("sha256").update(credential.reveal()).digest("hex");
}

export class SqliteSeatCredentialStore implements SeatCredentialStore {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  /** Drop expired audit records only when doing so cannot expose an older live credential. */
  pruneExpiredRevocations(): number {
    return this.db.prepare(`DELETE FROM seat_credentials AS expired
      WHERE expired.revoked_at IS NOT NULL AND julianday(expired.revoked_at) < julianday('now', '-30 days')
        AND NOT EXISTS (SELECT 1 FROM seat_credentials AS older WHERE older.node_id = expired.node_id
          AND older.generation = expired.generation AND older.id < expired.id AND older.revoked_at IS NULL)`).run().changes;
  }

  record(entry: { seat: NodeId; generation: string; kind: SeatLaunchKind; credential: SeatCredential }): number {
    const info = this.db
      .prepare("INSERT INTO seat_credentials (node_id, generation, digest, launch_kind) VALUES (?, ?, ?, ?)")
      .run(entry.seat, entry.generation, digestOf(entry.credential), entry.kind);
    return Number(info.lastInsertRowid);
  }

  abandon(id: number): void {
    this.db.prepare("DELETE FROM seat_credentials WHERE id = ?").run(id);
  }

  lookup(credential: SeatCredential): StoredSeatCredential | null {
    const row = this.db
      .prepare("SELECT id, node_id AS seat, generation, revoked_at AS revokedAt, revoke_reason AS reason FROM seat_credentials WHERE digest = ?")
      .get(digestOf(credential)) as (StoredCredentialRevocation & { seat: NodeId; generation: string }) | undefined;
    return row ? { id: row.id, seat: row.seat, generation: row.generation, revoked: !isLiveCredential(row) } : null;
  }

  newestId(seat: NodeId, generation: string): number | null {
    const row = this.db
      .prepare("SELECT MAX(id) AS id FROM seat_credentials WHERE node_id = ? AND generation = ?")
      .get(seat, generation) as { id: number | null };
    return row.id;
  }

  revokeSeat(seat: NodeId, reason: SeatCredentialRevokeReason): number {
    return this.db.transaction(() => applyRevocations(this.db, decideRevocations(this.seatRows(seat), reason)))();
  }

  private seatRows(seat: NodeId): StoredCredentialRevocation[] {
    return this.db.prepare(`SELECT ${REVOCATION_COLUMNS} FROM seat_credentials WHERE node_id = ?`).all(seat) as StoredCredentialRevocation[];
  }

  revokeByOperator(seat: NodeId, rigId: RigId, actor: string): { count: number; event: PersistedEvent } {
    return this.db.transaction(() => {
      const count = this.revokeSeat(seat, "operator");
      return { count, event: appendEventInTransaction(this.db, { type: "seat.credential_revoked", rigId, nodeId: seat, actor, count }) };
    })();
  }

  liveIds(seat: NodeId): number[] {
    return this.seatRows(seat).filter(isLiveCredential).map((row) => row.id);
  }

  restoreRespawnRevocations(ids: readonly number[]): void {
    const read = this.db.prepare(`SELECT ${REVOCATION_COLUMNS} FROM seat_credentials WHERE id = ?`);
    const restore = this.db.prepare("UPDATE seat_credentials SET revoked_at = NULL, revoke_reason = NULL WHERE id = ?");
    this.db.transaction(() => {
      for (const id of ids) {
        const row = read.get(id) as StoredCredentialRevocation | undefined;
        if (row && respawnGiveBackRestores(row)) restore.run(id);
      }
    })();
  }

  hasLive(seat: NodeId, generation: string): boolean {
    const row = this.db
      .prepare(`SELECT ${REVOCATION_COLUMNS} FROM seat_credentials WHERE node_id = ? AND generation = ? ORDER BY id DESC LIMIT 1`)
      .get(seat, generation) as StoredCredentialRevocation | undefined;
    return !!row && isLiveCredential(row);
  }
}

/** The production random source: 32 bytes from the OS, as unpadded base64url. */
export const cryptoSeatCredentialSource: SeatCredentialSource = {
  next: () => randomBytes(32).toString("base64url"),
};

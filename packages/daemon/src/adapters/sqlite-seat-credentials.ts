// workspaces-8en0: the SQLite store for per-seat launch credentials (domain/seat-identity/seat-credentials.ts, SeatCredentialStore), over the
// seat_credentials table (migration 137). It keeps the sha256 digest of each value, never the value, and finds a presented credential by its
// digest: a 256-bit random value hashed to 256 bits is found by equality on a unique index, and no value is ever compared byte by byte.
import { createHash, randomBytes } from "node:crypto";
import { keyNamedAmong, type PeerProofKey } from "../domain/seat-identity/peer-proof.js";
import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import type { PersistedEvent } from "../domain/rig-event-types.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";
import type { SeatCredential } from "../domain/seat-identity/seat-credential.js";
import { SeatCredentialNumericUnavailableError, type SeatCredentialRevokeReason, type SeatCredentialSource,
  type SeatCredentialStore, type SeatLaunchKind, type StoredSeatCredential,
} from "../domain/seat-identity/seat-credentials.js";
import {
  decideExpiredRevocationPrunes, decideRecordRevocation, decideRevocations, isLiveCredential, respawnGiveBackRestores,
  type CredentialRevocations, type StoredCredentialRetentionRecord, type StoredCredentialRevocation,
} from "../domain/seat-identity/seat-credential-revocation.js";

const REVOCATION_COLUMNS = "id, revoked_at AS revokedAt, revoke_reason AS reason";

function safeCredentialId(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "bigint" && value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
  throw new SeatCredentialNumericUnavailableError();
}

function safeCredentialRows(rows: StoredCredentialRevocation[]): StoredCredentialRevocation[] {
  return rows.map((row) => ({ ...row, id: safeCredentialId(row.id) }));
}

/**
 * Record the revocations the domain rule decided: its reason on exactly its record ids, and on no other. It chooses nothing. The caller holds
 * the transaction that read the records the decision was made over. Returns how many were recorded.
 */
export function applyRevocations(db: Database.Database, revocations: CredentialRevocations): number {
  for (const id of revocations.ids) safeCredentialId(id);
  const stamp = db.prepare("UPDATE seat_credentials SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), revoke_reason = ? WHERE id = ?");
  let count = 0;
  for (const id of revocations.ids) count += stamp.run(revocations.reason, id).changes;
  return count;
}

/** The stored credential records of every seat of a rig, read as they are: what archiving that rig revokes is decided over these. */
export function rigCredentialRecords(db: Database.Database, rigId: RigId): StoredCredentialRevocation[] {
  return safeCredentialRows(db.prepare(`SELECT ${REVOCATION_COLUMNS} FROM seat_credentials WHERE node_id IN (SELECT id FROM nodes WHERE rig_id = ?)`).all(rigId) as StoredCredentialRevocation[]);
}

function digestOf(credential: SeatCredential): string {
  return createHash("sha256").update(credential.reveal()).digest("hex");
}

export class SqliteSeatCredentialStore implements SeatCredentialStore {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  /** Drop expired audit records decided removable by Clause 6 (seat-credential-revocation.ts), atomically under a write lock. */
  pruneExpiredRevocations(nowMs: number = Date.now()): number {
    return this.db.transaction(() => {
      const rows = (this.db
        .prepare("SELECT id, node_id AS seat, generation, revoked_at AS revokedAt, revoke_reason AS reason FROM seat_credentials")
        .all() as StoredCredentialRetentionRecord[])
        .map((row) => ({ ...row, id: safeCredentialId(row.id) }));
      const ids = decideExpiredRevocationPrunes(rows, nowMs);
      if (ids.length === 0) return 0;
      const del = this.db.prepare("DELETE FROM seat_credentials WHERE id = ?");
      let count = 0;
      for (const id of ids) count += del.run(safeCredentialId(id)).changes;
      return count;
    }).immediate();
  }

  record(entry: { seat: NodeId; generation: string; kind: SeatLaunchKind; credential: SeatCredential }): number {
    return this.db.transaction(() => {
      const info = this.db
        .prepare("INSERT INTO seat_credentials (node_id, generation, digest, launch_kind) VALUES (?, ?, ?, ?)")
        .run(entry.seat, entry.generation, digestOf(entry.credential), entry.kind);
      return safeCredentialId(info.lastInsertRowid);
    })();
  }

  abandon(id: number): void {
    this.db.prepare("DELETE FROM seat_credentials WHERE id = ?").run(safeCredentialId(id));
  }

  lookup(credential: SeatCredential): StoredSeatCredential | null {
    const row = this.db
      .prepare("SELECT id, node_id AS seat, generation, revoked_at AS revokedAt, revoke_reason AS reason FROM seat_credentials WHERE digest = ?")
      .get(digestOf(credential)) as (StoredCredentialRevocation & { seat: NodeId; generation: string }) | undefined;
    return row ? { id: safeCredentialId(row.id), seat: row.seat, generation: row.generation, revoked: !isLiveCredential(row) } : null;
  }

  liveProofKey(name: string): PeerProofKey | null {
    const rows = this.db
      .prepare("SELECT digest FROM seat_credentials WHERE revoked_at IS NULL AND revoke_reason IS NULL")
      .all() as { digest: string }[];
    return keyNamedAmong(rows.map((row) => row.digest), name);
  }

  newestId(seat: NodeId, generation: string): number | null {
    const row = this.db
      .prepare("SELECT MAX(id) AS id FROM seat_credentials WHERE node_id = ? AND generation = ?")
      .get(seat, generation) as { id: number | null };
    return row.id === null ? null : safeCredentialId(row.id);
  }

  revokeSeat(seat: NodeId, reason: SeatCredentialRevokeReason): number {
    return this.db.transaction(() => applyRevocations(this.db, decideRevocations(this.seatRows(seat), reason)))();
  }

  revokeRecord(id: number, reason: SeatCredentialRevokeReason): number {
    safeCredentialId(id);
    return this.db.transaction(() => {
      const row = this.db.prepare(`SELECT ${REVOCATION_COLUMNS} FROM seat_credentials WHERE id = ?`).get(id) as StoredCredentialRevocation | undefined;
      return applyRevocations(this.db, decideRecordRevocation(row ? safeCredentialRows([row])[0] ?? null : null, reason));
    })();
  }

  private seatRows(seat: NodeId): StoredCredentialRevocation[] {
    return safeCredentialRows(this.db.prepare(`SELECT ${REVOCATION_COLUMNS} FROM seat_credentials WHERE node_id = ?`).all(seat) as StoredCredentialRevocation[]);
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
    for (const id of ids) safeCredentialId(id);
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
    if (!row) return false;
    safeCredentialId(row.id);
    return isLiveCredential(row);
  }
}

/** The production random source: 32 bytes from the OS, as unpadded base64url. */
export const cryptoSeatCredentialSource: SeatCredentialSource = {
  next: () => randomBytes(32).toString("base64url"),
};

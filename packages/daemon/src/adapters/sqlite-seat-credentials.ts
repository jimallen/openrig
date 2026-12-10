// workspaces-8en0: the SQLite store for per-seat launch credentials (domain/seat-identity/seat-credentials.ts, SeatCredentialStore), over the
// seat_credentials table (migration 137). It keeps the sha256 digest of each value, never the value, and finds a presented credential by its
// digest: a 256-bit random value hashed to 256 bits is found by equality on a unique index, and no value is ever compared byte by byte.
import { createHash, randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import type { PersistedEvent } from "../domain/types.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";
import type { SeatCredential } from "../domain/seat-identity/seat-credential.js";
import type {
  SeatCredentialRevokeReason, SeatCredentialSource, SeatCredentialStore, SeatLaunchKind, StoredSeatCredential,
} from "../domain/seat-identity/seat-credentials.js";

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
      .prepare("SELECT id, node_id AS seat, generation, revoked_at AS revokedAt FROM seat_credentials WHERE digest = ?")
      .get(digestOf(credential)) as { id: number; seat: NodeId; generation: string; revokedAt: string | null } | undefined;
    return row ? { id: row.id, seat: row.seat, generation: row.generation, revoked: row.revokedAt !== null } : null;
  }

  newestId(seat: NodeId, generation: string): number | null {
    const row = this.db
      .prepare("SELECT MAX(id) AS id FROM seat_credentials WHERE node_id = ? AND generation = ?")
      .get(seat, generation) as { id: number | null };
    return row.id;
  }

  revokeSeat(seat: NodeId, reason: SeatCredentialRevokeReason): number {
    return this.db
      .prepare("UPDATE seat_credentials SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), revoke_reason = ? WHERE node_id = ? AND (revoked_at IS NULL OR (? <> 'respawn' AND revoke_reason = 'respawn'))")
      .run(reason, seat, reason).changes;
  }

  revokeByOperator(seat: NodeId, rigId: RigId, actor: string): { count: number; event: PersistedEvent } {
    return this.db.transaction(() => {
      const count = this.revokeSeat(seat, "operator");
      return { count, event: appendEventInTransaction(this.db, { type: "seat.credential_revoked", rigId, nodeId: seat, actor, count }) };
    })();
  }

  liveIds(seat: NodeId): number[] {
    return (this.db.prepare("SELECT id FROM seat_credentials WHERE node_id = ? AND revoked_at IS NULL").all(seat) as Array<{ id: number }>).map((row) => row.id);
  }

  restoreRespawnRevocations(ids: readonly number[]): void {
    const restore = this.db.prepare("UPDATE seat_credentials SET revoked_at = NULL, revoke_reason = NULL WHERE id = ? AND revoke_reason = 'respawn'");
    this.db.transaction(() => { for (const id of ids) restore.run(id); })();
  }

  hasLive(seat: NodeId, generation: string): boolean {
    const row = this.db
      .prepare("SELECT revoked_at AS revokedAt FROM seat_credentials WHERE node_id = ? AND generation = ? ORDER BY id DESC LIMIT 1")
      .get(seat, generation) as { revokedAt: string | null } | undefined;
    return !!row && row.revokedAt === null;
  }
}

/** The production random source: 32 bytes from the OS, as unpadded base64url. */
export const cryptoSeatCredentialSource: SeatCredentialSource = {
  next: () => randomBytes(32).toString("base64url"),
};

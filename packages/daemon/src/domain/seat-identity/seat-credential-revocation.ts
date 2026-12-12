// workspaces-43k2.4.7: which stored seat credential a revocation applies to, and which a respawn's give-back restores. The SQLite stores
// (adapters/sqlite-seat-credentials.ts, and the rig archive in adapters/sqlite-rig-records.ts) read each record's stored revocation as it is
// and write what this rule decides; they decide nothing themselves. No I/O here.
//
// The rule, each clause pinned by a row in test/seat-credential-revocation.test.ts:
//  1. A credential is live only while its record carries no revocation time at all. Any stored time, even one no reading parses, is a
//     revocation: an unreadable value never makes a credential live, and the time itself is never read to decide anything.
//  2. A revocation applies to every live credential of the seats it names.
//  3. A revocation that is not itself a respawn also applies to a credential revoked for a respawn, re-recording it under its own reason, so a
//     respawn's give-back can no longer undo an operator revocation or a rig archive. Nothing else already revoked is re-recorded.
//  4. A respawn's give-back restores a record only when its stored reason is exactly "respawn". A reason no reading recognises is never one.
import type { SeatCredentialRevokeReason } from "./seat-credentials.js";

/** A credential record's revocation as stored: its time and its reason, read as they are, never interpreted by the store. */
export interface StoredRevocation {
  readonly revokedAt: string | null;
  readonly reason: string | null;
}

const RESPAWN: SeatCredentialRevokeReason = "respawn";

/** Clause 1: live only with no stored revocation time. */
export function isLiveCredential(stored: StoredRevocation): boolean {
  return stored.revokedAt === null;
}

/** Clauses 2 and 3: whether revoking for `by` (re)records this credential's revocation. */
export function revocationApplies(stored: StoredRevocation, by: SeatCredentialRevokeReason): boolean {
  if (isLiveCredential(stored)) return true;
  return by !== RESPAWN && stored.reason === RESPAWN;
}

/** Clause 4: whether a respawn's give-back restores this record. */
export function respawnGiveBackRestores(stored: StoredRevocation): boolean {
  return stored.reason === RESPAWN;
}

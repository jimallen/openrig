// workspaces-43k2.4.7: which stored seat credential a revocation applies to, and which a respawn's give-back restores. The SQLite stores
// (adapters/sqlite-seat-credentials.ts, and the rig archive in adapters/sqlite-rig-records.ts) read each record's stored revocation as it is
// and write what this rule decides; they decide nothing themselves. No I/O here.
// workspaces-43k2.21: the rule returns the revocations it decides (decideRevocations, rigArchiveRevocations) and the stores apply exactly
// those, in the transaction that read the records; a store never chooses a record or a reason itself.
//
// The rule, each clause pinned by a row in test/seat-credential-revocation.test.ts:
//  1. A credential is live only while its record carries neither a revocation time nor a reason. Any stored time, even one no reading
//     parses, is a revocation; so is a reason stored without a time, a malformed pair that is read as a revocation under that reason
//     (verify-sec R1 F1). A malformed value never makes a credential live, and the time itself is never read to decide anything.
//  2. A revocation applies to every live credential of the seats it names.
//  3. A revocation that is not itself a respawn also applies to a credential revoked for a respawn, re-recording it under its own reason, so a
//     respawn's give-back can no longer undo an operator revocation or a rig archive. Nothing else already revoked is re-recorded.
//  4. A respawn's give-back restores a record only when it carries a revocation time and its stored reason is exactly "respawn". A reason
//     no reading recognises is never one, and a reason without a time is never restored to live.
//  5. Archiving a rig revokes, under reason "archived", every credential of that rig's seats that clauses 2 and 3 apply to, and only when the
//     archive changed the rig's record: archiving a rig already archived revokes nothing, and its records are not read.
//  7. Revoking one named record (a handover successor that started and was not committed, workspaces-y6h49) judges that record alone
//     under clauses 1 to 3, and touches no other record of its seat: the predecessor credential stays as it is.
import type { NodeId } from "../node-id.js";
import { storedInstantMs } from "../time-values.js";
import { SEAT_CREDENTIAL_REVOKE_REASONS, type SeatCredentialRevokeReason } from "./seat-credentials.js";

/** A credential record's revocation as stored: its time and its reason, read as they are, never interpreted by the store. */
export interface StoredRevocation {
  readonly revokedAt: string | null;
  readonly reason: string | null;
}

const RESPAWN: SeatCredentialRevokeReason = "respawn";
const KNOWN_REVOKE_REASONS: ReadonlySet<string> = new Set(SEAT_CREDENTIAL_REVOKE_REASONS);

/** Whether a stored revocation reason belongs to the closed domain set; unknown or null values are malformed. */
export function isKnownRevokeReason(reason: string | null): reason is SeatCredentialRevokeReason {
  return typeof reason === "string" && KNOWN_REVOKE_REASONS.has(reason);
}

/** Clause 1: live only with neither a stored revocation time nor a stored reason. */
export function isLiveCredential(stored: StoredRevocation): boolean {
  return stored.revokedAt === null && stored.reason === null;
}

/** Clauses 2 and 3: whether revoking for `by` (re)records this credential's revocation. */
export function revocationApplies(stored: StoredRevocation, by: SeatCredentialRevokeReason): boolean {
  if (isLiveCredential(stored)) return true;
  return by !== RESPAWN && stored.reason === RESPAWN;
}

/** Clause 4: whether a respawn's give-back restores this record. */
export function respawnGiveBackRestores(stored: StoredRevocation): boolean {
  return stored.revokedAt !== null && stored.reason === RESPAWN;
}

/** A stored credential record: its id with its revocation as stored. */
export interface StoredCredentialRevocation extends StoredRevocation {
  readonly id: number;
}

/** A decided revocation: record `reason` on exactly the records `ids`, and on no other. */
export interface CredentialRevocations {
  readonly reason: SeatCredentialRevokeReason;
  readonly ids: readonly number[];
}

/** Clauses 2 and 3 over a set of records (one seat's, or one rig's seats'): the ones revoking for `by` (re)records, in the order given. */
export function decideRevocations(records: readonly StoredCredentialRevocation[], by: SeatCredentialRevokeReason): CredentialRevocations {
  return { reason: by, ids: records.filter((record) => revocationApplies(record, by)).map((record) => record.id) };
}

/** Clause 7: what revoking one named record decides. Clauses 1 to 3 judge that record alone; a record not found revokes nothing. */
export function decideRecordRevocation(record: StoredCredentialRevocation | null, by: SeatCredentialRevokeReason): CredentialRevocations {
  return decideRevocations(record ? [record] : [], by);
}

const ARCHIVED: SeatCredentialRevokeReason = "archived";

/** Clause 5: what archiving a rig revokes. `rigSeatRecords` is read only when the archive changed the rig's record. */
export function rigArchiveRevocations(archiveChanged: boolean, rigSeatRecords: () => readonly StoredCredentialRevocation[]): CredentialRevocations {
  return archiveChanged ? decideRevocations(rigSeatRecords(), ARCHIVED) : { reason: ARCHIVED, ids: [] };
}

/** Expired revocation audit records are kept for 30 days before pruning (Clause 6, workspaces-6oe5x F515). */
export const REVOCATION_RETENTION_MS: number = 30 * 24 * 60 * 60 * 1000;

/** A stored credential record scoped to its seat and generation, for retention pruning. */
export interface StoredCredentialRetentionRecord extends StoredCredentialRevocation {
  readonly seat: NodeId;
  readonly generation: string;
}

/**
 * Clause 6 (workspaces-6oe5x F515): which expired revocation audit rows may be pruned.
 * - Fail-closed on non-finite clock/retention or malformed rows (missing/unknown reason, unparseable timestamp).
 * - Prunes only rows strictly older than `nowMs - retentionMs` (`revokedAtMs < cutoff`).
 * - Non-exposure guard per `(seat, generation)`: never prunes a row with `id > minExposableId`, where
 *   `minExposableId` is the smallest `id` of any row in that `(seat, generation)` that is live under
 *   Clause 1 (`isLiveCredential`) OR restorable by respawn give-back under Clause 4 (`respawnGiveBackRestores`).
 *   Computed over the full set so multi-row pruning can never cascade-expose an older credential.
 */
export function decideExpiredRevocationPrunes(
  records: readonly StoredCredentialRetentionRecord[],
  nowMs: number,
  retentionMs: number = REVOCATION_RETENTION_MS,
): readonly number[] {
  if (!Number.isFinite(nowMs) || !Number.isFinite(retentionMs) || retentionMs < 0) return [];
  const cutoffMs = nowMs - retentionMs;
  const minExposableByTenure: Map<string, number> = new Map();
  for (const record of records) {
    if (!isLiveCredential(record) && !respawnGiveBackRestores(record)) continue;
    const key = `${record.seat}\0${record.generation}`;
    const current = minExposableByTenure.get(key);
    if (current === undefined || record.id < current) minExposableByTenure.set(key, record.id);
  }
  const pruneIds: number[] = [];
  for (const record of records) {
    if (isLiveCredential(record)) continue;
    if (!Number.isSafeInteger(record.id)) continue;
    if (typeof record.revokedAt !== "string" || !isKnownRevokeReason(record.reason)) continue;
    const revokedAtMs = storedInstantMs(record.revokedAt);
    if (revokedAtMs === null || !(revokedAtMs < cutoffMs)) continue;
    const key = `${record.seat}\0${record.generation}`;
    const minExposable = minExposableByTenure.get(key);
    if (minExposable !== undefined && record.id > minExposable) continue;
    pruneIds.push(record.id);
  }
  return pruneIds;
}

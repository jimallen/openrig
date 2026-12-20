// workspaces-8en0: the seat-credential rules (handoffs/workspaces-8en0.md §3, §5, §6, §7). No I/O here: the store and the random source are
// ports, implemented by adapters/sqlite-seat-credentials.ts and the composition root (startup.ts), and injected.
//
// Invariants, each pinned by a row in test/seat-credentials.test.ts:
//  1. A credential acts for its seat only while its generation is the seat's current occupant tenure. A launch and a handover reserve a new
//     generation, so the predecessor's credential goes stale at the very write that registers the successor's tenure (registerSession):
//     never both, never neither.
//  2. Within one generation only the newest credential acts. A respawn or a restart in place keeps the generation and mints a new one, so the
//     process it replaced acts as nobody from then on.
//  3. A revoked credential acts for nobody.
//  4. A launch that fails before its process started gives its credential back (abandon), so the process still running keeps acting;
//     nothing else is touched. A handover that fails after its successor started (the retiree is already gone) never gives the
//     successor credential back, because a dropped row would leave a running successor on a credential the store no longer knows
//     (workspaces-y6h49): it revokes that one record (reason handover_unwound) and the successor is stopped in place. The seat tenure
//     stays the predecessor, and the predecessor credential is not touched.
//  5. No generation, no credential: a launch whose tenure ledger is unreadable mints nothing, and the launch goes on as before. A store that
//     cannot be written mints nothing either (warned once per process): a launch never fails for want of a credential.
//  6. A presented value that is not a seat credential's shape is unknown without a lookup; a store that cannot be read answers unknown, never a seat.
import type { NodeId } from "../node-id.js";
import type { PeerProofKey } from "./peer-proof.js";
import type { SessionRecords } from "../session-records.js";
import { SeatCredential } from "./seat-credential.js";
import type { RespawnCredentialIssuer } from "./respawn-credential-issuer.js";
import type { RigId } from "../rig-id.js";
import type { PersistedEvent } from "../rig-event-types.js";

/** A stored credential id cannot safely be used as a numeric identity. */
export class SeatCredentialNumericUnavailableError extends Error {
  readonly code = "stored_numeric_unavailable";
  constructor() {
    super("stored_numeric_unavailable: seat_credentials.id");
    this.name = "SeatCredentialNumericUnavailableError";
  }
}

/** Which kind of process start minted a credential, kept for the audit row. */
export type SeatLaunchKind = "launch" | "handover" | "respawn";
export type SeatCredentialRevokeReason = "archived" | "operator" | "respawn" | "handover_unwound";
/** Closed domain set of valid seat-credential revocation reasons (workspaces-6oe5x F515). */
export const SEAT_CREDENTIAL_REVOKE_REASONS: readonly SeatCredentialRevokeReason[] = ["archived", "operator", "respawn", "handover_unwound"];

/** A recorded credential, as the store reads it back: never its value. */
export interface StoredSeatCredential {
  id: number;
  seat: NodeId;
  generation: string;
  revoked: boolean;
}

/** Where credentials are recorded. The adapter keeps a digest, never the value, and compares by digest. */
export interface SeatCredentialStore {
  /** Record a newly minted credential for this seat and generation; returns its id (increasing: a later record has a larger id). */
  record(entry: { seat: NodeId; generation: string; kind: SeatLaunchKind; credential: SeatCredential }): number;
  /** Remove a record whose launch did not happen. Touches only that row. */
  abandon(id: number): void;
  /** The record whose digest matches, or null. */
  lookup(credential: SeatCredential): StoredSeatCredential | null;
  /** The id of the newest record for this seat and generation, revoked or not; null when there is none. */
  newestId(seat: NodeId, generation: string): number | null;
  /** Revoke every live record of this seat; returns how many were revoked. */
  revokeSeat(seat: NodeId, reason: SeatCredentialRevokeReason): number;
  /** Revoke the one record `id` when the revocation rule applies to it; no other record is touched. Returns how many were revoked (0 or 1). */
  revokeRecord(id: number, reason: SeatCredentialRevokeReason): number;
  revokeByOperator(seat: NodeId, rigId: RigId, actor: string): { count: number; event: PersistedEvent };
  liveIds(seat: NodeId): number[];
  restoreRespawnRevocations(ids: readonly number[]): void;
  /** Whether this seat's current tenure has a live (unrevoked) credential: the readiness question, asked without a value. */
  hasLive(seat: NodeId, generation: string): boolean;
  /** Drop expired revocation audit records decided removable by the revocation retention rule (workspaces-6oe5x F515). */
  pruneExpiredRevocations(nowMs?: number): number;
  /** workspaces-9rjou: the peer-proof key of the live (unrevoked) credential whose key has this public name, or null. */
  liveProofKey(name: string): PeerProofKey | null;
}

/** Where a credential's randomness comes from: 32 random bytes as 43 unpadded base64url characters (startup.ts supplies crypto). */
export interface SeatCredentialSource {
  next(): string;
}

/** What a presented credential says about the request. */
export type SeatCredentialAnswer =
  | { kind: "seat"; seat: NodeId; generation: string; sessionName: string }
  | { kind: "stale" }
  | { kind: "revoked" }
  | { kind: "unknown"; reason?: "stored_numeric_unavailable" }
  | { kind: "absent" };

/** A credential minted for one launch, and how to give it back if the launch does not happen. */
/** workspaces-y6h49: what unwinding the credential of a handover that did not commit did. "none": there was no credential; "given_back": the
 *  successor never started and the record was removed; "revoked": it started and the record is revoked (handover_unwound); "unrevoked": it
 *  started and the store refused the revocation, on a retry too, so the record is still live (review-258 F2). */
export type HandoverCredentialUnwind = "none" | "given_back" | "revoked" | "unrevoked";

export interface MintedSeatCredential {
  credential: SeatCredential;
  id: number;
}

export class SeatCredentials {
  private readonly deps: { store: SeatCredentialStore; source: SeatCredentialSource; records: Pick<SessionRecords, "currentTenureOf" | "latestSessionOf">; enforcementEnabled?: boolean };
  private static recordWarned = false;
  private readonly revocationFailures: Set<NodeId> = new Set();
  constructor(deps: { store: SeatCredentialStore; source: SeatCredentialSource; records: Pick<SessionRecords, "currentTenureOf" | "latestSessionOf">; enforcementEnabled?: boolean }) {
    this.deps = deps;
  }

  missingWarning(): string | null {
    return this.deps.enforcementEnabled ? "The seat launched without a credential; enforced acting requests will be refused. Inspect the credential store and relaunch the seat." : null;
  }

  /** Mint and record a credential for the process about to start for `seat` under `generation`. Null when there is no generation (invariant 5). */
  mint(seat: NodeId, generation: string | null | undefined, kind: SeatLaunchKind): MintedSeatCredential | null {
    if (!generation) return null;
    try {
      const credential = SeatCredential.fromRandom(this.deps.source.next());
      const id = this.deps.store.record({ seat, generation, kind, credential });
      return { credential, id };
    } catch (error) {
      if (error instanceof SeatCredentialNumericUnavailableError) {
        console.warn("[seat-credentials] unsafe credential id, refused; the launch goes on without one.");
        return null;
      }
      if (!SeatCredentials.recordWarned) {
        SeatCredentials.recordWarned = true;
        console.warn("[seat-credentials] a seat credential could not be issued; the launch goes on without one. " +
          "Check the random source and ensure migration 137_seat_credentials ran. (Further failures suppressed this process.)");
      }
      return null;
    }
  }

  /** Mint for a respawn: the seat's current generation, whatever it is now; null when it has none. */
  mintForCurrent(seat: NodeId): MintedSeatCredential | null {
    return this.mint(seat, this.deps.records.currentTenureOf(seat)?.generationUuid ?? null, "respawn");
  }

  /** The issuer the terminal adapters are given (startup.ts): a respawn's fresh credential, and its give-back. */
  respawnIssuer(): RespawnCredentialIssuer {
    return {
      issue: (seat) => {
        let previous: number[];
        try {
          previous = this.deps.store.liveIds(seat);
          this.deps.store.revokeSeat(seat, "respawn");
        } catch {
          this.revocationFailures.add(seat);
          return { ok: false, code: "seat_credential_revoke_failed", message: "The predecessor's seat credential could not be revoked; the respawn was refused." };
        }
        this.revocationFailures.delete(seat);
        let minted: MintedSeatCredential | null;
        try { minted = this.mintForCurrent(seat); } catch { minted = null; }
        return { ok: true, value: minted?.credential.reveal() ?? null, giveBack: () => {
          this.abandon(minted);
          this.deps.store.restoreRespawnRevocations(previous);
        } };
      },
    };
  }

  /** Seats whose most recent respawn attempt could not record revocation. */
  failedRespawnRevocations(): readonly NodeId[] { return [...this.revocationFailures]; }

  /** Revoke the credential of a handover successor that started and was not committed (invariant 4): it then acts for nobody, and no
   *  other record is touched. A null is nothing to revoke. */
  revokeUnwound(minted: MintedSeatCredential | null): number {
    return minted ? this.deps.store.revokeRecord(minted.id, "handover_unwound") : 0;
  }

  /** Unwind the credential of a handover that did not commit (invariant 4): given back when its successor never started, revoked as
   *  handover_unwound once it did, so a running successor never holds a credential the store has forgotten. review-258 F2: a revoke the store
   *  refuses is tried once more (a busy store) and then answered "unrevoked", never thrown and never reported as done: the record is still
   *  live then, and the caller says so. A give-back that fails throws: nothing ran with that credential. */
  unwindHandover(minted: MintedSeatCredential | null, successorStarted: boolean): HandoverCredentialUnwind {
    if (!minted) return "none";
    if (!successorStarted) {
      this.abandon(minted);
      return "given_back";
    }
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        this.revokeUnwound(minted);
        return "revoked";
      } catch (error) {
        console.error("[seat-credentials] revoking an unwound handover credential failed (attempt " + String(attempt) + " of 2): "
          + (error instanceof Error ? error.message : String(error)));
      }
    }
    return "unrevoked";
  }

  /** Give back a credential whose launch did not happen (invariant 4). A null is nothing to give back. */
  abandon(minted: MintedSeatCredential | null): void {
    if (minted) this.deps.store.abandon(minted.id);
  }

  /** What the presented header value says: the seat it acts for, or why it acts for nobody (invariants 1, 2, 3, 6). */
  resolve(presented: string | null | undefined): SeatCredentialAnswer {
    if (presented === null || presented === undefined || presented.trim() === "") return { kind: "absent" };
    const credential = SeatCredential.parse(presented);
    if (!credential) return { kind: "unknown" };
    let stored: StoredSeatCredential | null;
    try {
      stored = this.deps.store.lookup(credential);
    } catch (error) {
      return error instanceof SeatCredentialNumericUnavailableError
        ? { kind: "unknown", reason: "stored_numeric_unavailable" } : { kind: "unknown" };
    }
    if (!stored) return { kind: "unknown" };
    if (stored.revoked) return { kind: "revoked" };
    if (this.deps.records.currentTenureOf(stored.seat)?.generationUuid !== stored.generation) return { kind: "stale" };
    try {
      if (this.deps.store.newestId(stored.seat, stored.generation) !== stored.id) return { kind: "stale" };
    } catch (error) {
      return error instanceof SeatCredentialNumericUnavailableError
        ? { kind: "unknown", reason: "stored_numeric_unavailable" } : { kind: "unknown" };
    }
    const sessionName = this.deps.records.latestSessionOf(stored.seat)?.sessionName;
    if (!sessionName) return { kind: "stale" };
    return { kind: "seat", seat: stored.seat, generation: stored.generation, sessionName };
  }

  /** workspaces-9rjou: the key to answer a peer proof with, for a key name a client presented; null for a credential this daemon did not
   *  mint, a revoked one, or a store that cannot answer (the route then says the key is unknown: fail closed). */
  proofKeyNamed(name: string): PeerProofKey | null {
    try {
      return this.deps.store.liveProofKey(name);
    } catch {
      return null;
    }
  }

  /** Revoke a seat's live credentials (archive, operator). It then acts as nobody until its next launch. */
  revoke(seat: NodeId, reason: SeatCredentialRevokeReason): number {
    return this.deps.store.revokeSeat(seat, reason);
  }

  /** Revoke and record the operator audit event in one store transaction. */
  revokeByOperator(seat: NodeId, rigId: RigId, actor: string): { count: number; event: PersistedEvent } {
    return this.deps.store.revokeByOperator(seat, rigId, actor);
  }

  /** Readiness: whether the seat's current launch holds a live credential. False with no tenure. */
  ready(seat: NodeId): boolean {
    const generation = this.deps.records.currentTenureOf(seat)?.generationUuid;
    return !!generation && this.deps.store.hasLive(seat, generation);
  }

  /** Drop expired revocation audit records through the store port (workspaces-6oe5x F515). */
  pruneExpiredRevocations(nowMs?: number): number {
    return this.deps.store.pruneExpiredRevocations(nowMs);
  }
}

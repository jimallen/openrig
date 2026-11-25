import type { Instant, StoredTime } from "./time-values.js";

// workspaces-pocg.10.6: the daemon's own durable host identity (migration 059, one record per daemon) as a domain port. It left
// seat-identity-store.ts, where it sat beside the Seat aggregate's verdicts although it is host-scoped, not seat-scoped (build-arch's
// pocg.10.5 ruling). The decisions (mint on first boot, keep the id, refuse a reserved or unregistrable id) stay in
// seat-identity-reconciler.ts#reconcileSelfHostIdentity; this port only stores and reads the record.

/** The record a daemon holds about itself. The two times are what the store holds (`StoredTime`): a hand-written or damaged row reads back with `at` null and is not refused. */
export interface SelfHostIdentity {
  readonly hostId: string;
  readonly mintedAt: StoredTime;
  readonly reconciledAt: StoredTime;
}

export interface SelfHostIdentityRecords {
  /** The record, or null when none has been minted (or the store has no table for it, as a fixture that skips migration 059). */
  current(): SelfHostIdentity | null;
  /** Store the first and only record; minted and reconciled at the same moment. A second mint is refused by the store (the record is a singleton). */
  mint(hostId: string, at: Instant): SelfHostIdentity;
  /** Advance only the reconciled time of the existing record; the host id and the minted time are never touched. With no record it writes nothing. */
  markReconciled(at: Instant): void;
}

// SeatWriter: the outbound command port of the seat context (workspaces-pocg.23). Coarse, named operations, each atomic in the adapter that
// implements it (the in-memory fake in D1; the SQLite adapter returns in D2 with its connection guard and the U7 event composition). Status moves go through SessionStatus and StartupStatus; there is no generic
// "set the status" and no raw database. An operation is one of: done, a no-op the tables define, refused with a reason, or a seat that does
// not exist.
//
// Not in D1, by design: the event a launch or a stop records. The first consumer of this port reads only; the adopting units that write
// compose the event through the adapter's transaction (appendEventInTransaction) when they take their first write.

import type { SessionName } from "../session-name.js";
import type { StartupStatus } from "../startup-status.js";
import type { SeatBinding, SeatId, SeatIdentity, StopIntent } from "./seat.js";

export type SeatWriteOutcome =
  | { readonly kind: "done" }
  | { readonly kind: "noop" }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "no-seat" };

export type SeatLaunchOutcome =
  | { readonly kind: "launched"; readonly sessionId: string; readonly superseded: readonly string[] }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "no-seat" };

export interface SeatWriter {
  /** SEAT-INV-3: supersede the live and parked rows, then register a new session under `sessionName`. */
  launchFreshSession(id: SeatId, sessionName: SessionName): SeatLaunchOutcome;
  /** SEAT-INV-4: end the current occupant; `on-purpose` records the intent. */
  recordStop(id: SeatId, intent: StopIntent): SeatWriteOutcome;
  /** Retire the current occupant without a successor. */
  supersedeCurrent(id: SeatId): SeatWriteOutcome;
  /** SEAT-INV-5: move the current occupant's startup status along StartupStatus's table. */
  markStartup(id: SeatId, to: StartupStatus): SeatWriteOutcome;
  /** SEAT-INV-2: attach the seat. A field given as null keeps the stored value (the registry's upsert never clears one). */
  bindTo(id: SeatId, binding: SeatBinding): SeatWriteOutcome;
  /** Record what the identity reconciler observed about the seat; the last observation wins. `no-seat` when the rig has no such seat: nothing is
   *  written (workspaces-pocg.10.5: the store this replaces inserted a verdict for a node row that was gone, which no reader could see). A stored
   *  table that is absent is the caller's failure, not a silent skip: the write throws, as the store's did. */
  recordIdentityVerdict(id: SeatId, verdict: SeatIdentity): SeatWriteOutcome;
  /** Overwrite only the verdict and its reason of the seat's stored observation, every other part as stored. `noop` when the seat has none, or when the
   *  table that would hold it is absent: nothing is written (restore's proof of a mismatch, which never invents an observation). */
  recordIdentityMismatch(id: SeatId, reason: NonNullable<SeatIdentity["reason"]>): SeatWriteOutcome;
  /** Drop every stored observation whose seat is not in `live`, across all rigs, including observations of seats that no longer exist. The
   *  store's prune was global and so is this. An absent table has nothing to drop. */
  keepIdentityVerdictsOnly(live: readonly SeatId[]): void;
  /** TRANSITIONAL (see SeatInventoryFacts.sharesConnectionWith): does this writer write on `handle`'s connection? A caller that calls the writer
   *  inside its own db.transaction asks at construction and refuses a mismatch, so the write is part of its transaction. It stays until the
   *  last transaction owner (today SessionReconciler's reconcile transaction) has moved; its global delete and census is U12d-4, after U12c. */
  sharesConnectionWith(handle: unknown): boolean;
}

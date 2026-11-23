// SeatWriter: the outbound command port of the seat context (workspaces-pocg.23). Coarse, named operations, each atomic in the adapter that
// implements it (the in-memory fake in D1; the SQLite adapter returns in D2 with its connection guard and the U7 event composition). Status moves go through SessionStatus and StartupStatus; there is no generic
// "set the status" and no raw database. An operation is one of: done, a no-op the tables define, refused with a reason, or a seat that does
// not exist.
//
// Not in D1, by design: the event a launch or a stop records. The first consumer of this port reads only; the adopting units that write
// compose the event through the adapter's transaction (appendEventInTransaction) when they take their first write.

import type { SessionName } from "../session-name.js";
import type { StartupStatus } from "../startup-status.js";
import type { SeatBinding, SeatId, StopIntent } from "./seat.js";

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
}

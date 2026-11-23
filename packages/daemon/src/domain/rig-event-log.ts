// The rig event log's persistence, as the domain asks for it (workspaces-pocg.9 U7a).
//
// The log is append-only: one `events` row per RigEvent, a monotonic `seq`, a `createdAt` the store stamps. The domain's own rules about events
// (what a readable payload is, how a damaged one is quarantined as event.delivery_poisoned, the notify envelope, who hears an event after it
// commits) stay in EventBus; this port only keeps and returns rows. It never exposes a database handle and has NO in-transaction append: an event
// that must commit together with another aggregate's write is appended by that aggregate's own adapter inside its transaction, on the shared
// connection, through appendEventInTransaction (adapters/sqlite-rig-event-log.ts), adapter to adapter (build-arch, 2026-11-23).

import type { RigEvent, PersistedEvent } from "./types.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";

/** One stored event, as the log holds it: the payload is still the JSON text it was written as (EventBus decides what is readable). */
export interface StoredEvent {
  seq: number;
  rigId: RigId | null;
  nodeId: NodeId | null;
  type: string;
  payload: string;
  createdAt: string;
}

export interface RigEventLog {
  /** Append one event as its own atomic write and return it with the seq and time the log gave it. */
  append(event: RigEvent): PersistedEvent;
  /** Every stored event after `seq`, oldest first. */
  eventsAfter(seq: number): StoredEvent[];
  /** The stored events of one rig after `seq`, oldest first. */
  eventsForRigAfter(rigId: RigId, seq: number): StoredEvent[];
  /** The newest seq in the log, 0 when it is empty. */
  latestSeq(): number;
  /**
   * TRANSITIONAL (pocg.9; deleted with U12d, which removes the EventBus in-transaction path): true when this log writes through the same
   * connection as `handle`. The guards that refuse an event bus on another connection than their own database ask this.
   */
  sharesConnectionWith(handle: object): boolean;
}

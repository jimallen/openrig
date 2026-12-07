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
import type { Instant, StoredTime } from "./time-values.js";

/** One stored event, as the log holds it: the payload is still the JSON text it was written as (EventBus decides what is readable). */
export interface StoredEvent {
  seq: number;
  rigId: RigId | null;
  nodeId: NodeId | null;
  type: string;
  payload: string;
  createdAt: StoredTime;
}

/**
 * TRANSITIONAL (pocg.9; deleted with U12d together with sharesConnectionWith and EventBus.persistWithinTransaction).
 * Append into the caller's existing transaction on the log's connection; the caller owns begin, commit and rollback.
 * Invariant: the event commits or rolls back with that transaction; the caller must defer notification until after commit.
 * Existing exception (workspaces-9bks): EventBus.emit inside a notify envelope can notify before commit; this port does not notify.
 */
export interface CallerTransactionEventLog {
  appendInCallerTransaction(event: RigEvent): PersistedEvent;
  isInTransaction(): boolean;
  isOpen(): boolean;
  runInTransaction<T>(fn: () => T): T;
  isConnectionSharedBy(peer: { sharesConnectionWith(handle: unknown): boolean }): boolean;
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
  // ---- Question methods (workspaces-pocg.9 U7b): the reads the domain asks of the log, in its own words. Each answers exactly what the SQL it
  // replaced answered; the readers keep their own rules for what a row means (a damaged payload, a window, a supersession).

  /** True when the node has a recorded Stop or UserPromptSubmit hook activity whose eventAt is later than `since` (an ISO string, fixed width). */
  hasAgentBoundarySince(nodeId: NodeId, since: Instant): boolean;
  /** True when the node has a recorded agent.activity whose hook (`activity.rawEvent`) is one of `rawEvents` and whose eventAt is later than `since`. */
  hasAgentActivityOfKindsSince(nodeId: NodeId, rawEvents: readonly string[], since: Instant): boolean;
  /** The payload text of the node's newest `limit` agent.activity events, newest first. */
  recentAgentActivityPayloads(nodeId: NodeId, limit: number): string[];
  /** The node's newest seat.skills_drift_observed event (payload text and the time it was recorded), or undefined. */
  latestSeatSkillsDriftObservation(nodeId: NodeId): { payload: string; createdAt: StoredTime } | undefined;
  /** The rig's seat.fresh_launched events, oldest first: the node column and the payload text. */
  freshLaunchEvents(rigId: RigId): Array<{ nodeId: NodeId | null; payload: string }>;
  /** The restore.started event with exactly this seq, or undefined. */
  restoreStartedEvent(seq: number): StoredEvent | undefined;
  /** The seq of the rig's first restore.started event after `afterSeq`, or undefined. */
  nextRestoreStartedSeq(rigId: RigId, afterSeq: number): number | undefined;
  /** The rig's first restore.completed event after `afterSeq` (and before `beforeSeq` when given), or undefined. */
  firstRestoreCompletedBetween(rigId: RigId, afterSeq: number, beforeSeq: number | undefined): StoredEvent | undefined;
  /** The rig's readable restore.outcome_reconciled events whose payload names this restore attempt, oldest first. */
  restoreReconciliationsOfAttempt(rigId: RigId, attemptId: number): StoredEvent[];
  /** The seqs of the rig's restore.outcome_reconciled events after `afterSeq` (and before `beforeSeq` when given) whose payload is not valid JSON, oldest first. */
  damagedRestoreReconciliationSeqs(rigId: RigId, afterSeq: number, beforeSeq: number | undefined): number[];
  // ---- workspaces-4h0f E1: the questions of the last single-table readers (startup, startup proof, effort, in-place restart, roster, restore
  // reconciliation, post-restart). Each answers exactly what the SQL it replaced answered; the readers keep their own rules for what a
  // row means (a damaged payload, which event of a pair wins).

  /** The node's stored events of these types, newest first; at most `limit` of them when it is given. */
  nodeEventsNewestFirst(nodeId: NodeId, types: readonly string[], limit?: number): StoredEvent[];
  /** The rig's stored events of these types, newest first; at most `limit` of them when it is given. */
  rigEventsNewestFirst(rigId: RigId, types: readonly string[], limit?: number): StoredEvent[];
  /** Every rig's stored events of these types, newest first; at most `limit` of them when it is given. */
  eventsNewestFirst(types: readonly string[], limit?: number): StoredEvent[];
  /** The stored events of these types grouped by node (in node id order), newest first within each node. */
  eventsOfTypesByNode(types: readonly string[]): StoredEvent[];
  /** The rig's newest restore.completed event after `afterSeq`, or undefined. */
  latestRestoreCompletedAfter(rigId: RigId, afterSeq: number): StoredEvent | undefined;
  /** The newest readable restore.outcome_reconciled event of this rig and node whose payload names this restore attempt, or undefined. */
  latestNodeReconciliationOfAttempt(rigId: RigId, nodeId: NodeId, attemptId: number): StoredEvent | undefined;
  /** The seq of the newest restore.outcome_reconciled event of this rig and node after `afterSeq` whose payload is not valid JSON, or undefined. */
  latestDamagedNodeReconciliationSeqAfter(rigId: RigId, nodeId: NodeId, afterSeq: number): number | undefined;
  /**
   * TRANSITIONAL (pocg.9; deleted with U12d, which removes the EventBus in-transaction path): true when this log writes through the same
   * connection as `handle`. The guards that refuse an event bus on another connection than their own database ask this.
   */
  sharesConnectionWith(handle: unknown): boolean;
}

// pocg.9.10 Q1 / U11 Slice 2: the Queue aggregate's persistence, unit-of-work, and event-journal ports.
// SQLite connection-sharing guards live at the adapter composition edge (adapters/sqlite-queue-ports.ts).
import type { QueueTransitionTelemetry } from "./finite-telemetry.js";
import type { SessionNameLookup } from "./session-name-lookup.js";
import type { QueueItems } from "./queue-items.js";
import type { QueueTransitions } from "./queue-transition-log.js";
import type { QueueWakes } from "./queue/queue-wake-repository.js";
import type { SeatAttachmentQuery } from "./seat/seat-reader.js";
import type { WatchdogJobs } from "./watchdog-jobs.js";
import type { ProofReadFs } from "./proof/judgments.js";
import type { WaitingRecoveryOwner } from "./queue/queue-waiting.js";
import type { PersistedEvent, RigEvent } from "./rig-event-types.js";

/**
 * Outbound port for recording Queue aggregate domain events atomically with queue writes,
 * publishing committed events after commit, and observing queue/proof events for wait reminders.
 */
export interface QueueEventJournal {
  /** Persist a Queue domain event inside an active atomic unit (participates in any outer notify envelope). */
  recordInTransaction(event: RigEvent): PersistedEvent;
  /** Persist a nested Queue domain event (dependent reopen / waiter unblock) and register it with any active outer envelope. */
  recordAutoRegisteredInTransaction(event: RigEvent): PersistedEvent;
  /** Execute one atomic Queue mutation under a notification envelope that drains committed rows after commit. */
  runWithEventEnvelope<T>(work: (record: (event: RigEvent) => PersistedEvent) => T): T;
  /** Request post-commit subscriber delivery for a committed Queue event. */
  publishCommitted(event: PersistedEvent): void;
  /** Subscribe to committed queue/proof events for wait-reminder reconciliation. */
  subscribe(listener: (event: PersistedEvent) => void): () => void;
}

/**
 * Outbound unit-of-work port for dynamic multi-port Queue/Outbox/Watchdog mutations
 * (explicitly justified under build-arch's UnitOfWork ruling: multi-port queue writes
 * plus create()'s best-effort wake-intent savepoint).
 */
export interface QueueUnitOfWork {
  /** Run one synchronous atomic Queue mutation across the bound Queue/Outbox/Watchdog ports. */
  execute<T>(work: () => T): T;
  /** Run a best-effort sub-step inside an isolated savepoint so failure rolls back only the sub-step. */
  executeSavepoint<T>(work: () => T): T;
}

export interface QueuePorts {
  sessionNames: SessionNameLookup;
  /** The item reads (workspaces-m0u9). */
  items: QueueItems;
  transitions: QueueTransitions;
  wakes: QueueWakes;
  /** The seat context's answer to "which seat answers this destination, and is it pane-bound" (workspaces-egy6.14). */
  seats: SeatAttachmentQuery;
  watchdogJobs: WatchdogJobs;
  recoveryOwner: WaitingRecoveryOwner;
  /** The finite-telemetry page reader over the same log (Q2c-1). Optional: only the production bundle builds it. */
  telemetry?: QueueTransitionTelemetry | undefined;
  /** Filesystem port for reading proof readiness during queue-wait attention revision checks. */
  proofFs?: ProofReadFs;
  /** Executes dynamic multi-port queue mutations and isolated best-effort savepoints atomically. */
  unitOfWork: QueueUnitOfWork;
}

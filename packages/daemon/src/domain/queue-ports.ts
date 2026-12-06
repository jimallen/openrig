// pocg.9.10 Q1: the Queue aggregate's persistence ports, handed to QueueRepository as one bundle, wired at the composition
// root (startup.ts) and by the test helper. The repository runs these ports' calls inside its own transaction, so each
// one must run on the repository's connection (pocg9-rules, "Same-connection guards"): `assertQueuePortsShare` refuses a
// port built over another handle. It is transitional and goes with the repository's own raw handle (U12d / Q3).
import type { QueueTransitionTelemetry } from "./finite-telemetry.js";
import type { SessionNameLookup } from "./session-name-lookup.js";
import type { QueueItems } from "./queue-items.js";
import type { QueueTransitions } from "./queue-transition-log.js";
import type { QueueWakes } from "./queue-wake-repository.js";
import type { SeatAttachmentQuery } from "./seat/seat-reader.js";
import type { WatchdogJobs } from "./watchdog-jobs.js";
import type { ProofReadFs } from "./proof/judgments.js";
import type { WaitingRecoveryOwner } from "./queue-waiting.js";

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
  telemetry?: QueueTransitionTelemetry;
  /** Filesystem port for reading proof readiness during queue-wait attention revision checks. */
  proofFs?: ProofReadFs;
  /** Executes `fn` inside an atomic synchronous transaction on the queue's backing store. */
  runInTransaction<T>(fn: () => T): T;
  /** Connection identity check for adapter-side composition guards. */
  sharesConnectionWith(handle: unknown): boolean;
  /** Asks a collaborator port whether it writes on this queue bundle's own connection. */
  isConnectionSharedBy(collaborator: { sharesConnectionWith(handle: unknown): boolean }): boolean;
}

export function assertQueuePortsShare(ports: QueuePorts): void {
  if (!ports.isConnectionSharedBy(ports.sessionNames)) {
    throw new Error("QueueRepository: queuePorts.sessionNames must share the repository's database connection");
  }
  if (!ports.isConnectionSharedBy(ports.recoveryOwner)) {
    throw new Error("QueueRepository: queuePorts.recoveryOwner must share the repository's database connection");
  }
  if (!ports.isConnectionSharedBy(ports.watchdogJobs)) {
    throw new Error("QueueRepository: watchdog jobs must use the same database connection as db");
  }
  if (!ports.isConnectionSharedBy(ports.transitions)) {
    throw new Error("QueueRepository: queuePorts.transitions must share the repository's database connection");
  }
  if (!ports.isConnectionSharedBy(ports.items)) {
    throw new Error("QueueRepository: queuePorts.items must share the repository's database connection");
  }
  if (!ports.isConnectionSharedBy(ports.wakes)) {
    throw new Error("QueueRepository: queuePorts.wakes must share the repository's database connection");
  }
  if (ports.telemetry && !ports.isConnectionSharedBy(ports.telemetry)) {
    throw new Error("QueueRepository: queuePorts.telemetry must share the repository's database connection");
  }
}

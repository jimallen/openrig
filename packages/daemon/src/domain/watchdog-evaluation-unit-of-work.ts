// Outbound unit-of-work and transactional event port for WatchdogPolicyEngine
// (workspaces-43k2.33, F214 — mirrors QueueUnitOfWork + QueueEventJournal.runWithEventEnvelope).
//
// Each synchronous evaluation write cluster (jobsRepo + historyLog + watchdog.* event)
// executes inside one `runAtomic` transaction so all mutations commit together or roll back
// together on any mid-way failure, and committed events notify subscribers strictly after commit.

import type { PersistedEvent, RigEvent } from "./rig-event-types.js";

export interface WatchdogEvaluationUnitOfWork {
  runAtomic<T>(work: (recordEvent: (event: RigEvent) => PersistedEvent) => T): T;
}

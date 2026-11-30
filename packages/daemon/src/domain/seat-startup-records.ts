import type { RehydrateSnapshotFacts } from "./rehydrate-snapshot-facts.js";
import type { CeremonyEvidence } from "./health/ceremony-evidence.js";
import type { StartupRigNames } from "./rig-ref.js";
import type { StoredTime } from "./time-values.js";
import type { NodeId } from "./node-id.js";
import type { RigId } from "./rig-id.js";
import type { NodeStartupSnapshot } from "./snapshot-repository.js";

/** A stored context's decoded fields and the exact source text used by launch's hash. */
export type SavedLaunchContext =
  | { kind: "missing" }
  | { kind: "unreadable"; reason: string }
  | { kind: "readable"; projectionEntries: unknown; resolvedStartupFiles: unknown; startupActions: unknown; runtime: string | null;
      projectionText: string; filesText: string; actionsText: string };

/** Snapshot records in selection order. An unreadable snapshot remains visible to the caller. */
export interface StartupSnapshotRecord {
  id: string;
  kind: string;
  createdAt: StoredTime;
  damaged: boolean;
  nodes: unknown;
  contexts: unknown;
}

export type NamedStartupSnapshot =
  | { kind: "missing" }
  | { kind: "unreadable"; rigId: RigId }
  | { kind: "readable"; rigId: RigId; data: unknown };

/** Persisted facts for a seat's startup choices; policy and runtime decisions remain in the domain. */
export interface SeatStartupRecords {
  ownSnapshot(nodeId: NodeId): NodeStartupSnapshot | null;
  launchContext(nodeId: NodeId): SavedLaunchContext;
  hasContext(nodeId: NodeId): boolean;
  snapshotCopies(rigId: RigId): Iterable<StartupSnapshotRecord>;
  namedSnapshot(snapshotId: string): NamedStartupSnapshot;
}

/** Startup readers and their rig store are composed as one unit. */
export interface StartupReadPorts {
  readonly rehydrateSnapshotFacts: RehydrateSnapshotFacts;
  readonly ceremonyEvidence: CeremonyEvidence;
  readonly startupRecords: SeatStartupRecords;
  readonly rigNames: StartupRigNames;
}

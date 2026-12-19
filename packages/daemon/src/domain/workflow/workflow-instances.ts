// workspaces-pocg.9 U9a: the persistence port of the workflow instance (the workflow_instances, workflow_frontier_bindings and workflow_failure_occurrences tables).
// WorkflowInstanceStore (workflow-instance-store.ts) decides: it mints the id, reads the clock, turns a refused write into the named error. This port is what it
// asks of the store, in the domain's words; the SQL, the snake_case row and the legacy-schema probes live in adapters/sqlite-workflow-instances.ts.
//
// Questions about other aggregates that are asked FROM a workflow instance (which instance holds this packet in its frontier, which instances touch a slice's
// packets, what a lifecycle step's trail and packet say) are question families here, on the anchor aggregate's port: no domain file holds a table name.

import type { IdentityProvenance } from "../identity-provenance.js";
import type { QitemId } from "../qitem-id.js";
import type { Instant, StoredTime } from "../time-values.js";
import type { PersistedEvent, RigEvent } from "../rig-event-types.js";
import type { WorkflowSpecWrite } from "./workflow-specs.js";
import type { WorkflowFailureOccurrence, WorkflowFrontierBinding, WorkflowInstance, WorkflowInstanceStatus } from "./workflow-types.js";

/** How a listing treats an instance whose saved JSON columns are damaged (OF-117): refuse it by name, or serve it marked `unreadable`. */
export type DamagePolicy = "refuse" | "mark";

/** A new instance, as the store records it: always `active`, hop count 0, version 0. */
export interface NewWorkflowInstance {
  instanceId: string;
  workflowName: string;
  workflowVersion: string;
  createdBySession: string;
  createdByProvenance: IdentityProvenance | null;
  createdAt: Instant;
  initialFrontier: QitemId[];
  currentStepId: string | null;
  /** FAC1: the rig name the instance binds to; null = unbound. A store older than migration 052 does not hold it. */
  boundRig: string | null;
  lifecycle: { operationKey: string; compiledInputDigest: string; binding: Record<string, unknown> } | null;
}

/** The change one step makes to an instance: its frontier and status, and the optional stamps that ride the same write. */
export interface FrontierChange {
  nextFrontier: QitemId[];
  nextStatus: WorkflowInstanceStatus;
  bumpHopCount: boolean;
  lastContinuationDecision: Record<string, unknown> | null;
  fallbackSynthesis: string | null;
  completedAt: Instant | null;
  /** What happens to the stored current step: kept, emptied, or replaced by `set`. */
  currentStep: "preserve" | "clear" | { set: string };
  /** WF1 FR-5: when set, the write applies only to this version and bumps it. A store older than migration 049 has no version and writes unguarded. */
  expectedVersion: number | undefined;
  /** WF5 FR-4: the resume stamp. A store older than migration 051 does not hold it. */
  resumeStamp: { resumeCount: number; hopsBaseline: number } | undefined;
}

export type FrontierChangeOutcome = "applied" | "version_conflict";

export interface NewFrontierBinding {
  instanceId: string;
  packetId: QitemId;
  stepId: string;
  branchDrive: number;
  hopCount: number;
  hopsBaseline: number;
  createdAt: Instant;
}

export interface NewFailureOccurrence {
  instanceId: string;
  failedPacketId: QitemId;
  stepId: string;
  branchDrive: number;
  hopCount: number;
  hopsBaseline: number;
  failureReason: string | null;
  failedAt: Instant;
}

export type FailureResolution = "resolved" | "not_unresolved" | "unavailable";

/** The live instance that holds a packet in its frontier. */
export interface LiveFrontierHolder {
  instanceId: string;
  workflowName: string;
}

/** The instance as the port reads it: its two times are StoredTime (the shared WorkflowInstance serializes them as the stored text; the store class maps back). */
export type StoredWorkflowInstance = Omit<WorkflowInstance, "createdAt" | "completedAt"> & { createdAt: StoredTime; completedAt: StoredTime | null };
export type StoredFrontierBinding = Omit<WorkflowFrontierBinding, "createdAt"> & { createdAt: StoredTime };
export type StoredFailureOccurrence = Omit<WorkflowFailureOccurrence, "failedAt" | "resolvedAt"> & { failedAt: StoredTime; resolvedAt: StoredTime | null };

/** One instance that touches a slice's packets, as the store holds it. The frontier is the saved text: reading it (and naming damage) is the domain's. */
export interface InstanceTouchingPackets {
  instanceId: string;
  workflowName: string;
  workflowVersion: string;
  status: string;
  currentStepId: string | null;
  currentFrontierJson: string;
  hopCount: number;
  createdAt: StoredTime;
  completedAt: StoredTime | null;
}

/** Stored direct identity provenance on a step-trail closure (workspaces-43k2.81 / workspaces-5w6qr):
 *  - `absent`: column was SQL NULL (or absent on a pre-148 schema) — eligible for queue-transition fallback.
 *  - `valid`: recorded known `IdentityProvenance` — wins directly.
 *  - `invalid`: recorded non-null value that failed `IdentityProvenance` validation — yields no provenance and blocks fallback. */
export type StoredTrailIdentityProvenance =
  | { readonly kind: "absent" }
  | { readonly kind: "valid"; readonly value: IdentityProvenance }
  | { readonly kind: "invalid" };

/** Raw step-trail closure row for lifecycle obligation evaluation (workspaces-43k2.81 F212). */
export interface LifecycleStepClosureFact {
  readonly stepId: string;
  readonly closureReason: string;
  readonly closureEvidenceJson: string | null;
  readonly actorSession: string;
  readonly closedAt: StoredTime;
  readonly priorQitemId: QitemId | null;
  readonly trailIdentityProvenance: StoredTrailIdentityProvenance;
}

/** Raw queue-transition candidate row for a trail's prior packet (workspaces-43k2.81 F212). */
export interface LifecycleQueueTransitionFact {
  readonly transitionId: number;
  readonly qitemId: QitemId;
  readonly state: string;
  readonly actorSession: string | null;
  readonly identityProvenance: IdentityProvenance | null;
}

/** Raw facts from which `domain/lifecycle-obligations.ts` judges obligations and receipt provenance:
 *  step closures (oldest first), candidate queue transitions for their prior packets, and bound frontier packets. */
export interface LifecycleObligationFacts {
  closures: LifecycleStepClosureFact[];
  transitions: LifecycleQueueTransitionFact[];
  packets: { stepId: string; packetId: QitemId; queueState: string | null }[];
}

export interface CommitLifecycleRevisionInput {
  instanceId: string;
  operationKey: string;
  expectedVersion: number;
  workflowVersion: string;
  compiledInputDigest: string;
  binding: Record<string, unknown>;
  generatedSpec: { specId: string; write: WorkflowSpecWrite };
  event: Extract<RigEvent, { type: "workflow.revised" }>;
}

export type CommitLifecycleRevisionOutcome =
  | { outcome: "committed"; event: PersistedEvent; instance: StoredWorkflowInstance }
  | { outcome: "concurrent_operation" }
  | { outcome: "not_found" }
  | { outcome: "version_conflict"; actualVersion: number | null }
  | { outcome: "spec_identity_collision"; cachedSourcePath: string; cachedSourceHash: string };

export interface WorkflowInstances {
  /** WF1/FAC1/WF3 schema features: a store older than the migration that added one lacks it, and a write that needs it is refused by the store class by name. */
  readonly frontierBindingsAvailable: boolean;
  readonly failureOccurrencesAvailable: boolean;

  insert(instance: NewWorkflowInstance): void;
  /** `damage` defaults to "refuse": a saved JSON column that cannot be read is a named refusal. A caller that must keep serving a damaged row (the keepalive skips a damaged frontier with its own reason) asks for "mark". */
  findById(instanceId: string, damage?: DamagePolicy): StoredWorkflowInstance | null;
  findByLifecycleOperationKey(operationKey: string): StoredWorkflowInstance | null;
  listByStatus(status: WorkflowInstanceStatus, damage: DamagePolicy): StoredWorkflowInstance[];
  listAll(damage: DamagePolicy): StoredWorkflowInstance[];
  /** True when the revision applied; false when the instance is not at `expectedVersion` (it progressed). */
  reviseLifecycle(instanceId: string, expectedVersion: number, workflowVersion: string, digest: string, binding: Record<string, unknown>): boolean;
  /** Atomic lifecycle revision commit (workspaces-pocg.9.63, U9 Slice 1): verifies no concurrent operation and matching version, stores the generated spec if absent (refusing hash collision), revises the instance binding, and persists the workflow.revised event in one adapter transaction. */
  commitLifecycleRevision(input: CommitLifecycleRevisionInput): CommitLifecycleRevisionOutcome;
  applyFrontierChange(instanceId: string, change: FrontierChange): FrontierChangeOutcome;

  insertFrontierBinding(binding: NewFrontierBinding): void;
  removeFrontierBinding(instanceId: string, packetId: QitemId): void;
  findFrontierBinding(instanceId: string, packetId: QitemId): StoredFrontierBinding | null;
  listFrontierBindings(instanceId: string): StoredFrontierBinding[];

  insertFailureOccurrence(occurrence: NewFailureOccurrence): void;
  findFailureOccurrence(instanceId: string, occurrenceId: string): StoredFailureOccurrence | null;
  listFailureOccurrences(instanceId: string, status: "unresolved" | "resolved" | undefined): StoredFailureOccurrence[];
  resolveFailureOccurrence(instanceId: string, occurrenceId: string, redrivePacketId: QitemId, resumeDecision: string | null, resolvedAt: Instant): FailureResolution;

  /** WF3 FR-6: the live (active or waiting) instance that holds this packet in its frontier. A store with no workflow tables holds none; any other read failure is raised. */
  findLiveFrontierHolder(packetId: QitemId): LiveFrontierHolder | null;
  /** FAC1: the rig the instance is bound to, or null when it is unbound or unknown. A read that fails is raised: it cannot establish "unbound". */
  findBoundRig(instanceId: string): string | null;
  /** Slice Story: the instances that touch any of these packets (a closure's prior or next packet, or a live frontier), newest first. A store without the tables holds none. */
  findInstancesTouchingPackets(packetIds: string[]): InstanceTouchingPackets[];
  readLifecycleObligationFacts(instanceId: string): LifecycleObligationFacts;

  /** S06: every instance that carries a lifecycle binding, oldest first (created, then id). Damage is marked, not refused: the execution view reads a damaged binding as empty and passes the instance by. A store older than migration 079 holds none. */
  listLifecycleBound(): StoredWorkflowInstance[];
  /** The instance whose lifecycle binding holds a revision receipt of this operation key, with the receipt as the stored text (the caller reads it). A binding that is not valid JSON reads as holding none; `findDamagedBindingNamingOperation` is the guard for that. */
  findRevisionReceipt(operationKey: string): { instanceId: string; receiptJson: string } | null;
  /** OF-168: the first instance (by id) whose lifecycle binding is not valid JSON yet still names this operation key as the daemon wrote it, or null. */
  findDamagedBindingNamingOperation(operationKey: string): string | null;
  /** The instances that hold this packet in a frontier binding, with the instance's bound rig and its lifecycle binding as the stored text (the caller reads it and names damage). More than one is the caller's "ambiguous membership". */
  findFrontierMembership(packetId: QitemId): { stepId: string; instanceId: string; boundRig: string | null; lifecycleBindingJson: string | null }[];
}

// workspaces-pocg.9.66 (S20, U9 Slice 3): outbound atomic persistence port for WorkflowRuntime.
// Keeps WorkflowRuntime's policy (instantiation, stuck-exception recovery, abort, linear/DAG resume,
// and re-routing) pure in domain/ while the SQLite adapter owns the multi-aggregate transactions
// and appendEventInTransaction writes. No db.transaction or begin/commit primitive leaks onto this port.
import type { ClosureReason } from "../hot-potato-enforcer.js";
import type { IdentityProvenance } from "../identity-provenance.js";
import type { QitemId } from "../qitem-id.js";
import type { QueuePriority, QueueState } from "../queue-repository.js";
import type { Instant } from "../time-values.js";
import type { PersistedEvent, RigEvent } from "../rig-event-types.js";
import type { CreateWorkflowInstanceInput } from "./workflow-instance-store.js";
import type { WorkflowExitKind, WorkflowInstanceStatus } from "./workflow-types.js";

export interface CreatedWorkflowPacketResult {
  readonly qitemId: QitemId;
  readonly destinationSession: string;
  readonly nudge: boolean | undefined;
}

export interface WorkflowInstantiationCommit {
  readonly createInstance: CreateWorkflowInstanceInput & { readonly instanceId: string };
  readonly entryPacket: {
    readonly qitemId: QitemId;
    readonly sourceSession: string;
    readonly destinationSession: string;
    readonly body: string;
    readonly priority: "routine" | "urgent";
    readonly tier: string;
    readonly tags: string[];
    readonly summary?: string | undefined;
    readonly evidenceRef?: string | undefined;
    readonly identityProvenance: IdentityProvenance | null;
  };
  readonly bindFrontierStepId?: string | undefined;
  readonly gatePark?: {
    readonly actorSession: string;
    readonly identityProvenance: IdentityProvenance | null;
    readonly packetState: QueueState;
    readonly closureReason: ClosureReason;
    readonly blockedOn: string;
    readonly transitionNote: string;
  } | undefined;
  readonly initialStatus: "active" | "waiting";
  readonly keepalive: {
    readonly targetSession: string;
    readonly registeredBySession: string;
    readonly packetId?: QitemId | undefined;
  };
  readonly event: Extract<RigEvent, { type: "workflow.instantiated" }>;
}

export interface WorkflowInstantiationCommitResult {
  readonly instanceId: string;
  readonly entryPacket: CreatedWorkflowPacketResult;
  readonly persistedEvents: readonly PersistedEvent[];
}

export interface StuckExceptionClosuresCommit {
  readonly closures: readonly {
    readonly qitemId: QitemId;
    readonly actorSession: string;
    readonly packetState: QueueState;
    readonly closureReason: ClosureReason;
    readonly transitionNote: string;
  }[];
}

export interface WorkflowAbortCommit {
  readonly instanceId: string;
  readonly actorSession: string;
  readonly identityProvenance: IdentityProvenance | null;
  readonly reason: string;
  readonly closedAt: Instant;
  readonly expectedVersion: number;
  readonly packetState: QueueState;
  readonly closureReason: WorkflowExitKind;
  readonly instanceStatus: WorkflowInstanceStatus;
  readonly currentStepId: string;
  readonly transitionNote: string;
  readonly packets: readonly {
    readonly packetId: QitemId;
    readonly stepId: string;
    readonly stepRole: string;
  }[];
  readonly event: Extract<RigEvent, { type: "workflow.failed" }>;
}

export interface WorkflowResumeCommit {
  readonly instanceId: string;
  readonly actorSession: string;
  readonly identityProvenance: IdentityProvenance | null;
  readonly expectedVersion: number;
  readonly instanceStatus: WorkflowInstanceStatus;
  readonly redrivePacket: {
    readonly qitemId: QitemId;
    readonly sourceSession: string;
    readonly destinationSession: string;
    readonly body: string;
    readonly priority: "routine" | "urgent";
    readonly tier: string;
    readonly tags: string[];
    readonly chainOfRecord?: QitemId[] | undefined;
  };
  readonly frontierBinding?: {
    readonly stepId: string;
    readonly branchDrive: number;
    readonly hopCount: number;
    readonly hopsBaseline: number;
  };
  readonly resolveOccurrence?: {
    readonly occurrenceId: string;
    readonly decision?: string | undefined;
  };
  readonly closeExceptionPackets: readonly {
    readonly qitemId: QitemId;
    readonly packetState: QueueState;
    readonly closureReason: ClosureReason;
    readonly transitionNote: string;
  }[];
  readonly frontierUpdate: {
    readonly nextFrontier: QitemId[];
    /** Pure domain step-id resolver run inside the transaction after frontier bindings are updated. */
    readonly decideCurrentStepId: (bindings: readonly { readonly stepId: string }[]) => string;
    readonly resumeCount: number;
    readonly hopsBaseline: number;
    readonly lastContinuationDecision?: Record<string, unknown>;
  };
  readonly keepalive: {
    readonly targetSession: string;
    readonly packetId?: QitemId;
  };
  readonly event: Extract<RigEvent, { type: "workflow.resumed" }>;
}

export interface WorkflowResumeCommitResult {
  readonly createdPacket: CreatedWorkflowPacketResult;
  readonly exceptionItemsClosed: number;
  readonly persistedEvents: readonly PersistedEvent[];
}

export interface WorkflowRouteCommit {
  readonly instanceId: string;
  readonly oldPacketId: QitemId;
  readonly actorSession: string;
  readonly identityProvenance: IdentityProvenance | null;
  readonly toSession: string;
  readonly expectedVersion: number;
  readonly instanceStatus: WorkflowInstanceStatus;
  readonly closeOldPacket: {
    readonly packetState: QueueState;
    readonly closureReason: ClosureReason;
    readonly transitionNote: string;
  };
  readonly newPacket: {
    readonly qitemId: QitemId;
    readonly sourceSession: string;
    readonly destinationSession: string;
    readonly body: string;
    readonly priority: QueuePriority;
    readonly tier: string;
    readonly tags: string[];
    readonly chainOfRecord: QitemId[];
    readonly summary?: string | undefined;
    readonly evidenceRef?: string | undefined;
    readonly targetRepo?: string | undefined;
  };
  readonly repark?: {
    readonly packetState: QueueState;
    readonly closureReason: ClosureReason;
    readonly blockedOn: string;
    readonly transitionNote: string;
    readonly wakeAfterSeconds?: number | undefined;
    readonly wakeMaxSeconds?: number | undefined;
    readonly wakeMessage?: string | undefined;
  } | undefined;
  readonly rebindFrontier?: {
    readonly stepId: string;
    readonly branchDrive: number;
    readonly hopCount: number;
    readonly hopsBaseline: number;
  } | undefined;
  readonly nextFrontier: QitemId[];
  /** Pure domain step-id resolver run inside the transaction after frontier bindings are updated. */
  readonly decideCurrentStepId: (bindings: readonly { readonly stepId: string }[]) => string;
  readonly keepalivePacketScoped: boolean;
  readonly event: Extract<RigEvent, { type: "workflow.routing_table_changed" }>;
}

export interface WorkflowRouteCommitResult {
  readonly createdPacket: CreatedWorkflowPacketResult;
  readonly persistedEvents: readonly PersistedEvent[];
}

export interface WorkflowRuntimeCommitter {
  commitInstantiation(commit: WorkflowInstantiationCommit): WorkflowInstantiationCommitResult;
  commitStuckExceptionClosures(prepare: () => StuckExceptionClosuresCommit): readonly PersistedEvent[];
  commitAbort(prepare: () => WorkflowAbortCommit): readonly PersistedEvent[];
  commitResume(prepare: () => WorkflowResumeCommit): WorkflowResumeCommitResult;
  commitRoute(prepare: () => WorkflowRouteCommit): WorkflowRouteCommitResult;
}

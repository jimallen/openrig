// PL-004 Phase D: workflow instance store.
//
// Owns the decisions on workflow instances (the id, the clock, the named
// error for a refused write). The table, the saved frontier text and the
// legacy-schema probes are the WorkflowInstances port's (workflow-instances.ts;
// SQLite in adapters/sqlite-workflow-instances.ts). Survives daemon restart
// without filesystem reconciliation: the store is read directly.

import { ulid } from "ulid";
import type { IdentityProvenance } from "../identity-provenance.js";
import type { QitemId } from "../qitem-id.js";
import { instantOf, type Instant } from "../time-values.js";
import type { PersistedEvent } from "../rig-event-types.js";
import type { CommitLifecycleRevisionInput, DamagePolicy, FrontierChange, StoredFailureOccurrence, StoredFrontierBinding, StoredWorkflowInstance, WorkflowInstances } from "./workflow-instances.js";
import { WorkflowSpecError } from "./workflow-spec-cache.js";
import type {
  WorkflowFailureOccurrence,
  WorkflowFrontierBinding,
  WorkflowInstance,
  WorkflowInstanceStatus,
} from "./workflow-types.js";

export interface CreateWorkflowInstanceInput {
  /** Optional pre-minted instance id (used by WorkflowRuntime.instantiate so entry packet data is pure before commit). */
  instanceId?: string;
  workflowName: string;
  workflowVersion: string;
  createdBySession: string;
  createdByProvenance?: IdentityProvenance | null;
  initialFrontier?: QitemId[];
  /** R2: durable current-step binding set at instantiate time. */
  currentStepId?: string;
  /**
   * OPR.0.4.6.FAC1: the rig NAME this instance binds to (already
   * resolved by the runtime: targetRig override ?? spec.target.rig).
   * null/absent = unbound (today's behavior byte-identical).
   */
  boundRig?: string | null;
  lifecycle?: {
    operationKey: string;
    compiledInputDigest: string;
    binding: Record<string, unknown>;
  } | undefined;
}

export class WorkflowInstanceError extends Error {
  public readonly code: string;
  public readonly details: Record<string, unknown> | undefined;
  constructor(
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.code = code;
    this.details = details;
    this.name = "WorkflowInstanceError";
  }
}

/** Guard every write that uses the saved version as a concurrency token. */
export function requireWorkflowInstanceVersion(instance: WorkflowInstance): number {
  if (typeof instance.version === "number") return instance.version;
  throw new WorkflowInstanceError("instance_version_conflict", `Workflow instance ${instance.instanceId} has an unreadable stored version; repair it before writing.`, { instanceId: instance.instanceId });
}

/** The caller's `currentStepId` option as the port's change: absent or "preserve" keeps the step, "clear" empties it, any other text replaces it. */
function currentStepChange(option: string | undefined): FrontierChange["currentStep"] {
  if (option === undefined || option === "preserve") return "preserve";
  if (option === "clear") return "clear";
  return { set: option };
}

/** The shared types the routes and JSON carry: a time serializes as the text the store holds. */
function sharedInstance(s: StoredWorkflowInstance): WorkflowInstance {
  return { ...s, createdAt: s.createdAt.text, completedAt: s.completedAt?.text ?? null };
}
function sharedBinding(s: StoredFrontierBinding): WorkflowFrontierBinding {
  return { ...s, createdAt: s.createdAt.text };
}
function sharedOccurrence(s: StoredFailureOccurrence): WorkflowFailureOccurrence {
  return { ...s, failedAt: s.failedAt.text, resolvedAt: s.resolvedAt?.text ?? null };
}

export class WorkflowInstanceStore {
  private readonly instances: WorkflowInstances;
  private readonly now: () => Date;
  constructor(
    instances: WorkflowInstances,
    now: () => Date = () => new Date(),
  ) {
    this.instances = instances;
    this.now = now;
  }

  create(input: CreateWorkflowInstanceInput): WorkflowInstance {
    const instanceId = input.instanceId ?? ulid();
    this.instances.insert({
      instanceId,
      workflowName: input.workflowName,
      workflowVersion: input.workflowVersion,
      createdBySession: input.createdBySession,
      createdByProvenance: input.createdByProvenance ?? null,
      createdAt: instantOf(this.now()),
      initialFrontier: input.initialFrontier ?? [],
      currentStepId: input.currentStepId ?? null,
      boundRig: input.boundRig ?? null,
      lifecycle: input.lifecycle ?? null,
    });
    return this.getByIdOrThrow(instanceId);
  }

  getById(instanceId: string): WorkflowInstance | null {
    const found = this.instances.findById(instanceId);
    return found ? sharedInstance(found) : null;
  }

  getByIdOrThrow(instanceId: string): WorkflowInstance {
    const inst = this.getById(instanceId);
    if (!inst) {
      throw new WorkflowInstanceError(
        "instance_not_found",
        `workflow instance ${instanceId} not found`,
        { instanceId },
      );
    }
    return inst;
  }

  getByLifecycleOperationKey(operationKey: string): WorkflowInstance | null {
    const found = this.instances.findByLifecycleOperationKey(operationKey);
    return found ? sharedInstance(found) : null;
  }

  /** The steps this instance closed as done or handed off: the closures the lifecycle obligation facts already read, kept to those two reasons. */
  listCompletedStepIds(instanceId: string): string[] {
    return this.instances.readLifecycleObligationFacts(instanceId).closures
      .filter((closure) => closure.closureReason === "done" || closure.closureReason === "handoff")
      .map((closure) => closure.stepId);
  }

  /** The instance whose lifecycle binding holds a revision receipt of this operation key, with the receipt text; null when none does. */
  findRevisionReceipt(operationKey: string): { instanceId: string; receiptJson: string } | null {
    return this.instances.findRevisionReceipt(operationKey);
  }

  /** OF-168: the first instance whose damaged lifecycle binding still names this operation key, or null. */
  findDamagedBindingNamingOperation(operationKey: string): string | null {
    return this.instances.findDamagedBindingNamingOperation(operationKey);
  }

  /** Caller wraps cache/binding/receipt/event in one transaction. No packet or trail is rewritten. */
  reviseLifecycle(instanceId: string, expectedVersion: number, workflowVersion: string, digest: string, binding: Record<string, unknown>): void {
    if (!this.instances.reviseLifecycle(instanceId, expectedVersion, workflowVersion, digest, binding)) {
      throw new WorkflowInstanceError("instance_version_conflict", "Instance progressed during revision; inspect it again.", { instanceId, expectedVersion });
    }
  }

  /** Atomic lifecycle revision commit: maps adapter refusals to domain errors and returns the committed event + updated instance so callers notify subscribers after commit. */
  commitLifecycleRevision(input: CommitLifecycleRevisionInput): { event: PersistedEvent; instance: WorkflowInstance } {
    const result = this.instances.commitLifecycleRevision(input);
    switch (result.outcome) {
      case "committed":
        return { event: result.event, instance: sharedInstance(result.instance) };
      case "concurrent_operation":
        throw new WorkflowInstanceError("lifecycle_revision_conflict", "Operation committed concurrently; recover its exact key before another attempt.");
      case "not_found":
        throw new WorkflowInstanceError("instance_not_found", `workflow instance ${input.instanceId} not found`, { instanceId: input.instanceId });
      case "version_conflict":
        throw new WorkflowInstanceError(
          "lifecycle_revision_conflict",
          "The instance progressed since inspection. Inspect again before choosing a revision.",
          { expectedVersion: input.expectedVersion, actualVersion: result.actualVersion },
        );
      case "spec_identity_collision":
        throw new WorkflowSpecError(
          "generated_spec_identity_collision",
          `generated workflow ${input.generatedSpec.write.name}@${input.generatedSpec.write.version} already names different source bytes`,
          {
            sourcePath: input.generatedSpec.write.sourcePath,
            sourceHash: input.generatedSpec.write.sourceHash,
            cachedSourcePath: result.cachedSourcePath,
            cachedSourceHash: result.cachedSourceHash,
          },
        );
    }
  }

  bindFrontierPacket(input: {
    instanceId: string;
    packetId: QitemId;
    stepId: string;
    branchDrive?: number;
    hopCount?: number;
    hopsBaseline?: number;
  }): WorkflowFrontierBinding {
    if (!this.instances.frontierBindingsAvailable) {
      throw new WorkflowInstanceError("frontier_bindings_unavailable", "packet-addressed workflow state requires migration 079");
    }
    this.instances.insertFrontierBinding({
      instanceId: input.instanceId,
      packetId: input.packetId,
      stepId: input.stepId,
      branchDrive: input.branchDrive ?? 0,
      hopCount: input.hopCount ?? 0,
      hopsBaseline: input.hopsBaseline ?? 0,
      createdAt: instantOf(this.now()),
    });
    const binding = this.getFrontierBinding(input.instanceId, input.packetId);
    if (!binding) {
      throw new Error(`inserted frontier binding ${input.packetId} missing for instance ${input.instanceId}`);
    }
    return binding;
  }

  removeFrontierBinding(instanceId: string, packetId: QitemId): void {
    this.instances.removeFrontierBinding(instanceId, packetId);
  }

  getFrontierBinding(instanceId: string, packetId: QitemId): WorkflowFrontierBinding | null {
    const found = this.instances.findFrontierBinding(instanceId, packetId);
    return found ? sharedBinding(found) : null;
  }

  listFrontierBindings(instanceId: string): WorkflowFrontierBinding[] {
    return this.instances.listFrontierBindings(instanceId).map(sharedBinding);
  }

  recordFailureOccurrence(input: {
    instanceId: string;
    failedPacketId: QitemId;
    stepId: string;
    branchDrive?: number;
    hopCount?: number;
    hopsBaseline?: number;
    failureReason?: string | null;
  }): WorkflowFailureOccurrence {
    if (!this.instances.failureOccurrencesAvailable) {
      throw new WorkflowInstanceError("failure_occurrences_unavailable", "branch-local workflow recovery requires migration 079");
    }
    this.instances.insertFailureOccurrence({
      instanceId: input.instanceId,
      failedPacketId: input.failedPacketId,
      stepId: input.stepId,
      branchDrive: input.branchDrive ?? 0,
      hopCount: input.hopCount ?? 0,
      hopsBaseline: input.hopsBaseline ?? 0,
      failureReason: input.failureReason ?? null,
      failedAt: instantOf(this.now()),
    });
    const occurrence = this.getFailureOccurrence(input.instanceId, input.failedPacketId);
    if (!occurrence) {
      throw new Error(`inserted failure occurrence ${input.failedPacketId} missing for instance ${input.instanceId}`);
    }
    return occurrence;
  }

  getFailureOccurrence(instanceId: string, occurrenceId: string): WorkflowFailureOccurrence | null {
    const found = this.instances.findFailureOccurrence(instanceId, occurrenceId);
    return found ? sharedOccurrence(found) : null;
  }

  listFailureOccurrences(instanceId: string, status?: "unresolved" | "resolved"): WorkflowFailureOccurrence[] {
    return this.instances.listFailureOccurrences(instanceId, status).map(sharedOccurrence);
  }

  resolveFailureOccurrence(instanceId: string, occurrenceId: string, redrivePacketId: QitemId, resumeDecision?: string): void {
    const outcome = this.instances.resolveFailureOccurrence(instanceId, occurrenceId, redrivePacketId, resumeDecision ?? null, instantOf(this.now()));
    if (outcome === "not_unresolved") {
      throw new WorkflowInstanceError(
        "failure_occurrence_not_unresolved",
        `failure occurrence ${occurrenceId} is not unresolved for instance ${instanceId}`,
        { instanceId, occurrenceId },
      );
    }
  }

  /** OF-117: `damage` "refuse" (default) throws UnreadableRowError for an instance whose saved JSON columns are damaged;
   *  "mark" serves it with `unreadable: [columns]` (frontier read as empty BECAUSE of that), for listings and sweeps that
   *  name the instance and move on to the others. */
  listByStatus(status: WorkflowInstanceStatus, damage: DamagePolicy = "refuse"): WorkflowInstance[] {
    return this.instances.listByStatus(status, damage).map(sharedInstance);
  }

  listAll(damage: DamagePolicy = "refuse"): WorkflowInstance[] {
    return this.instances.listAll(damage).map(sharedInstance);
  }

  /**
   * Update frontier + status atomically. Caller is responsible for
   * wrapping in a transaction when this needs to compose with other
   * mutations (e.g., workflow-projector folds this into the
   * close + create + frontier-update transaction).
   */
  updateFrontier(
    instanceId: string,
    nextFrontier: QitemId[],
    nextStatus: WorkflowInstanceStatus,
    opts: {
      bumpHopCount?: boolean;
      lastContinuationDecision?: Record<string, unknown> | null;
      fallbackSynthesis?: string | null;
      completedAt?: Instant | null;
      /**
       * R2: explicit next current_step_id. When provided, OVERWRITES
       * the column (including to NULL by passing the empty string for
       * "clear"). When omitted, current_step_id is preserved (the
       * frontier packet is reused, e.g., on waiting). To clear pass
       * the symbol "clear-current-step" (typed as the literal below).
       */
      currentStepId?: string;
      /**
       * OPR.0.4.6.WF1 FR-5 — the optimistic-concurrency guard. When
       * provided, the UPDATE is qualified `WHERE version = ?` and bumps
       * `version = version + 1`; zero rows changed throws the
       * structured `instance_version_conflict` naming expected/actual
       * (the caller's transaction rolls back whole). When omitted,
       * legacy unguarded behavior (no version read, no bump) — the
       * projector ALWAYS provides it.
       */
      expectedVersion?: number;
      /**
       * OPR.0.4.6.WF5 FR-4 — the resume stamp: sets the recorded
       * redrive count AND the livelock-rail hops baseline atomically
       * with the frontier rebind. Only resume() passes it.
       */
      resumeStamp?: { resumeCount: number; hopsBaseline: number };
    } = {},
  ): void {
    const outcome = this.instances.applyFrontierChange(instanceId, {
      nextFrontier,
      nextStatus,
      bumpHopCount: opts.bumpHopCount ?? false,
      lastContinuationDecision: opts.lastContinuationDecision ?? null,
      fallbackSynthesis: opts.fallbackSynthesis ?? null,
      completedAt: opts.completedAt ?? null,
      currentStep: currentStepChange(opts.currentStepId),
      expectedVersion: opts.expectedVersion,
      resumeStamp: opts.resumeStamp,
    });
    if (outcome === "version_conflict") {
      const current = this.getById(instanceId);
      const expectedVersion: unknown = opts.expectedVersion;
      const actualVersion: unknown = current?.version;
      const expectedLabel = typeof expectedVersion === "number" ? String(expectedVersion) : "(unavailable)";
      const actualLabel = current === null ? "(instance missing)" : typeof actualVersion === "number" ? String(actualVersion) : "(unavailable)";
      throw new WorkflowInstanceError(
        "instance_version_conflict",
        `workflow instance ${instanceId} advanced concurrently: expected version ${expectedLabel}, actual ${actualLabel} — the losing writer's transaction rolls back whole; re-read and re-project against current state`,
        {
          instanceId,
          expectedVersion: typeof expectedVersion === "number" ? expectedVersion : undefined,
          actualVersion: typeof actualVersion === "number" ? actualVersion : null,
        },
      );
    }
  }
}

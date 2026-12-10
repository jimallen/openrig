// PL-004 Phase D: workflow step trail log (append-only).
//
// Owns inserts into workflow_step_trails. Append-only at the API
// surface: only `record()` is exposed. UPDATE/DELETE/remove are not
// methods — direct SQL could mutate but is a contract violation
// enforced at this domain boundary (per PRD § L4 Workflow Runtime).
//
// Pattern mirrors Phase C's WatchdogHistoryLog and Phase A's
// QueueTransitionLog.

import { ulid } from "ulid";
import type { IdentityProvenance } from "../identity-provenance.js";
import type { StoredStepTrail, WorkflowStepTrails } from "./workflow-step-trails.js";
import type { Instant } from "../time-values.js";
import type { WorkflowExitKind, WorkflowStepTrailEntry } from "./workflow-types.js";
import type { QitemId } from "../qitem-id.js";

export interface WorkflowStepTrailRecordInput {
  instanceId: string;
  stepId: string;
  stepRole: string;
  closedAt: Instant;
  closureReason: WorkflowExitKind;
  closureEvidence?: Record<string, unknown> | null;
  actorSession: string;
  identityProvenance?: IdentityProvenance | null;
  /** null for terminal closures (`done`, `failed`, `waiting`). */
  nextQitemId?: QitemId | null;
  priorQitemId: QitemId;
}

/** The shared entry the routes and JSON carry: the closed time serializes as the stored text. */
function sharedEntry(stored: StoredStepTrail): WorkflowStepTrailEntry {
  return { ...stored, closedAt: stored.closedAt.text };
}

export class WorkflowStepTrailLog {
  private readonly trails: WorkflowStepTrails;
  constructor(trails: WorkflowStepTrails) {
    this.trails = trails;
  }

  /**
   * Append a step trail entry. Returns the persisted entry. Designed
   * to compose inside an outer caller-managed transaction (used by
   * workflow-projector for the transactional-scribe contract).
   */
  record(input: WorkflowStepTrailRecordInput): WorkflowStepTrailEntry {
    const entry = {
      trailId: ulid(),
      instanceId: input.instanceId,
      stepId: input.stepId,
      stepRole: input.stepRole,
      closedAt: input.closedAt,
      closureReason: input.closureReason,
      closureEvidence: input.closureEvidence ?? null,
      actorSession: input.actorSession,
      identityProvenance: input.identityProvenance ?? null,
      nextQitemId: input.nextQitemId ?? null,
      priorQitemId: input.priorQitemId,
    };
    this.trails.append(entry);
    return { ...entry, closedAt: entry.closedAt };
  }

  listForInstance(instanceId: string, limit = 50): WorkflowStepTrailEntry[] {
    return this.trails.listNewestFirst(instanceId, limit).map(sharedEntry);
  }

  /**
   * Oldest first, in the order the rows were recorded. rowid follows
   * inserts in this append-only table, so the order holds even when
   * closed_at does not move forward.
   */
  listForInstanceInAppendOrder(instanceId: string): WorkflowStepTrailEntry[] {
    return this.trails.listInAppendOrder(instanceId).map(sharedEntry);
  }

  countForInstance(instanceId: string): number {
    return this.trails.count(instanceId);
  }
}

// workspaces-pocg.9 U9a: the persistence port of the workflow step trail (the append-only workflow_step_trails table). WorkflowStepTrailLog
// (workflow-step-trail-log.ts) mints the entry; this port is what it asks of the store. It has no update and no delete: a trail is only ever appended.

import type { QitemId } from "../qitem-id.js";
import type { Instant, StoredTime } from "../time-values.js";
import type { WorkflowStepTrailEntry } from "./workflow-types.js";

/** A trail entry to append: the closed time is an Instant the log minted from its clock. */
export type NewStepTrail = Omit<WorkflowStepTrailEntry, "closedAt"> & { closedAt: Instant };
/** A trail entry as the port reads it: `closedAt` is a StoredTime (the shared entry serializes the stored text; the log maps back). */
export type StoredStepTrail = Omit<WorkflowStepTrailEntry, "closedAt"> & { closedAt: StoredTime };

export interface WorkflowStepTrails {
  append(entry: NewStepTrail): void;
  /** Newest first, at most `limit`. */
  listNewestFirst(instanceId: string, limit: number): StoredStepTrail[];
  /** Oldest first, in the order the entries were recorded (which holds even when the closed time does not move forward). */
  listInAppendOrder(instanceId: string): StoredStepTrail[];
  count(instanceId: string): number;
  /** Each closed packet and the step that closed it (a packet closed twice keeps the later entry the caller sees last). A store with no trail table answers empty. */
  listPriorPacketSteps(instanceId: string): { priorQitemId: QitemId; stepId: string }[];
  /** Trail entries whose prior_qitem_id matches `priorQitemId`, newest first (workspaces-q0ygw.3.3, workflow-backed acceptance verdict lookup). */
  listByPriorQitemId?(priorQitemId: QitemId): StoredStepTrail[];
}

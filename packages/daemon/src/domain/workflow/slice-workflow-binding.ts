// Slice Story View v1 — slice → workflow instance binding helper.
//
// Given a slice's qitem set, find the workflow instance(s) that touch any of
// those qitems. Two signals (UNION), asked of the WorkflowInstances port
// (adapters/sqlite-workflow-instances.ts holds the SQL):
//
//   1. a step closure whose prior or next packet is a slice qitem
//      → the instance has historically touched this slice
//   2. a live frontier that names a slice qitem
//      → the instance is currently active on a slice qitem
//
// The store answers newest first. v1 picks the most-recent instance when
// multiple bind to the slice (per PRD: "when a slice has more than one
// workflow instance, v1 picks the most recent or surfaces a 'multiple
// instances' indicator; driver picks the exact UX with review at audit
// time"). The multiple-instance indicator is exposed via the
// `additionalInstanceIds` field so the UI can surface a "+N more" hint
// without losing data.
//
// MVP single-host context: this runs ad-hoc per slice detail fetch; not
// cached. The detail projector itself caches at the slice indexer's TTL
// boundary.

import type { InstanceTouchingPackets, WorkflowInstances } from "../workflow-instances.js";

export interface SliceWorkflowBinding {
  /** The most recent workflow_instance touching the slice's qitem set. */
  instanceId: string;
  workflowName: string;
  workflowVersion: string;
  status: string;
  currentStepId: string | null;
  /** Frontier qitem_ids parsed from the JSON column. */
  currentFrontier: string[];
  hopCount: number;
  createdAt: string;
  completedAt: string | null;
  /** OF-146: set only when the saved frontier is not a readable list. `currentFrontier` is then `[]` BECAUSE of that, not
   *  because the instance has no live step: a reader must not treat it as "no live step". */
  unreadable?: string[];
}

export interface SliceWorkflowBindingResult {
  primary: SliceWorkflowBinding | null;
  /** Other instances touching the slice; surfaced for "+N more" UI. */
  additionalInstanceIds: string[];
}

export function findSliceWorkflowBinding(
  instances: WorkflowInstances,
  qitemIds: string[],
): SliceWorkflowBindingResult {
  if (qitemIds.length === 0) return { primary: null, additionalInstanceIds: [] };
  // The store answers newest first; the first is the primary and the rest are the "+N more".
  const rows = instances.findInstancesTouchingPackets(qitemIds);
  if (rows.length === 0) return { primary: null, additionalInstanceIds: [] };
  const primary = rowToBinding(rows[0]!);
  const additional = rows.slice(1).map((r) => r.instanceId);
  return { primary, additionalInstanceIds: additional };
}

function rowToBinding(row: InstanceTouchingPackets): SliceWorkflowBinding {
  let frontier: string[] = [];
  let unreadable = false;
  try {
    const parsed: unknown = JSON.parse(row.currentFrontierJson);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === "string")) frontier = parsed as string[];
    else unreadable = true;
  } catch {
    // malformed JSON: served with an empty frontier AND marked, so the bound workflow_name + status still render and the
    // damage is not mistaken for "no live step".
    unreadable = true;
  }
  return {
    instanceId: row.instanceId,
    workflowName: row.workflowName,
    workflowVersion: row.workflowVersion,
    status: row.status,
    currentStepId: row.currentStepId,
    currentFrontier: frontier,
    hopCount: row.hopCount,
    createdAt: row.createdAt.text,
    completedAt: row.completedAt?.text ?? null,
    ...(unreadable ? { unreadable: ["current_frontier_json"] } : {}),
  };
}

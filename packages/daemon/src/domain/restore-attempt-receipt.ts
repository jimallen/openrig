import type { RigEventLog } from "./rig-event-log.js";
import type { RestoreExcludedNode, RestoreNodeResult, RestoreResult, RestoreRigResult, RestoreSnapshotSelection } from "./restore-result.js";
import { rollupRestoreRigResult } from "./restore-orchestrator.js";
import type { LogicalId } from "./logical-id.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";

export interface RestoreAttemptReceipt {
  ok: true;
  attemptId: number;
  rigId: RigId;
  snapshotSelection: RestoreSnapshotSelection | null;
  intendedRoster: { nodeId: NodeId; logicalId: LogicalId }[];
  excludedNodes: RestoreExcludedNode[];
  originalResult: RestoreResult;
  reconciliations: {
    nodeId: NodeId;
    from: "failed" | "attention_required";
    to: "operator_recovered";
    evidence: unknown;
    seq: number;
    createdAt: string;
  }[];
  currentNodes: RestoreNodeResult[];
  unresolvedIntendedSeats: RestoreNodeResult[];
  currentIntendedSetVerdict: RestoreRigResult;
}

export type RestoreAttemptReceiptOutcome = RestoreAttemptReceipt | {
  ok: false;
  code: "attempt_not_found" | "attempt_wrong_rig" | "attempt_incomplete" | "attempt_corrupt";
  message: string;
};


/** Fold append-only restore events into the current attempt view. No row is
 * written and the original restore.completed payload is returned untouched. */
export function deriveRestoreAttemptReceipt(
  events: RigEventLog,
  rigId: RigId,
  attemptId: number,
): RestoreAttemptReceiptOutcome {
  const startedRow = events.restoreStartedEvent(attemptId);
  if (!startedRow) return { ok: false, code: "attempt_not_found", message: `Restore attempt ${String(attemptId)} not found` };
  if (startedRow.rigId !== rigId) {
    const message = startedRow.rigId === null
      ? `Restore attempt ${String(attemptId)} has no recorded rig; expected rig ${rigId}`
      : `Restore attempt ${String(attemptId)} belongs to rig ${startedRow.rigId}, not ${rigId}`;
    return { ok: false, code: "attempt_wrong_rig", message };
  }
  const nextSeq = events.nextRestoreStartedSeq(rigId, attemptId);
  const completedRow = events.firstRestoreCompletedBetween(rigId, attemptId, nextSeq);
  if (!completedRow) {
    return { ok: false, code: "attempt_incomplete", message: `Restore attempt ${String(attemptId)} has no terminal completion event` };
  }

  try {
    const started = JSON.parse(startedRow.payload) as {
      snapshotSelection?: RestoreSnapshotSelection;
      intendedRoster?: { nodeId: NodeId; logicalId: LogicalId }[];
      excludedNodes?: RestoreExcludedNode[];
    };
    const completed = JSON.parse(completedRow.payload) as { result: RestoreResult };
    const originalResult = completed.result;
    const intendedRoster = started.intendedRoster ?? originalResult.intendedRoster ?? originalResult.nodes.map((node) => ({ nodeId: node.nodeId, logicalId: node.logicalId }));
    const intendedIds = new Set(intendedRoster.map((node) => node.nodeId));
    // OF-143: `json_extract` over a damaged payload raises for the WHOLE scan, so one damaged reconciliation event of ANOTHER
    // attempt refused this attempt's receipt. Only readable payloads are matched by attempt here. A damaged event cannot say
    // which attempt it belongs to, but its position can: a reconciliation is written while its attempt is the latest, so an
    // event of this attempt lies between this restore.started and the next one. A damaged event in that window may be a
    // reconciliation of THIS attempt: the receipt refuses by name (it would otherwise report that seat as unresolved). One
    // outside the window belongs to another attempt and is not this receipt's business.
    const reconciliationRows = events.restoreReconciliationsOfAttempt(rigId, attemptId);
    const damagedInWindow = events.damagedRestoreReconciliationSeqs(rigId, attemptId, nextSeq).map((seq) => ({ seq }));
    if (damagedInWindow.length > 0) {
      return { ok: false, code: "attempt_corrupt", message: `Restore attempt ${String(attemptId)} could not be decoded: saved events row ${damagedInWindow.map((row) => row.seq).join(", ")} (restore.outcome_reconciled written during this attempt) is not readable JSON, so which seats were reconciled is unknown. Repair or remove the event row.` };
    }
    const reconciliations = reconciliationRows.flatMap((row) => {
      const event = JSON.parse(row.payload) as { nodeId: NodeId; from: "failed" | "attention_required"; to: "operator_recovered"; evidence: unknown };
      return intendedIds.has(event.nodeId) ? [{ ...event, seq: row.seq, createdAt: row.createdAt.text }] : [];
    });
    const recovered = new Set(reconciliations.map((event) => event.nodeId));
    const originalByNode = new Map(originalResult.nodes.map((node) => [node.nodeId, node]));
    const currentNodes = intendedRoster.map((intended) => {
      const node = originalByNode.get(intended.nodeId) ?? {
        nodeId: intended.nodeId,
        logicalId: intended.logicalId,
        status: "failed" as const,
        error: "No restore outcome was recorded for this intended seat.",
      };
      return recovered.has(node.nodeId) ? { ...node, status: "operator_recovered" as const } : { ...node };
    });
    const unresolvedIntendedSeats = currentNodes.filter((node) => (
      node.status === "failed" || node.status === "attention_required" || node.status === "awaiting-decision"
    ));
    return {
      ok: true,
      attemptId,
      rigId,
      snapshotSelection: started.snapshotSelection ?? originalResult.snapshotSelection ?? null,
      intendedRoster,
      excludedNodes: started.excludedNodes ?? originalResult.excludedNodes ?? [],
      originalResult,
      reconciliations,
      currentNodes,
      unresolvedIntendedSeats,
      currentIntendedSetVerdict: rollupRestoreRigResult(currentNodes),
    };
  } catch (error) {
    return { ok: false, code: "attempt_corrupt", message: `Restore attempt ${String(attemptId)} could not be decoded: ${(error as Error).message}` };
  }
}

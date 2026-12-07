import type { QitemId } from "../qitem-id.js";
import type { TimeText } from "../time-values.js";

/** Facts used to understand a handoff family and its workflow receipts. */
export interface CeremonyLineageMember {
  qitemId: QitemId;
  handedOffFrom: string | null;
  tags: string[];
}

export interface CeremonyWorkflowReceipt {
  trailId: string;
  instanceId: string;
  stepId: string;
  qitemId: QitemId;
  closureReason: string;
  actor: string;
  at: TimeText;
  evidence: unknown;
}

export interface CeremonyEvidence {
  lineageMember(id: QitemId): CeremonyLineageMember | null;
  workflowReceipts(memberIds: readonly QitemId[], windowStart: string, windowEnd: string): CeremonyWorkflowReceipt[];
}

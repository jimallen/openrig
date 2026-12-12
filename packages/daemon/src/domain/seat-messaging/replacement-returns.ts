import type { TargetNode } from "./target-node.js";
import type { MessageId } from "./ports.js";

/** A return cohort belongs to the retired node, or to the legacy seat and generation when no node was recorded. */
export interface ReplacementReturnMember {
  readonly id: MessageId;
  readonly target: TargetNode;
  readonly seat: string;
  readonly generation: string | null;
  readonly sender: string;
  readonly verdict: "absent" | "unknown";
}

export interface ReplacementReturnItem {
  readonly qitemId: string;
  readonly sender: string;
  readonly seat: string;
  readonly absent: ReadonlyArray<{ readonly id: string; readonly body: string }>;
  readonly unknown: ReadonlyArray<{ readonly id: string; readonly body: string }>;
}

/** Row settlement, enrolment and creation at the seal share one unit of work. */
export interface ReplacementReturns {
  settle(member: ReplacementReturnMember, settleRow: () => boolean, createAtSeal: (item: ReplacementReturnItem) => void): void;
  settleWithoutReturn(id: MessageId, settleRow: () => boolean, createAtSeal: (item: ReplacementReturnItem) => void): boolean;
  sealForMessage(id: string, createAtSeal: (item: ReplacementReturnItem) => void): void;
  sweep(createAtSeal: (item: ReplacementReturnItem) => void): void;
}

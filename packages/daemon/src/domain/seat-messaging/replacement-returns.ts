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

export type ReplacementTargetIdentity = readonly ["node", string] | readonly ["legacy", string, string | null];

/** Decisions of the ReplacementReturn aggregate; persistence keeps each decision and its effects atomic. */
export class ReplacementReturn {
  static targetIdentity(target: TargetNode, seat: string, generation: string | null): ReplacementTargetIdentity {
    return target.kind === "node" ? ["node", target.nodeId] : ["legacy", seat, generation];
  }

  /** CREATE-AT-SEAL: an open cohort seals only after its last outbox row ends. */
  static canSeal(hasOpenRows: boolean): boolean { return !hasOpenRows; }

  /** A sealed cohort is immutable; the next late member starts the following seal. */
  static nextSeal(lastSeal: number): number { return lastSeal + 1; }

  static groupMembers(rows: ReadonlyArray<{ readonly id: string; readonly verdict: "absent" | "unknown"; readonly body: string; readonly seat: string }>):
    Pick<ReplacementReturnItem, "seat" | "absent" | "unknown"> {
    const first = rows[0];
    if (!first) throw new Error("Cannot seal an empty replacement return");
    return { seat: first.seat, absent: rows.filter((row) => row.verdict === "absent"), unknown: rows.filter((row) => row.verdict === "unknown") };
  }
}

/** Row settlement, enrolment and creation at the seal share one unit of work. */
export interface ReplacementReturns {
  settle(member: ReplacementReturnMember, settleRow: () => boolean, createAtSeal: (item: ReplacementReturnItem) => void): void;
  settleWithoutReturn(id: MessageId, settleRow: () => boolean, createAtSeal: (item: ReplacementReturnItem) => void): boolean;
  sealForMessage(id: string, createAtSeal: (item: ReplacementReturnItem) => void): void;
  sweep(createAtSeal: (item: ReplacementReturnItem) => void): void;
}

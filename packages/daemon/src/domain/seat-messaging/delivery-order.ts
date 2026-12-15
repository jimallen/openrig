// workspaces-pocg.40 (F614): authoritative domain definition of seat delivery order (Invariant 5).
// Pure domain module: zero node:* or adapter imports.
import type { SeatMessageLane, SeatMessageUrgency } from "./ports.js";
import { MESSAGE_LANES } from "./message-store.js";

/** Invariant 5: default lane when a legacy persisted row carries no lane. */
export const DEFAULT_DELIVERY_LANE: SeatMessageLane = MESSAGE_LANES.content;

/** Priority ranks within a single lane (lower goes first):
 *  0 — already attempted (text may be staged on the seat's screen, so only its own attempt finishes it)
 *  1 — urgent, not yet attempted (goes ahead of unattempted routine rows, keeping FIFO among urgents)
 *  2 — routine, not yet attempted */
export const DELIVERY_PRIORITY_RANK = {
  attempted: 0,
  urgent: 1,
  routine: 2,
} as const;

export type DeliveryPriorityRank = (typeof DELIVERY_PRIORITY_RANK)[keyof typeof DELIVERY_PRIORITY_RANK];

export interface DeliveryOrderSubject {
  readonly lane: SeatMessageLane | null | undefined;
  readonly attempts: number;
  readonly urgency: SeatMessageUrgency | null | undefined;
  readonly sequence: number;
}

export interface DeliveryOrderKey {
  readonly lane: number;
  readonly priority: DeliveryPriorityRank;
  readonly sequence: number;
}

export function deliveryLaneOf(lane: number | null | undefined): number {
  return lane ?? DEFAULT_DELIVERY_LANE;
}

export function deliveryPriorityRankOf(subject: Pick<DeliveryOrderSubject, "attempts" | "urgency">): DeliveryPriorityRank {
  if (subject.attempts > 0) return DELIVERY_PRIORITY_RANK.attempted;
  if (subject.urgency === "urgent") return DELIVERY_PRIORITY_RANK.urgent;
  return DELIVERY_PRIORITY_RANK.routine;
}

export function deliveryOrderKey(subject: DeliveryOrderSubject): DeliveryOrderKey {
  return {
    lane: deliveryLaneOf(subject.lane),
    priority: deliveryPriorityRankOf(subject),
    sequence: subject.sequence,
  };
}

/** Domain comparator for Invariant 5 (seat delivery order):
 *  1. lowest lane (null/absent defaults to content lane 2)
 *  2. already attempted (attempts > 0) before urgent before routine
 *  3. ascending FIFO sequence (rowid) within the same lane and priority tier */
export function compareDeliveryOrder(a: DeliveryOrderSubject, b: DeliveryOrderSubject): number {
  const ka = deliveryOrderKey(a);
  const kb = deliveryOrderKey(b);
  if (ka.lane !== kb.lane) return ka.lane - kb.lane;
  if (ka.priority !== kb.priority) return ka.priority - kb.priority;
  return ka.sequence - kb.sequence;
}

export function sortByDeliveryOrder<T extends DeliveryOrderSubject>(items: readonly T[]): T[] {
  return [...items].sort(compareDeliveryOrder);
}

export function deliveryHeadOf<T extends DeliveryOrderSubject>(items: readonly T[]): T | null {
  if (items.length === 0) return null;
  return sortByDeliveryOrder(items)[0] ?? null;
}

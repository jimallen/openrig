/** Provisional active custody limits for messages held by a typing guard on one node. */
export const HELD_MESSAGE_LIMIT = 100;
export const HELD_BYTES_LIMIT: number = 8 * 1024 * 1024;
export const HELD_BODY_BYTES_LIMIT: number = 1024 * 1024;

export interface HeldMessageUsage {
  assignedCount: unknown;
  assignedBytes: unknown;
  /** Rows without a readable node identity may belong to this node. */
  unassignedCount: unknown;
  unassignedBytes: unknown;
}

function isNonnegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** An unavailable or damaged usage read never authorizes another held message. */
export function heldMessageQuotaAllows(usage: HeldMessageUsage, incomingBytes: number): boolean {
  const { assignedCount, assignedBytes, unassignedCount, unassignedBytes } = usage;
  if (!isNonnegativeSafeInteger(assignedCount) || !isNonnegativeSafeInteger(assignedBytes)
    || !isNonnegativeSafeInteger(unassignedCount) || !isNonnegativeSafeInteger(unassignedBytes)
    || !isNonnegativeSafeInteger(incomingBytes)) return false;
  const count = assignedCount + unassignedCount;
  const bytes = assignedBytes + unassignedBytes;
  if (!Number.isSafeInteger(count) || !Number.isSafeInteger(bytes)) return false;
  return incomingBytes <= HELD_BODY_BYTES_LIMIT
    && count < HELD_MESSAGE_LIMIT
    && bytes + incomingBytes <= HELD_BYTES_LIMIT;
}

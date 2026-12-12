import { describe, expect, it } from "vitest";
import { HELD_BODY_BYTES_LIMIT, HELD_BYTES_LIMIT, HELD_MESSAGE_LIMIT, heldMessageQuotaAllows } from "../src/domain/seat-messaging/held-message-quota.js";

describe("held-message quota", () => {
  const usage = (count: unknown, bytes: unknown) => ({ assignedCount: count, assignedBytes: bytes, unassignedCount: 0, unassignedBytes: 0 });
  it("admits the last slot and refuses the next, independently of bytes", () => {
    expect(heldMessageQuotaAllows(usage(HELD_MESSAGE_LIMIT - 1, 0), 1)).toBe(true);
    expect(heldMessageQuotaAllows(usage(HELD_MESSAGE_LIMIT, 0), 1)).toBe(false);
  });

  it("admits the last byte and refuses excess aggregate or message bytes", () => {
    expect(heldMessageQuotaAllows(usage(0, HELD_BYTES_LIMIT - 1), 1)).toBe(true);
    expect(heldMessageQuotaAllows(usage(0, HELD_BYTES_LIMIT), 1)).toBe(false);
    expect(heldMessageQuotaAllows(usage(0, 0), HELD_BODY_BYTES_LIMIT)).toBe(true);
    expect(heldMessageQuotaAllows(usage(0, 0), HELD_BODY_BYTES_LIMIT + 1)).toBe(false);
  });

  it("an unreadable usage count or byte total refuses a new hold", () => {
    expect(heldMessageQuotaAllows(usage(null, 0), 1)).toBe(false);
    expect(heldMessageQuotaAllows(usage(Number.NaN, 0), 1)).toBe(false);
    expect(heldMessageQuotaAllows(usage(0, null), 1)).toBe(false);
    expect(heldMessageQuotaAllows({ assignedCount: 0, assignedBytes: 0, unassignedCount: null, unassignedBytes: 0 }, 1)).toBe(false);
  });
});

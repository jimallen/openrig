import { describe, expect, it, vi } from "vitest";
import { mayAccessSeatMessages } from "../src/domain/seat-messaging/redelivery-cancel.js";

describe("individual message cancellation policy", () => {
  it("admits the message sender even when the actor is in another rig", () => {
    const sameRig = vi.fn(() => false);
    const operator = vi.fn(() => null);
    expect(mayAccessSeatMessages("sender@other", "worker@rig", operator, sameRig, false, () => "sender@other")).toBe(true);
    expect(operator).not.toHaveBeenCalled();
    expect(sameRig).not.toHaveBeenCalled();
  });

  it("does not give a different actor access based on the sender", () => {
    expect(mayAccessSeatMessages("stranger@other", "worker@rig", null, () => false, false, () => "sender@other")).toBe(false);
    expect(mayAccessSeatMessages("stranger@other", "worker@rig", null, () => false, false, () => null)).toBe(false);
  });

  it("does not give sender permission to a bulk cancellation or full-body read", () => {
    expect(mayAccessSeatMessages("sender@other", "worker@rig", null, () => false, false)).toBe(false);
    expect(mayAccessSeatMessages("sender@other", "worker@rig", null, () => false, true)).toBe(false);
  });
});

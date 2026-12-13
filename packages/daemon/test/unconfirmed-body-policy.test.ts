import { describe, expect, it } from "vitest";
import { BODY_GRACE_MS, decideUnconfirmedBody, MAX_UNCONFIRMED_RESENDS } from "../src/domain/seat-messaging/unconfirmed-body-policy.js";

describe("unconfirmed hook body decision", () => {
  it("waits through the active delivery grace, then permits at most three resends", () => {
    expect(BODY_GRACE_MS).toBe(30_000);
    expect(MAX_UNCONFIRMED_RESENDS).toBe(3);
    const active = (ageMs: number, resends: number) => decideUnconfirmedBody({ evidence: "missing", delivery: { kind: "active", ageMs }, resends });
    expect(active(29_999, 0)).toBe("wait");
    expect(active(Number.NaN, 0)).toBe("wait");
    expect(active(30_000, 0)).toBe("resend");
    expect(active(30_000, 2)).toBe("resend");
    expect(active(30_000, 3)).toBe("give_up");
  });

  it("an unreadable body never earns a resend, and a live gate eventually lets its record stand", () => {
    const active = (ageMs: number) => decideUnconfirmedBody({ evidence: "unreadable", delivery: { kind: "active", ageMs }, resends: 0 });
    expect(active(29_999)).toBe("wait");
    expect(active(30_000)).toBe("record_stands");
    expect(decideUnconfirmedBody({ evidence: "unreadable", delivery: { kind: "ended" }, resends: 3 })).toBe("wait");
  });

  it("an ended delivery needs no grace, but shares the same cap and give-up decision", () => {
    const ended = (resends: number) => decideUnconfirmedBody({ evidence: "missing", delivery: { kind: "ended" }, resends });
    expect(ended(0)).toBe("resend");
    expect(ended(2)).toBe("resend");
    expect(ended(3)).toBe("give_up");
  });

  it("uses the explicitly configured grace and cap on the active path", () => {
    const delivery = { kind: "active" as const, ageMs: 1_000, graceMs: 1_000 };
    expect(decideUnconfirmedBody({ evidence: "missing", delivery, resends: 0, maxResends: 1 })).toBe("resend");
    expect(decideUnconfirmedBody({ evidence: "missing", delivery, resends: 1, maxResends: 1 })).toBe("give_up");
  });
});

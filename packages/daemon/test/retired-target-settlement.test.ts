import { describe, expect, it, vi } from "vitest";
import { settleRetiredTarget } from "../src/domain/seat-messaging/retired-target-settlement.js";

describe("retired target settlement", () => {
  it("checks the obligation before fate or receipt", () => {
    const receipt = vi.fn(() => ({ kind: "absent" as const }));
    expect(settleRetiredTarget({ wanted: false, wake: true, fate: { kind: "ambiguous" }, receipt })).toEqual({ kind: "supersede", rewake: false });
    expect(receipt).not.toHaveBeenCalled();
  });
  it("holds an ambiguous target and re-wakes a still-wanted queue item after replacement", () => {
    const receipt = vi.fn(() => ({ kind: "absent" as const }));
    expect(settleRetiredTarget({ wanted: true, wake: true, fate: { kind: "ambiguous" }, receipt })).toEqual({ kind: "hold" });
    expect(settleRetiredTarget({ wanted: true, wake: true, fate: { kind: "removed", reason: "replaced" }, receipt })).toEqual({ kind: "supersede", rewake: true });
    expect(settleRetiredTarget({ wanted: true, wake: true, fate: { kind: "gone", reason: "archived" }, receipt })).toEqual({ kind: "supersede", rewake: true });
    expect(settleRetiredTarget({ wanted: true, wake: false, fate: { kind: "gone", reason: "archived" }, receipt })).toEqual({ kind: "hold" });
    expect(receipt).not.toHaveBeenCalled();
  });
  it("does not convert an unknown receipt to non-delivery", () => {
    const result = settleRetiredTarget({ wanted: true, wake: false, fate: { kind: "removed", reason: "replaced" }, receipt: () => ({ kind: "unknown", cause: "missing" }) });
    expect(result).toEqual({ kind: "return", verdict: "unknown" });
  });
});

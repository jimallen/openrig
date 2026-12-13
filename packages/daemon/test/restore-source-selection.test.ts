import { describe, expect, it, vi } from "vitest";
import { selectRehydrateSource } from "../src/domain/restore/ports.js";

const snapshot = { id: "snapshot-1" };
const selection = { rationale: "latest" };
const candidate = { ok: true as const, snapshot, selection };
function facts() {
  return { matchesCurrent: vi.fn(() => true), currentEligibility: vi.fn((): { ok: boolean; blockers: string[] } => ({ ok: true, blockers: [] })) };
}

describe("rehydrate source selection", () => {
  it("keeps a current-occupant snapshot and does not read current-state eligibility", () => {
    const f = facts();
    expect(selectRehydrateSource(candidate, f)).toEqual({ kind: "snapshot", snapshot, selection, stale: false });
    expect(f.matchesCurrent).toHaveBeenCalledExactlyOnceWith(snapshot);
    expect(f.currentEligibility).not.toHaveBeenCalled();
  });
  it("selects current state for a stale snapshot only after checking eligibility", () => {
    const f = facts(); f.matchesCurrent.mockReturnValue(false);
    expect(selectRehydrateSource(candidate, f)).toEqual({ kind: "current", stale: true });
    expect(f.currentEligibility).toHaveBeenCalledOnce();
  });
  it("refuses stale snapshot and ineligible current state with its blockers", () => {
    const f = facts(); f.matchesCurrent.mockReturnValue(false);
    f.currentEligibility.mockReturnValue({ ok: false, blockers: ["missing context"] });
    expect(selectRehydrateSource(candidate, f)).toEqual({ kind: "unavailable", stale: true, blockers: ["missing context"] });
  });
  it("uses eligible current state when no snapshot is usable", () => {
    const f = facts();
    expect(selectRehydrateSource({ ok: false }, f)).toEqual({ kind: "current", stale: false });
    expect(f.matchesCurrent).not.toHaveBeenCalled();
    expect(f.currentEligibility).toHaveBeenCalledOnce();
  });
  it("refuses ineligible current state without calling the snapshot matcher", () => {
    const f = facts(); f.currentEligibility.mockReturnValue({ ok: false, blockers: ["missing session"] });
    expect(selectRehydrateSource({ ok: false }, f)).toEqual({ kind: "unavailable", stale: false, blockers: ["missing session"] });
    expect(f.matchesCurrent).not.toHaveBeenCalled();
  });
  it("propagates fact-read errors without trying later facts", () => {
    const f = facts(); f.matchesCurrent.mockImplementation(() => { throw new Error("match failed"); });
    expect(() => selectRehydrateSource(candidate, f)).toThrow("match failed");
    expect(f.currentEligibility).not.toHaveBeenCalled();
  });
});

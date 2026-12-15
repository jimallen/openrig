import { describe, expect, it, vi } from "vitest";
import { renewalBackgroundJobs, renewalRelaunchHold, renewalHandoverOutcome } from "../src/domain/seat-pending-renewal.js";
import { failedSeatCredentialRevocations, missingSeatCredentials } from "../src/domain/seat-identity/seat-credential-health.js";
import { oversightSeatForModelDivergence } from "../src/domain/model-divergence/model-divergence-monitor.js";
import { nodeId } from "../src/domain/node-id.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";

describe("composition policy", () => {
  it("fails a renewal when handover fails without a deferral or held check", () => {
    expect(renewalHandoverOutcome({ ok: false, code: "other", message: "handover failed" }, false))
      .toEqual({ ok: false, deferred: false, message: "handover failed" });
  });
  it("reads jobs only for Claude and fails closed on unknown or failed reads", async () => {
    const read = vi.fn(() => Promise.resolve(2));
    expect(await renewalBackgroundJobs("claude-code", true, read)).toEqual({ jobs: 2, backgroundEvidence: "observed" });
    expect(await renewalBackgroundJobs("codex", true, read)).toEqual({ jobs: null, backgroundEvidence: "unsupported" });
    expect(await renewalBackgroundJobs(null, false, read)).toEqual({ jobs: null, backgroundEvidence: "failed" });
    expect(await renewalBackgroundJobs("claude-code", false, read)).toEqual({ jobs: null, backgroundEvidence: "failed" });
    expect(await renewalBackgroundJobs("claude-code", true, () => Promise.resolve(null))).toEqual({ jobs: null, backgroundEvidence: "failed" });
    expect(await renewalBackgroundJobs("claude-code", true, () => Promise.reject(new Error("offline")))).toEqual({ jobs: null, backgroundEvidence: "failed" });
    expect(read).toHaveBeenCalledTimes(1);
  });
  it("counts missing credentials only on recorded running seats and fails closed on errors", () => {
    const entries = [
      { nodeId: nodeId("one"), storedSessionStatus: "running", canonicalSessionName: sessionName("one@r"), logicalId: logicalId("one") },
      { nodeId: nodeId("two"), storedSessionStatus: "running", canonicalSessionName: null, logicalId: logicalId("two") },
      { nodeId: nodeId("three"), storedSessionStatus: "exited", canonicalSessionName: sessionName("three@r"), logicalId: logicalId("three") },
    ];
    const inventory = vi.fn(() => entries); const ready = vi.fn((id: ReturnType<typeof nodeId>) => { if (id === nodeId("two")) throw new Error("offline"); return false; });
    expect(missingSeatCredentials(false, inventory, ready)).toEqual([]);
    expect(inventory).not.toHaveBeenCalled();
    expect(missingSeatCredentials(true, inventory, ready)).toEqual(["one@r", "two"]);
    expect(ready).toHaveBeenCalledTimes(2);
    expect(missingSeatCredentials(true, inventory, () => true)).toEqual([]);
    expect(failedSeatCredentialRevocations(entries, [nodeId("two"), nodeId("three")])).toEqual(["two", "three@r"]);
  });
  it("maps unavailable checks and handover results to the existing outcomes", () => {
    expect(renewalRelaunchHold(null)).toBe("Relaunch checks unavailable");
    expect(renewalRelaunchHold({ lease: { verdict: "clear", stale: [] }, children: { verdict: "clear", ignored: [] } })).toBeNull();
    expect(renewalRelaunchHold({ lease: { verdict: "held", held: [], stale: [], overridden: false }, children: { verdict: "clear", ignored: [] } })).toBe("Relaunch held: lease");
    expect(renewalRelaunchHold({ lease: { verdict: "held", held: [], stale: [], overridden: true }, children: { verdict: "held", held: [], ignored: [], overridden: false } })).toBe("Relaunch held: children");
    expect(renewalHandoverOutcome({ ok: false, code: "relaunch_check_held", message: "held" }, false)).toEqual({ ok: false, deferred: true, message: "held" });
    expect(renewalHandoverOutcome({ ok: false, code: "other", message: "held" }, true)).toEqual({ ok: false, deferred: true });
    expect(renewalHandoverOutcome({ ok: true }, false)).toEqual({ ok: true });
  });
  it("resolves the fixed oversight seat through the running-seat port", () => {
    const lookup = vi.fn(() => null);
    expect(oversightSeatForModelDivergence(lookup)).toBeNull();
    expect(lookup).toHaveBeenCalledWith("watch-lead@oversight");
  });
});

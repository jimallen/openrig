import { describe, expect, it, vi } from "vitest";
import { renewalNeedsSelfReport, renewalSeatIsRunning } from "../src/domain/seat-pending-renewal.js";
import { isWatchableHeldClaudeSeat } from "../src/domain/background-held-seat-notice.js";
import { isNativeInboxAgentSender } from "../src/domain/native-inbox-settlement.js";
import type { NodeInventoryEntry } from "../src/domain/node-inventory-types.js";

describe("startup seat policies", () => {
  it("requires a ready running occupant for renewal and reads only agy self reports", () => {
    expect(renewalSeatIsRunning({ sessionStatus: "running", startupStatus: "ready" })).toBe(true);
    expect(renewalSeatIsRunning({ sessionStatus: "running", startupStatus: "ready", intentionallyStopped: true })).toBe(false);
    expect(renewalSeatIsRunning({ sessionStatus: "running", startupStatus: "pending" })).toBe(false);
    expect(renewalSeatIsRunning({ sessionStatus: "detached", startupStatus: "ready" })).toBe(false);
    expect(renewalNeedsSelfReport("agy")).toBe(true);
    expect(renewalNeedsSelfReport("claude-code")).toBe(false);
    expect(renewalNeedsSelfReport(null)).toBe(false);
  });

  it("watches only Claude seats with a canonical session and folder", () => {
    const entry = { runtime: "claude-code", canonicalSessionName: "build-impl@rig", cwd: "/work/rig" } as NodeInventoryEntry;
    expect(isWatchableHeldClaudeSeat(entry)).toBe(true);
    expect(isWatchableHeldClaudeSeat({ ...entry, runtime: "agy" })).toBe(false);
    expect(isWatchableHeldClaudeSeat({ ...entry, canonicalSessionName: null })).toBe(false);
    expect(isWatchableHeldClaudeSeat({ ...entry, cwd: null })).toBe(false);
  });

  it("notifies only native managed agent senders", () => {
    const native = vi.fn(() => true);
    expect(isNativeInboxAgentSender("build-impl@rig", native)).toBe(true);
    expect(isNativeInboxAgentSender("watchdog@system", native)).toBe(false);
    expect(isNativeInboxAgentSender("daemon@kernel", native)).toBe(false);
    expect(native).toHaveBeenCalledTimes(1);
    expect(isNativeInboxAgentSender("unregistered@rig", () => false)).toBe(false);
  });
});

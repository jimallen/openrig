// workspaces-31qf.3: renewal is a durable request, exercised through the lifecycle domain ports.
import { describe, expect, it } from "vitest";
import { PendingRenewalSweep, type RenewalObservation } from "../src/domain/seat-pending-renewal.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { instantOf } from "../src/domain/time-values.js";

const seat = sessionName("builder@rig");
const now = new Date("2026-12-02T10:00:00.000Z");
function fixture() {
  const row = { id: "renewal-1", seat, requestedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 60_000).toISOString(), source: "rebuild", reason: "refresh", requestedBy: "operator", state: "pending" };
  const calls: string[] = [];
  const details: string[] = [];
  const history = [{ state: "idle" as const, reason: "Stop", evidenceSource: "runtime_hook" as const, sampledAt: instantOf(now), evidence: "Stop", eventAt: instantOf(now), rawEvent: "Stop", rawSubtype: null, runtime: "claude-code", fallback: false, stale: false, generation: null }];
  const facts = { seat: { sessionName: seat, logicalId: logicalId("build.impl"), runtime: "claude-code", running: true }, history, ownedWork: 0, liveState: "idle" as "idle" | "working" | "needs_input" | "unknown", backgroundJobs: 0 as number | null, orchestrator: "operator", now, thresholdMinutes: 0 };
  const ports = {
    pending: () => row.state === "pending" ? [row] : [],
    clock: { now: () => instantOf(now) },
    expireDue: (at: string) => { if (row.state === "pending" && row.expiresAt <= at) row.state = "expired"; },
    observe: (): Promise<RenewalObservation> => Promise.resolve({ facts, backgroundEvidence: "observed" }),
    hold: () => Promise.resolve(null as string | null),
    claim: (id: string, at: string) => { if (id !== row.id || row.state !== "pending" || row.expiresAt <= at) return false; row.state = "claimed"; return true; },
    handover: async (_row: unknown, beforeCutover: () => Promise<boolean>): Promise<{ ok: boolean }> => { if (!await beforeCutover()) return { ok: false }; calls.push(row.id); return { ok: true }; },
    defer: (_id: string, detail: string) => { details.push(detail); },
    failPending: () => { row.state = "failed"; },
    finish: (_id: string, state: string) => { row.state = state; },
  };
  return { row, calls, details, facts, ports, sweep: new PendingRenewalSweep(ports) };
}

describe("pending seat renewal", () => {
  it("a working seat's pending renewal does not execute", async () => {
    const f = fixture(); f.facts.liveState = "working";
    await f.sweep.sweep();
    expect(f.calls).toEqual([]); expect(f.row.state).toBe("pending");
  });
  it("needs-input and background work leave the request pending", async () => {
    const f = fixture(); f.facts.liveState = "needs_input";
    await f.sweep.sweep();
    f.facts.liveState = "idle"; f.facts.backgroundJobs = 1;
    await f.sweep.sweep();
    expect(f.calls).toEqual([]); expect(f.row.state).toBe("pending");
  });
  it("executes once at the first idle sweep, not again after a restart", async () => {
    const f = fixture();
    await f.sweep.sweep(); await f.sweep.sweep();
    expect(f.calls).toEqual(["renewal-1"]); expect(f.row.state).toBe("completed");
  });
  it("an expired renewal never executes", async () => {
    const f = fixture(); f.row.expiresAt = now.toISOString();
    await f.sweep.sweep();
    expect(f.calls).toEqual([]); expect(f.row.state).toBe("expired");
  });
  it("expires a pending request even while its seat is working", async () => {
    const f = fixture(); f.row.expiresAt = now.toISOString(); f.facts.liveState = "working";
    await f.sweep.sweep();
    expect(f.calls).toEqual([]); expect(f.row.state).toBe("expired");
  });
  it("expiry during the final check prevents a claim", async () => {
    const f = fixture(); f.ports.hold = () => { f.row.expiresAt = now.toISOString(); return Promise.resolve(null); };
    await f.sweep.sweep();
    expect(f.calls).toEqual([]); expect(f.row.state).toBe("expired");
  });
  it("a cancelled renewal never executes", async () => {
    const f = fixture(); f.row.state = "cancelled";
    await f.sweep.sweep();
    expect(f.calls).toEqual([]); expect(f.row.state).toBe("cancelled");
  });
  it.each(["lease", "children"])("a %s hold leaves the request pending", async (hold) => {
    const f = fixture(); f.ports.hold = () => Promise.resolve(hold);
    await f.sweep.sweep();
    expect(f.calls).toEqual([]); expect(f.row.state).toBe("pending"); expect(f.details).toContain(hold);
    f.ports.hold = () => Promise.resolve(null);
    await f.sweep.sweep();
    expect(f.calls).toEqual(["renewal-1"]); expect(f.row.state).toBe("completed");
  });
  it("a claimed request is never retried after a crash", async () => {
    const f = fixture(); f.row.state = "claimed";
    await f.sweep.sweep();
    expect(f.calls).toEqual([]); expect(f.row.state).toBe("claimed");
  });
  it("unknown live state never executes", async () => {
    const f = fixture(); f.facts.liveState = "unknown";
    await f.sweep.sweep();
    expect(f.calls).toEqual([]); expect(f.row.state).toBe("pending");
  });
  it("passes the requested source, reason and requester to handover", async () => {
    const f = fixture(); let seen: unknown;
    f.ports.handover = async (row, beforeCutover) => { seen = row; if (await beforeCutover()) f.calls.push(f.row.id); return { ok: true }; };
    await f.sweep.sweep();
    expect(seen).toMatchObject({ source: "rebuild", reason: "refresh", requestedBy: "operator" });
    expect(f.calls).toEqual(["renewal-1"]);
  });
  it("cancellation while waiting for the cutover check wins over the claim", async () => {
    const f = fixture();
    f.ports.handover = async (_row, beforeCutover) => { f.row.state = "cancelled"; if (await beforeCutover()) f.calls.push(f.row.id); return { ok: false }; };
    await f.sweep.sweep();
    expect(f.calls).toEqual([]); expect(f.row.state).toBe("cancelled");
  });
  it("concurrent sweeps do not execute twice", async () => {
    const f = fixture();
    await Promise.all([f.sweep.sweep(), f.sweep.sweep()]);
    expect(f.calls).toEqual(["renewal-1"]);
  });
  it("a failed background observation cannot authorize a renewal", async () => {
    const f = fixture(); f.ports.observe = () => Promise.resolve({ facts: f.facts, backgroundEvidence: "failed" });
    await f.sweep.sweep(); await f.sweep.sweep();
    expect(f.calls).toEqual([]); expect(f.row.state).toBe("pending");
  });
  it("unsupported background observation needs two consecutive idle sweeps", async () => {
    const f = fixture(); f.ports.observe = () => Promise.resolve({ facts: f.facts, backgroundEvidence: "unsupported" });
    await f.sweep.sweep(); expect(f.calls).toEqual([]);
    expect(f.details[0]).toContain("idle once; waiting for a second idle sweep (claude-code background jobs cannot be observed)");
    f.facts.liveState = "working"; await f.sweep.sweep();
    f.facts.liveState = "idle"; await f.sweep.sweep(); expect(f.calls).toEqual([]);
    await f.sweep.sweep(); expect(f.calls).toEqual(["renewal-1"]);
  });
  it("reports an unrecorded runtime without changing the two-sweep wait", async () => {
    const f = fixture();
    f.ports.observe = () => Promise.resolve({ facts: { ...f.facts, seat: { ...f.facts.seat, runtime: null } }, backgroundEvidence: "unsupported" });
    await f.sweep.sweep();
    expect(f.calls).toEqual([]);
    expect(f.details[0]).toContain("idle once; waiting for a second idle sweep (background jobs cannot be observed because the runtime is not recorded)");
    await f.sweep.sweep();
    expect(f.calls).toEqual(["renewal-1"]);
  });
  it("rechecks idle inside the lifecycle lease", async () => {
    const f = fixture(); f.ports.handover = async (_row, beforeCutover) => { f.facts.liveState = "working"; await beforeCutover(); return { ok: false }; };
    await f.sweep.sweep(); expect(f.calls).toEqual([]); expect(f.row.state).toBe("pending");
  });
  it("an unreadable final recheck leaves the request pending and reports it", async () => {
    const f = fixture(); let reads = 0;
    f.ports.observe = () => { reads += 1; return reads === 1 ? Promise.resolve({ facts: f.facts, backgroundEvidence: "observed" }) : Promise.reject(new Error("unreadable")); };
    await f.sweep.sweep();
    expect(f.calls).toEqual([]); expect(f.row.state).toBe("pending"); expect(f.details).toContain("Final check unavailable: unreadable");
  });
  it("a handover that fails before its claim is recorded once and never retried", async () => {
    const f = fixture();
    f.ports.handover = () => Promise.reject(new Error("unavailable"));
    await f.sweep.sweep(); await f.sweep.sweep();
    expect(f.row.state).toBe("failed"); expect(f.calls).toEqual([]);
  });
  it("a failed handover stays visibly failed and is never retried", async () => {
    const f = fixture();
    f.ports.handover = async (_row, beforeCutover) => { if (await beforeCutover()) f.calls.push(f.row.id); return { ok: false }; };
    await f.sweep.sweep(); await f.sweep.sweep();
    expect(f.calls).toEqual(["renewal-1"]); expect(f.row.state).toBe("failed");
  });

});

import { describe, expect, it, vi } from "vitest";
import { requestPendingRenewal, type PendingRenewal } from "../src/domain/seat-pending-renewal.js";
import { parseHandoverSource } from "../src/domain/seat-handover-planner.js";
import { parseInstant } from "../src/domain/time-values.js";

const input = { seatRef: "dev-impl@rig", reason: "refresh", source: null, operator: null, requestedBy: null, dryRun: false, despite: [] as string[], withinMs: undefined };
const setup = () => {
  const rows: PendingRenewal[] = [];
  const preflight = vi.fn(() => Promise.resolve({ ok: true as const, plan: { currentOccupant: "dev-impl@rig", currentStatus: { sessionStatus: "running" }, reason: "refresh", operator: null } }));
  const deps = { preflight, create: (row: PendingRenewal) => { rows.push(row); }, clock: { now: () => parseInstant("2026-12-12T12:00:00.000Z") }, newId: () => "renewal-1" };
  return { rows, preflight, deps };
};

describe("deferred handover admission", () => {
  it("records the planned operator when the transport sender is absent", async () => {
    const { rows, deps } = setup();
    const preflight = () => Promise.resolve({ ok: true as const, plan: { currentOccupant: "dev-impl@rig", currentStatus: { sessionStatus: "running" }, reason: "refresh", operator: "  chief@rig  " } });
    expect(await requestPendingRenewal(input, { ...deps, preflight })).toMatchObject({ ok: true, renewal: { requestedBy: "chief@rig" } });
    expect(rows[0]?.requestedBy).toBe("chief@rig");
  });
  it.each([undefined, "default"])('records deferred source %s as defaulted', source => {
    expect(parseHandoverSource(source, "deferred")).toMatchObject({ ok: true, source: { mode: "rebuild", defaulted: true } });
    expect(parseHandoverSource("rebuild", "deferred")).toMatchObject({ ok: true, source: { defaulted: false } });
  });
  it("creates a bounded request from a validated live seat and retains a fork reference", async () => {
    const { rows, preflight, deps } = setup();
    const result = await requestPendingRenewal({ ...input, source: "fork:abc", withinMs: 1800000 }, deps);
    expect(result).toEqual({ ok: true, renewal: { id: "renewal-1", seat: "dev-impl@rig", requestedAt: "2026-12-12T12:00:00.000Z", expiresAt: "2026-12-12T12:30:00.000Z", source: "fork:abc", reason: "refresh", requestedBy: "operator", state: "pending" } });
    expect(rows).toHaveLength(1);
    expect(preflight).toHaveBeenCalledWith(expect.objectContaining({ source: "fork:abc", dryRun: true }));
  });
  it("defaults lifetime and requester and records no empty reason", async () => {
    const { rows, deps } = setup();
    expect(await requestPendingRenewal({ ...input, requestedBy: "  ", withinMs: null }, deps)).toMatchObject({ ok: true, renewal: { source: "rebuild", requestedBy: "operator", expiresAt: "2026-12-13T12:00:00.000Z" } });
    const invalid = { ...deps, preflight: () => Promise.resolve({ ok: true as const, plan: { currentOccupant: "dev-impl@rig", currentStatus: { sessionStatus: "running" }, reason: " ", operator: null } }) };
    expect(await requestPendingRenewal(input, invalid)).toMatchObject({ ok: false, code: "missing_reason" });
    expect(rows).toHaveLength(1);
  });
  it.each([0, -1, 1.5, 86400001, "1000"])("refuses invalid lifetime %s before preflight or persistence", async withinMs => {
    const { rows, preflight, deps } = setup();
    expect(await requestPendingRenewal({ ...input, withinMs }, deps)).toMatchObject({ ok: false, code: "invalid_within" });
    expect(preflight).not.toHaveBeenCalled(); expect(rows).toHaveLength(0);
  });
  it.each([{ dryRun: true, despite: [] }, { dryRun: false, despite: ["lease"] }])("refuses incompatible options", async options => {
    const { rows, preflight, deps } = setup();
    expect(await requestPendingRenewal({ ...input, ...options }, deps)).toMatchObject({ ok: false, code: "invalid_deferred_options" });
    expect(preflight).not.toHaveBeenCalled(); expect(rows).toHaveLength(0);
  });
  it("refuses discovered source before preflight", async () => {
    const { rows, preflight, deps } = setup();
    expect(await requestPendingRenewal({ ...input, source: "discovered:x" }, deps)).toMatchObject({ ok: false, code: "invalid_source" });
    expect(preflight).not.toHaveBeenCalled(); expect(rows).toHaveLength(0);
  });
  it("does not persist if the seat is absent or not running", async () => {
    const { rows, deps } = setup();
    const absent = { ...deps, preflight: () => Promise.resolve({ ok: false as const, code: "seat_not_found", message: "not found" }) };
    expect(await requestPendingRenewal(input, absent)).toMatchObject({ ok: false, code: "seat_not_found" });
    const stopped = { ...deps, preflight: () => Promise.resolve({ ok: true as const, plan: { currentOccupant: "dev-impl@rig", currentStatus: { sessionStatus: "stopped" }, reason: "refresh", operator: null } }) };
    expect(await requestPendingRenewal(input, stopped)).toMatchObject({ ok: false, code: "seat_not_running" });
    const unknown = { ...deps, preflight: () => Promise.resolve({ ok: true as const, plan: { currentOccupant: "dev-impl@rig", currentStatus: { sessionStatus: null }, reason: "refresh", operator: null } }) };
    expect(await requestPendingRenewal(input, unknown)).toMatchObject({ ok: false, code: "seat_not_running" });
    expect(rows).toHaveLength(0);
  });
  it("reports unavailable storage after successful preflight", async () => {
    const { preflight, deps } = setup();
    expect(await requestPendingRenewal(input, { ...deps, create: null })).toMatchObject({ ok: false, code: "renewal_unavailable" });
    expect(preflight).toHaveBeenCalledOnce();
  });
});

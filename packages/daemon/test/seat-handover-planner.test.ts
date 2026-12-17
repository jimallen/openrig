import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { SeatHandoverService } from "../src/domain/seat-handover-service.js";
import { SqlitePendingRenewal } from "../src/adapters/sqlite-pending-renewal.js";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { parseHandoverSource } from "../src/domain/seat-handover-planner.js";
import { SeatHandoverPlanner } from "./helpers/seat-services.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
describe("SeatHandoverPlanner", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let planner: SeatHandoverPlanner;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    planner = new SeatHandoverPlanner({ nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), rigRepo, inventory: inventoryOver(db) });
  });

  afterEach(() => {
    db.close();
  });

  function seedSeat() {
    const rig = rigRepo.createRig("seat-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex", cwd: "/project" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@seat-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    forceStartupStatus(sessionRegistry, session.id, "ready", "2026-04-20T12:00:00Z");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "dev-impl@seat-rig" });
    return { rig, node, session };
  }

  function durableRows(): string {
    const tables = ["nodes", "sessions", "bindings"] as const;
    return JSON.stringify(Object.fromEntries(tables.map((table) => [
      table,
      db.prepare(`SELECT * FROM ${table} ORDER BY id`).all(),
    ])));
  }

  it("builds a stable dry-run plan with current seat status and no mutations", () => {
    seedSeat();
    const before = durableRows();

    const result = planner.plan({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      source: "fork:0b0165d7",
      operator: "orch-lead@seat-rig",
      dryRun: true,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.plan).toMatchObject({
      ok: true,
      dryRun: true,
      willMutate: false,
      seat: {
        ref: "dev-impl@seat-rig",
        rigName: "seat-rig",
        logicalId: "dev.impl",
        runtime: "codex",
      },
      source: { mode: "fork", ref: "0b0165d7", raw: "fork:0b0165d7", defaulted: false },
      reason: "context-wall",
      operator: "orch-lead@seat-rig",
      currentOccupant: "dev-impl@seat-rig",
      currentStatus: {
        sessionStatus: "running",
        startupStatus: "ready",
        occupantLifecycle: "active",
        continuityOutcome: null,
        handoverResult: null,
      },
    });
    expect(result.plan.phases.map((phase) => phase.id)).toEqual(["prepare", "commit"]);
    expect(result.plan.phases.flatMap((phase) => phase.steps.map((step) => step.id))).toEqual([
      "validate-seat",
      "capture-departing-context",
      "create-successor",
      "verify-successor-readiness",
      "archive-departing-occupant",
      "rebind-seat",
      "deliver-startup-context",
      "record-provenance",
    ]);
    for (const step of result.plan.phases.flatMap((phase) => phase.steps)) {
      expect(step.willMutate).toBe(false);
    }
    expect(durableRows()).toBe(before);
  });

  it("defaults source to fresh and parses rebuild and fork sources", () => {
    expect(parseHandoverSource(null)).toMatchObject({
      ok: true,
      source: { mode: "fresh", ref: null, raw: "fresh", defaulted: true },
    });
    expect(parseHandoverSource("default")).toMatchObject({
      ok: true,
      source: { mode: "fresh", ref: null, raw: "default", defaulted: true },
    });
    expect(parseHandoverSource("rebuild")).toMatchObject({
      ok: true,
      source: { mode: "rebuild", ref: null, raw: "rebuild", defaulted: false },
    });
    expect(parseHandoverSource("fork:abc123")).toMatchObject({
      ok: true,
      source: { mode: "fork", ref: "abc123", raw: "fork:abc123", defaulted: false },
    });
    expect(parseHandoverSource("discovered:disc-123")).toMatchObject({
      ok: true,
      source: { mode: "discovered", ref: "disc-123", raw: "discovered:disc-123", defaulted: false },
    });
  });

  it.each([
    ["fork:abc123", "fork source abc123", "native fork of the resolved source conversation (the successor carries the incumbent context from its first byte; commit persists the NEW post-fork token)"],
    ["discovered:disc-123", "already-created discovered successor disc-123", "operator-prepared successor; nothing is delivered"],
  ])("describes %s with its parsed reference", (source, description, carrier) => {
    seedSeat();
    const result = planner.plan({ seatRef: "dev-impl@seat-rig", reason: "context-wall", source, dryRun: true });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    const step = result.plan.phases.flatMap((phase) => phase.steps).find((candidate) => candidate.id === "create-successor");
    expect(step?.description).toBe(`Would create a successor using ${description} while leaving the current seat binding unchanged. Context carrier: ${carrier}.`);
  });

  it.each([undefined, null, "", "  ", "default", " default "])("deferred source %s defaults to rebuild", (source) => {
    expect(parseHandoverSource(source, "deferred")).toMatchObject({ ok: true, source: { mode: "rebuild", raw: "rebuild" } });
    expect(parseHandoverSource(source)).toMatchObject({ ok: true, source: { mode: "fresh" } });
  });

  it.each(["fresh", "rebuild", "fork:abc123"])("keeps explicit deferred source %s", (source) => {
    expect(parseHandoverSource(source, "deferred")).toMatchObject({ ok: true, source: { raw: source } });
  });

  it("refuses discovered only for deferred handover and still rejects malformed sources", () => {
    expect(parseHandoverSource("discovered:one", "deferred")).toMatchObject({ ok: false, code: "invalid_source", message: "A deferred handover cannot use discovered: it has no guarded cutover." });
    expect(parseHandoverSource("discovered:one")).toMatchObject({ ok: true, source: { mode: "discovered", ref: "one" } });
    expect(parseHandoverSource("discovered:", "deferred")).toMatchObject({ ok: false, code: "invalid_source" });
    expect(parseHandoverSource("fork:", "deferred")).toMatchObject({ ok: false, code: "invalid_source" });
  });

  it("requires a reason before planning", () => {
    seedSeat();

    const result = planner.plan({ seatRef: "dev-impl@seat-rig", dryRun: true });

    expect(result).toMatchObject({
      ok: false,
      code: "missing_reason",
      message: "Missing required option: --reason <reason>",
    });
  });

  it("returns seat lookup guidance for an unknown seat", () => {
    const result = planner.plan({
      seatRef: "missing@seat-rig",
      reason: "context-wall",
      dryRun: true,
    });

    expect(result).toMatchObject({
      ok: false,
      code: "seat_not_found",
      guidance: "List seats with: rig ps --nodes",
    });
  });

  it("refuses non-dry-run mutation", () => {
    seedSeat();

    const result = planner.plan({
      seatRef: "dev-impl@seat-rig",
      reason: "context-wall",
      dryRun: false,
    });

    expect(result).toMatchObject({
      ok: false,
      code: "mutation_disabled",
      message: "Seat handover mutation is not implemented in this slice.",
    });
  });

  it("returns service unavailable when deferred renewal storage is absent", async () => {
    const setup = createTestApp(db);
    const rig = setup.rigRepo.createRig("seat-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex" });
    const session = setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@seat-rig"));
    forceSessionStatus(setup.sessionRegistry, session.id, "running");
    seedSeatBinding(setup.sessionRegistry, node.id, { tmuxSession: "dev-impl@seat-rig" });
    const response = await setup.app.request("/api/seat/handover/dev-impl%40seat-rig", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ whenIdle: true, reason: "refresh" }) });
    expect(await response.json()).toMatchObject({ ok: false, code: "renewal_unavailable" });
    expect(response.status).toBe(503);
  });

  it("31qf.3 schedules, lists and cancels a renewal without changing the occupant", async () => {
    const store = new SqlitePendingRenewal(db);
    const setup = createTestApp(db, { pendingRenewals: store });
    const rig = setup.rigRepo.createRig("seat-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex" });
    const session = setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@seat-rig"));
    forceSessionStatus(setup.sessionRegistry, session.id, "running");
    seedSeatBinding(setup.sessionRegistry, node.id, { tmuxSession: "dev-impl@seat-rig" });
    const response = await setup.app.request("/api/seat/handover/dev-impl%40seat-rig", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ whenIdle: true, reason: "refresh" }) });
    expect(response.status).toBe(202);
    const body = await response.json() as { renewal: { id: string; source: string; state: string } };
    expect(body.renewal).toMatchObject({ source: "rebuild", state: "pending" });
    // The domain must choose the same deferred default the route records.
    expect(parseHandoverSource(undefined, "deferred")).toMatchObject({ ok: true, source: { mode: body.renewal.source } });
    const shorter = await setup.app.request("/api/seat/handover/dev-impl%40seat-rig", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ whenIdle: true, reason: "shorter", withinMs: 1800000 }) });
    expect(shorter.status).toBe(202);
    const shorterBody = await shorter.json() as { renewal: { requestedAt: string; expiresAt: string } };
    expect(Date.parse(shorterBody.renewal.expiresAt) - Date.parse(shorterBody.renewal.requestedAt)).toBe(1800000);
    const list = await setup.app.request("/api/seat/renewals/dev-impl%40seat-rig");
    expect((await list.json() as { renewals: { id: string; state: string }[] }).renewals).toContainEqual(expect.objectContaining({ id: body.renewal.id, state: "pending" }));
    const aliasList = await setup.app.request("/api/seat/renewals/dev.impl");
    expect((await aliasList.json() as { renewals: { id: string }[] }).renewals).toContainEqual(expect.objectContaining({ id: body.renewal.id }));
    const cancel = await setup.app.request(`/api/seat/renewals/${body.renewal.id}/cancel`, { method: "POST" });
    expect(cancel.status).toBe(200);
    expect(store.list()[0]).toMatchObject({ state: "cancelled" });
    expect(setup.sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@seat-rig");
  });

  it.each([
    [undefined, "rebuild"], ["", "rebuild"], [" default ", "rebuild"],
    ["fresh", "fresh"], ["rebuild", "rebuild"], ["fork:example", "fork:example"],
  ] as const)("processes deferred source %s with expected source %s without replacing the occupant", async (source, expected) => {
    const store = new SqlitePendingRenewal(db);
    const setup = createTestApp(db, { pendingRenewals: store });
    const rig = setup.rigRepo.createRig("seat-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex" });
    const session = setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@seat-rig"));
    forceSessionStatus(setup.sessionRegistry, session.id, "running");
    seedSeatBinding(setup.sessionRegistry, node.id, { tmuxSession: "dev-impl@seat-rig" });
    const response = await setup.app.request("/api/seat/handover/dev-impl%40seat-rig", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ whenIdle: true, reason: "refresh", source }),
    });
    if (source === "fork:example") {
      // A nonexistent fork has no conversation to copy and is refused during dry-run preflight.
      expect(response.status).toBe(400);
      expect(store.list()).toEqual([]);
    } else {
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({ renewal: { source: expected, state: "pending" } });
      expect(store.list()[0]).toMatchObject({ source: expected });
    }
    expect(setup.sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@seat-rig");
  });

  it("31qf.3 refuses a lifetime longer than 24 hours", async () => {
    const store = new SqlitePendingRenewal(db);
    const { app } = createTestApp(db, { pendingRenewals: store });
    const res = await app.request("/api/seat/handover/dev-impl%40seat-rig", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ whenIdle: true, reason: "refresh", withinMs: 86400001 }) });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "invalid_within" });
    expect(store.list()).toEqual([]);
  });

  it("refuses a stopped session even when the seat has a recorded occupant name", async () => {
    const store = new SqlitePendingRenewal(db);
    const setup = createTestApp(db, { pendingRenewals: store });
    const rig = setup.rigRepo.createRig("seat-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex" });
    const session = setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@seat-rig"));
    forceSessionStatus(setup.sessionRegistry, session.id, "stopped");
    seedSeatBinding(setup.sessionRegistry, node.id, { tmuxSession: "dev-impl@seat-rig" });
    const res = await setup.app.request("/api/seat/handover/dev-impl%40seat-rig", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ whenIdle: true, reason: "refresh" }) });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "seat_not_running" });
    expect(store.list()).toEqual([]);
  });

  it("persists the full fork reference after successful preflight", async () => {
    seedSeat();
    const planned = planner.plan({ seatRef: "dev-impl@seat-rig", reason: "refresh", source: "fork:valid-ref", dryRun: true });
    if (!planned.ok) throw new Error(planned.message);
    const spy = vi.spyOn(SeatHandoverService.prototype, "handover").mockResolvedValue(planned);
    try {
      const store = new SqlitePendingRenewal(db);
      const { app } = createTestApp(db, { pendingRenewals: store });
      const res = await app.request("/api/seat/handover/dev-impl%40seat-rig", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ whenIdle: true, reason: "refresh", source: "fork:valid-ref" }) });
      expect(res.status).toBe(202);
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ source: "fork:valid-ref", dryRun: true }));
      expect(store.list()[0]).toMatchObject({ source: "fork:valid-ref" });
    } finally { spy.mockRestore(); }
  });

  it("31qf.3 refuses deferred discovered before scheduling", async () => {
    const store = new SqlitePendingRenewal(db);
    const { app } = createTestApp(db, { pendingRenewals: store });
    const res = await app.request("/api/seat/handover/dev-impl%40seat-rig", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ whenIdle: true, source: "discovered:x", reason: "refresh" }) });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "invalid_source", message: "A deferred handover cannot use discovered: it has no guarded cutover.", guidance: "Use fresh, fork or rebuild when idle; plain handover --source discovered is unchanged." });
    expect(store.list()).toEqual([]);
  });

  it("31qf.3 public handover bodies cannot inject an internal cutover callback", async () => {
    const spy = vi.spyOn(SeatHandoverService.prototype, "handover").mockResolvedValue({ ok: false, code: "missing_reason", message: "missing", guidance: "reason" });
    try {
      const { app } = createTestApp(db);
      await app.request("/api/seat/handover/dev-impl%40seat-rig", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "refresh", beforeTermination: true }) });
      expect(spy).toHaveBeenCalledOnce();
      expect(spy.mock.calls[0]).toHaveLength(1);
    } finally { spy.mockRestore(); }
  });

  it("wires the daemon /api/seat/handover route", async () => {
    const setup = createTestApp(db);
    const rig = setup.rigRepo.createRig("seat-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex" });
    const session = setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@seat-rig"));
    forceSessionStatus(setup.sessionRegistry, session.id, "running");

    const res = await setup.app.request("/api/seat/handover/dev-impl%40seat-rig", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "context-wall", source: "rebuild", dryRun: true }),
    });

    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      ok: true,
      dryRun: true,
      willMutate: false,
      source: { mode: "rebuild", ref: null },
      currentOccupant: "dev-impl@seat-rig",
    });
  });
});

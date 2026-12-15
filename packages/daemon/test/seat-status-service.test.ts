import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeSeatStatusService } from "../src/adapters/sqlite-seat-services-composition.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SeatStatusService } from "../src/domain/seat-status-service.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SeededSeatIdentityStore } from "./helpers/seeded-seat-identity-store.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { instantOf } from "../src/domain/time-values.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
describe("SeatStatusService", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let service: SeatStatusService;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    service = new SeatStatusService({ nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), rigRepo, inventory: inventoryOver(db) });
  });

  it("preserves unreadable saved launch time text in the public seat status", () => {
    const rig = rigRepo.createRig("seat-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@seat-rig"));
    const generation = sessionRegistry.currentOccupantTenure(node.id)!.generationUuid;
    const observations = new SqliteAppliedLaunchObservations(db);
    expect(observations.recordGeneration(generation, { runtime: "claude-code", axis: "permission", state: "observed", value: "default" })).toBe(true);
    db.prepare("UPDATE applied_launch_observations SET observed_at = ? WHERE generation_uuid = ?").run("bad time", generation);
    expect(observations.readCurrent(node.id)?.observedAt).toMatchObject({ at: null, text: "bad time" });
    expect(service.getStatus("dev-impl@seat-rig")).toMatchObject({ ok: true, status: { permissions: { lastLaunchArguments: { observedAt: "bad time" } } } });
    const bytes = Buffer.from([1, 2, 3]);
    db.prepare("UPDATE applied_launch_observations SET observed_at = ? WHERE generation_uuid = ?").run(bytes, generation);
    expect(observations.readCurrent(node.id)?.observedAt).toMatchObject({ nonText: bytes });
    expect(service.getStatus("dev-impl@seat-rig")).toMatchObject({ ok: true, status: { permissions: { lastLaunchArguments: { observedAt: bytes } } } });
  });

  it("refuses, at construction, an event log that writes through another connection than the rig repository's", () => {
    const other = createFullTestDb();
    expect(() => composeSeatStatusService(composeRigRepository(db), { nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(other), inventory: inventoryOver(db) })).toThrow(/same database connection/);
    other.close();
  });

  afterEach(() => {
    db.close();
  });

  it("reports a confirmed missing current session as detached while preserving its registration", async () => {
    const { app, rigRepo: repo, sessionRegistry: registry } = createTestApp(db);
    const rig = repo.createRig("missing-seat");
    const node = repo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex" });
    const session = registry.registerSession(node.id, mintSessionName("dev-impl@missing-seat"));
    forceSessionStatus(registry, session.id, "running");
    forceStartupStatus(registry, session.id, "ready");
    seedSeatBinding(registry, node.id, { tmuxSession: session.sessionName, tmuxPane: "%1", attachmentType: "tmux" });
    const stored = db.prepare("SELECT * FROM sessions WHERE id = ?").get(session.id);
    new SeededSeatIdentityStore(db).upsert({
      nodeId: node.id, sessionName: session.sessionName,
      verdict: "pane_missing", reason: "session_missing", evidenceSource: "tmux_session",
      evidence: { registeredPane: "%1", observedPid: null, observedCommand: null, matchedLayer: null },
      observedAt: instantOf(new Date(Date.now() + 1)),
    });
    const res = await app.request(`/api/seat/status/${encodeURIComponent(session.sessionName)}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      // workspaces-siv6.5: a confirmed missing session (pane_missing/session_missing) must downrank
      // projected startup_status out of "ready" while preserving the stored registration row intact.
      session_status: "detached", session_reason: "session_missing", startup_status: "attention_required",
      occupant_lifecycle: "unknown", current_occupant: session.sessionName,
    });
    expect(db.prepare("SELECT * FROM sessions WHERE id = ?").get(session.id)).toEqual(stored);
  });

  it("returns honest no-handover defaults for an existing active node", () => {
    const rig = rigRepo.createRig("seat-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex", cwd: "/project" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@seat-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    forceStartupStatus(sessionRegistry, session.id, "ready", "2026-04-20T12:00:00Z");

    const result = service.getStatus("dev-impl@seat-rig");

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.status).toMatchObject({
      seat_ref: "dev-impl@seat-rig",
      rig_name: "seat-rig",
      logical_id: "dev.impl",
      current_occupant: "dev-impl@seat-rig",
      session_status: "running",
      startup_status: "ready",
      occupant_lifecycle: "active",
      continuity_outcome: null,
      handover_result: null,
      previous_occupant: null,
      handover_at: null,
    });
  });

  it("returns populated handover axes and provenance fields", () => {
    const rig = rigRepo.createRig("seat-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@seat-rig"));
    db.prepare(`
      UPDATE nodes SET
        occupant_lifecycle = 'retired',
        continuity_outcome = 'rebuilt',
        handover_result = 'partial',
        previous_occupant = 'old-impl@seat-rig',
        handover_at = '2026-04-20T13:00:00Z'
      WHERE id = ?
    `).run(node.id);

    const result = service.getStatus("dev.impl@seat-rig");

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.status.occupant_lifecycle).toBe("retired");
    expect(result.status.continuity_outcome).toBe("rebuilt");
    expect(result.status.handover_result).toBe("partial");
    expect(result.status.previous_occupant).toBe("old-impl@seat-rig");
    expect(result.status.handover_at).toBe("2026-04-20T13:00:00Z");
  });

  it("does not infer active lifecycle for a node with no current running session", () => {
    const rig = rigRepo.createRig("seat-rig");
    rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex" });

    const result = service.getStatus("dev.impl@seat-rig");

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.status.current_occupant).toBeNull();
    expect(result.status.occupant_lifecycle).toBe("unknown");
    expect(result.status.continuity_outcome).toBeNull();
    expect(result.status.handover_result).toBeNull();
  });

  it("resolves canonical pod coordinates for never-launched, dotted-member and stopped seats", () => {
    const rig = rigRepo.createRig("seat-rig");
    const pod = new SqlitePodRepository(db).createPod(rig.id, "dev", "Development");
    rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "terminal", podId: pod.id });
    rigRepo.addNode(rig.id, mintLogicalId("dev.member.dot"), { runtime: "terminal", podId: pod.id });
    const stopped = rigRepo.addNode(rig.id, mintLogicalId("dev.stopped"), { runtime: "terminal", podId: pod.id });
    const session = sessionRegistry.registerSession(stopped.id, mintSessionName("former-alias@seat-rig"));
    forceSessionStatus(sessionRegistry, session.id, "exited");

    expect(service.getStatus("dev-impl@seat-rig")).toMatchObject({
      ok: true,
      status: { logical_id: "dev.impl", current_occupant: null, occupant_lifecycle: "unknown" },
    });
    expect(service.getStatus("dev-member.dot@seat-rig")).toMatchObject({
      ok: true, status: { logical_id: "dev.member.dot" },
    });
    expect(service.getStatus("dev-stopped@seat-rig")).toMatchObject({
      ok: true, status: { logical_id: "dev.stopped", session_status: "exited" },
    });
    expect(service.getStatus("dev.impl@seat-rig")).toMatchObject({ ok: true });
    expect(service.getStatus("dev-missing@seat-rig")).toMatchObject({ ok: false, code: "seat_not_found" });

    const duplicate = rigRepo.createRig("seat-rig");
    rigRepo.addNode(duplicate.id, mintLogicalId("dev.impl"), { runtime: "terminal" });
    expect(service.getStatus("dev-impl@seat-rig")).toMatchObject({ ok: false, code: "seat_ambiguous" });
    db.prepare("UPDATE rigs SET archived_at = ? WHERE id = ?").run(new Date().toISOString(), duplicate.id);
    expect(service.getStatus("dev-impl@seat-rig")).toMatchObject({ ok: true });
  });

  it("the status route resolves an adopted seat by canonical, logical and raw session references", async () => {
    const setup = createTestApp(db);
    const rig = setup.rigRepo.createRig("seat-rig");
    const pod = new SqlitePodRepository(db).createPod(rig.id, "dev", "Development");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "terminal", podId: pod.id });
    setup.sessionRegistry.registerClaimedSession(node.id, "adopted-private-name");

    for (const ref of ["dev-impl@seat-rig", "dev.impl@seat-rig", "adopted-private-name"]) {
      const response = await setup.app.request(`/api/seat/status/${encodeURIComponent(ref)}`);
      expect(response.status, ref).toBe(200);
      expect(await response.json()).toMatchObject({
        logical_id: "dev.impl", current_occupant: "adopted-private-name", session_status: "running",
      });
    }
  });

  it("returns not found for an unknown seat reference", () => {
    const result = service.getStatus("missing@seat-rig");

    expect(result).toMatchObject({
      ok: false,
      code: "seat_not_found",
      guidance: "List seats with: rig ps --nodes",
    });
  });

  it("wires the daemon /api/seat/status route", async () => {
    const setup = createTestApp(db);
    const rig = setup.rigRepo.createRig("seat-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex" });
    const session = setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@seat-rig"));
    forceSessionStatus(setup.sessionRegistry, session.id, "running");

    const res = await setup.app.request("/api/seat/status/dev-impl%40seat-rig");
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      seat_ref: "dev-impl@seat-rig",
      rig_name: "seat-rig",
      logical_id: "dev.impl",
      occupant_lifecycle: "active",
      handover_result: null,
    });
  });
});

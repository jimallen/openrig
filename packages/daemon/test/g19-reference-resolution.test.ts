import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { systemClock } from "../src/adapters/system-clock.js";
// workspaces-1kzs3 (43k2 G19): slice, rig, and seat reference resolution.
// Pins F503 (slice ambiguity in /api/review/agents & ReviewGatherer/SliceIndexer),
// F509 (down route rigAdviceHandle uniqueness),
// F510 (queue sourceWorkspaces canonical rig resolution),
// F511 (activity/parked canonical rig + seat resolution),
// F512 (rig status + restore-check exact rigId resolution),
// F522 (seat renewals + sibling seatRef routes canonical resolution & 409 on seat_ambiguous).
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteLiveRigTopology } from "../src/adapters/sqlite-live-rig-topology.js";
import { DeliveryGuardError, type SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { nodeSliceIndexerFiles } from "../src/adapters/node-slice-indexer-files.js";
import { nodeReviewFiles } from "../src/adapters/node-review-files.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { SqliteReviewRecords } from "../src/adapters/sqlite-review-records.js";
import { SqliteMissionControlAuditSearch } from "../src/adapters/sqlite-mission-control-audit-search.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { ReviewGatherer } from "../src/domain/review/gather.js";
import { reviewRoutes } from "../src/routes/review.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { SqlitePendingRenewal } from "../src/adapters/sqlite-pending-renewal.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatLookup } from "../src/adapters/sqlite-seat-lookup.js";
import { activityRoutes } from "../src/routes/activity.js";
import { createRestoreCheckService } from "../src/adapters/restore-check-composition.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { setContextValue } from "./helpers/context.js";
import { must } from "./helpers/must.js";
import { instantOf } from "../src/domain/time-values.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

describe("workspaces-1kzs3 F503: slice ambiguity in SliceIndexer, ReviewGatherer.composeAgents, and GET /api/review/agents", () => {
  function setupDuplicateSliceWorld() {
    const root = makeTempDir("g19-f503-");
    const slicesRoot = path.join(root, "slices");
    for (const mission of ["alpha", "beta"]) {
      const dir = path.join(slicesRoot, mission, "slices", "shared");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "README.md"), `---\nstatus: active\n---\n# ${mission} shared\n`);
    }
    const db = createFullTestDb();
    cleanups.push(() => db.close());
    const queueItems = new SqliteQueueItems(db);
    const indexer = new SliceIndexer({
      files: nodeSliceIndexerFiles,
      queueItems,
      slicesRoot,
      dogfoodEvidenceRoot: path.join(root, "dogfood"),
      clock: nodeMonotonicClock,
    });
    const queueRepo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const gatherer = new ReviewGatherer({
      files: nodeReviewFiles,
      records: new SqliteReviewRecords(db),
      queueItems,
      queueTransitions: new SqliteQueueTransitions(db),
      actionQuestions: new SqliteMissionControlAuditSearch(db),
      repository: createNodeWorkspaceRepository(),
      indexer,
      gitRepoPath: null,
      clock: { now: () => instantOf(new Date("2026-12-15T00:00:00.000Z")) },
    });
    const app = new Hono();
    app.use("*", async (c, next) => {
      setContextValue(c, "reviewGatherer", gatherer);
      await next();
    });
    app.route("/api/review", reviewRoutes(undefined, nodeMonotonicClock));
    return { db, indexer, gatherer, queueRepo, app };
  }

  it("SliceIndexer.get refuses an unqualified ambiguous slice name instead of silently picking the first mission", () => {
    const { indexer } = setupDuplicateSliceWorld();
    expect(indexer.ambiguousMissions("shared")).toEqual(["alpha", "beta"]);
    expect(indexer.get("shared")).toBeNull();
    expect(indexer.get("shared", "alpha")?.missionId).toBe("alpha");
    expect(indexer.get("shared", "beta")?.missionId).toBe("beta");
  });

  it("ReviewGatherer.composeAgents refuses an unqualified ambiguous slice scope and honors explicit missionId", async () => {
    const { gatherer, queueRepo } = setupDuplicateSliceWorld();
    await queueRepo.create({
      sourceSession: "lead@openrig",
      destinationSession: "dev-alpha@openrig",
      body: "alpha work",
      tags: ["slice:shared", "mission:alpha"],
      nudge: false,
    });
    await queueRepo.create({
      sourceSession: "lead@openrig",
      destinationSession: "dev-beta@openrig",
      body: "beta work",
      tags: ["slice:shared", "mission:beta"],
      nudge: false,
    });
    expect(gatherer.composeAgents("slice:shared")).toBeNull();
    const betaBand = gatherer.composeAgents("slice:shared", "beta");
    expect(betaBand).not.toBeNull();
    expect(must(betaBand).rows.map((r) => r.sessionName)).toEqual(["dev-beta@openrig"]);
  });

  it("GET /api/review/agents?scope=slice:shared returns 409 slice_name_ambiguous and accepts ?mission= disambiguation", async () => {
    const { app, queueRepo } = setupDuplicateSliceWorld();
    await queueRepo.create({
      sourceSession: "lead@openrig",
      destinationSession: "dev-beta@openrig",
      body: "beta work",
      tags: ["slice:shared", "mission:beta"],
      nudge: false,
    });
    const ambiguous = await app.request("/api/review/agents?scope=slice:shared");
    expect(ambiguous.status).toBe(409);
    expect(await ambiguous.json()).toEqual({ error: "slice_name_ambiguous", name: "shared", missions: ["alpha", "beta"] });

    const qualified = await app.request("/api/review/agents?scope=slice:shared&mission=beta");
    expect(qualified.status).toBe(200);
    const body = (await qualified.json()) as { rows: { sessionName: string }[] };
    expect(body.rows.map((r) => r.sessionName)).toEqual(["dev-beta@openrig"]);
  });
});

describe("workspaces-1kzs3 F509: POST /api/down isUniqueName matches rigAdviceHandle", () => {
  it("treats an archived namesake as non-blocking (isUniqueName=true for the lone live rig)", async () => {
    const db = createFullTestDb();
    cleanups.push(() => db.close());
    const { app, rigRepo } = createTestApp(db);
    const archived = rigRepo.createRig("demo");
    rigRepo.archiveRig(archived.id);
    const live = rigRepo.createRig("demo");

    const res = await app.request("/api/down", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: live.id }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rigName: string; isUniqueName: boolean };
    expect(body.rigName).toBe("demo");
    expect(body.isUniqueName).toBe(true);
  });

  it("returns isUniqueName=false when another rig's id equals this rig's name (id precedence)", async () => {
    const db = createFullTestDb();
    cleanups.push(() => db.close());
    const { app, rigRepo } = createTestApp(db);
    db.prepare("INSERT INTO rigs (id, name, created_at, updated_at) VALUES (?, ?, datetime('now'), datetime('now'))")
      .run("collide-name", "other-rig");
    const named = rigRepo.createRig("collide-name");

    const res = await app.request("/api/down", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: named.id }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rigName: string; isUniqueName: boolean };
    expect(body.rigName).toBe("collide-name");
    expect(body.isUniqueName).toBe(false);
  });
});

function createAllMigratedDb() {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  cleanups.push(() => db.close());
  return db;
}

describe("workspaces-1kzs3 F510: queue target_repo sourceWorkspaces uses canonical rig resolution", () => {
  it("ignores an older archived namesake and validates target_repo against the live rig's workspace", async () => {
    const db = createAllMigratedDb();
    const { app, rigRepo } = createTestApp(db);
    const oldRig = rigRepo.createRig("app");
    db.prepare("UPDATE rigs SET workspace_json = ? WHERE id = ?").run(JSON.stringify({ repos: [{ name: "old-repo", path: "/tmp/old" }] }), oldRig.id);
    rigRepo.archiveRig(oldRig.id);

    const liveRig = rigRepo.createRig("app");
    db.prepare("UPDATE rigs SET workspace_json = ? WHERE id = ?").run(JSON.stringify({ repos: [{ name: "live-repo", path: "/tmp/live" }] }), liveRig.id);

    const okRes = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@app" },
      body: JSON.stringify({ sourceSession: "orch@app", destinationSession: "dev@app", body: "work", targetRepo: "live-repo", nudge: false }),
    });
    expect(okRes.status).toBe(201);

    const badRes = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@app" },
      body: JSON.stringify({ sourceSession: "orch@app", destinationSession: "dev@app", body: "work", targetRepo: "old-repo", nudge: false }),
    });
    expect(badRes.status).toBe(400);
    expect(await badRes.json()).toMatchObject({ error: "unknown_target_repo", knownRepos: ["live-repo"] });
  });

  it("honors exact rig id precedence over rig name", async () => {
    const db = createAllMigratedDb();
    const { app, rigRepo } = createTestApp(db);
    db.prepare("INSERT INTO rigs (id, name, created_at, updated_at) VALUES (?, ?, datetime('now'), datetime('now'))")
      .run("ref-rig", "something-else");
    db.prepare("UPDATE rigs SET workspace_json = ? WHERE id = ?").run(JSON.stringify({ repos: [{ name: "id-repo", path: "/tmp/id" }] }), "ref-rig");
    const byName = rigRepo.createRig("ref-rig");
    db.prepare("UPDATE rigs SET workspace_json = ? WHERE id = ?").run(JSON.stringify({ repos: [{ name: "name-repo", path: "/tmp/name" }] }), byName.id);

    const okRes = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@ref-rig" },
      body: JSON.stringify({ sourceSession: "orch@ref-rig", destinationSession: "dev@ref-rig", body: "work", targetRepo: "id-repo", nudge: false }),
    });
    expect(okRes.status).toBe(201);

    const badRes = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@ref-rig" },
      body: JSON.stringify({ sourceSession: "orch@ref-rig", destinationSession: "dev@ref-rig", body: "work", targetRepo: "name-repo", nudge: false }),
    });
    expect(badRes.status).toBe(400);
    expect(await badRes.json()).toMatchObject({ error: "unknown_target_repo", knownRepos: ["id-repo"] });
  });

  it("sibling SqliteLiveRigTopology uses resolveRigReference (returns null on ambiguous duplicate names, resolves exact rig id)", () => {
    const db = createAllMigratedDb();
    const { rigRepo } = createTestApp(db);
    const r1 = rigRepo.createRig("dup-topo");
    rigRepo.addNode(r1.id, mintLogicalId("dev.one"), { runtime: "claude-code" });
    const r2 = rigRepo.createRig("dup-topo");
    rigRepo.addNode(r2.id, mintLogicalId("dev.two"), { runtime: "claude-code" });
    const topo = new SqliteLiveRigTopology(db, rigRepo);
    expect(topo.liveLogicalIds("dup-topo")).toBeNull();
    expect(topo.liveLogicalIds(r2.id)).toEqual(["dev.two"]);
  });
});

describe("workspaces-1kzs3 F511: GET /api/activity/parked uses canonical rig & seat resolution", () => {
  function setupParkedWorld() {
    const db = createFullTestDb();
    cleanups.push(() => db.close());
    const clock = { now: 9_000_000 };
    const oracle = new SeatActivityService({
      tmux: { readPaneLastActivity: () => Promise.resolve(null) },
      defaultWindowSeconds: 3,
      clock: { now: () => c1InstantOf((() => new Date(clock.now))()) },
    });
    const bus = new EventBus(new SqliteRigEventLog(db));
    const queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const { app, rigRepo, sessionRegistry } = createTestApp(db, {
      appDeps: { seatActivityService: oracle, queueRepo },
    });
    const registerIdle = (nodeId: ReturnType<typeof mintNodeId>, sessionName: ReturnType<typeof mintSessionName>) => {
      const s = sessionRegistry.registerSession(nodeId, sessionName);
      forceSessionStatus(sessionRegistry, s.id, "running");
      oracle.declareRungInventory({ seatNodeId: nodeId, sessionName }, {
        adapterId: "tmux-generic",
        runtime: "tmux-generic",
        rungs: [{ rung: "window-sampling", lifecycleCoverage: "full", initialTrust: "authoritative" }],
      });
      oracle.reportEvidence({
        seatNodeId: nodeId,
        sessionName,
        rung: "window-sampling",
        sourceId: "tmux:window-activity",
        seq: 1,
        observedAt: new Date(clock.now).toISOString(),
        activity: "idle-at-prompt",
      });
    };
    return { db, app, rigRepo, registerIdle };
  }

  it("refuses ambiguous duplicate-name rigs with 409 rig_ambiguous and accepts exact ?rig=<rigId>", async () => {
    const { app, rigRepo, registerIdle } = setupParkedWorld();
    const r1 = rigRepo.createRig("dup");
    const r2 = rigRepo.createRig("dup");
    const n1 = rigRepo.addNode(r1.id, mintLogicalId("dev.a"), { runtime: "claude-code" });
    const n2 = rigRepo.addNode(r2.id, mintLogicalId("dev.b"), { runtime: "claude-code" });
    registerIdle(n1.id, mintSessionName("dev-a@dup"));
    registerIdle(n2.id, mintSessionName("dev-b@dup"));

    const amb = await app.request("/api/activity/parked?rig=dup");
    expect(amb.status).toBe(409);
    const ambBody = (await amb.json()) as { ok: boolean; code: string; rigIds: string[] };
    expect(ambBody.ok).toBe(false);
    expect(ambBody.code).toBe("rig_ambiguous");
    expect(ambBody.rigIds).toEqual([r1.id, r2.id]);

    const byId = await app.request(`/api/activity/parked?rig=${encodeURIComponent(r2.id)}`);
    expect(byId.status).toBe(200);
    const byIdBody = (await byId.json()) as { rig: { seats: { sessionName: string }[] } };
    expect(byIdBody.rig.seats.map((s) => s.sessionName)).toEqual(["dev-b@dup"]);
  });

  it("R2 F1: explicit ?rig=<rigId> wins over @rig in ?seat=name@dup so the 409 remedy works", async () => {
    const { app, rigRepo, registerIdle } = setupParkedWorld();
    const r1 = rigRepo.createRig("dup");
    const r2 = rigRepo.createRig("dup");
    const n1 = rigRepo.addNode(r1.id, mintLogicalId("exec.cos"), { runtime: "claude-code" });
    const n2 = rigRepo.addNode(r2.id, mintLogicalId("exec.cos"), { runtime: "claude-code" });
    registerIdle(n1.id, mintSessionName("exec-cos@dup"));
    registerIdle(n2.id, mintSessionName("exec-cos@dup"));

    // Without ?rig=, the @dup coordinate is ambiguous -> 409 rig_ambiguous offering ?rig=<rigId>.
    const amb = await app.request(`/api/activity/parked?seat=${encodeURIComponent("exec-cos@dup")}`);
    expect(amb.status).toBe(409);
    const ambBody = (await amb.json()) as { ok: boolean; code: string; error: string; rigIds: string[] };
    expect(ambBody.ok).toBe(false);
    expect(ambBody.code).toBe("rig_ambiguous");
    expect(ambBody.rigIds).toEqual([r1.id, r2.id]);
    expect(ambBody.error).toContain("?rig=<rigId>");

    // Following the exact remedy (?rig=<rigId>&seat=exec-cos@dup) resolves each rig's seat cleanly.
    const res1 = await app.request(
      `/api/activity/parked?rig=${encodeURIComponent(r1.id)}&seat=${encodeURIComponent("exec-cos@dup")}`,
    );
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      ok: boolean;
      seat: { seatNodeId: string; sessionName: string };
      scope: { rig: string; resolvedFrom: string };
    };
    expect(body1.ok).toBe(true);
    expect(body1.seat.seatNodeId).toBe(n1.id);
    expect(body1.seat.sessionName).toBe("exec-cos@dup");
    expect(body1.scope).toEqual({ rig: r1.id, resolvedFrom: "query-param" });

    const res2 = await app.request(
      `/api/activity/parked?rig=${encodeURIComponent(r2.id)}&seat=${encodeURIComponent("exec-cos@dup")}`,
    );
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as {
      ok: boolean;
      seat: { seatNodeId: string; sessionName: string };
      scope: { rig: string; resolvedFrom: string };
    };
    expect(body2.ok).toBe(true);
    expect(body2.seat.seatNodeId).toBe(n2.id);
    expect(body2.scope).toEqual({ rig: r2.id, resolvedFrom: "query-param" });
  });

  it("excludes archived namesake rigs from both rig lookup and running seat folding", async () => {
    const { app, rigRepo, registerIdle } = setupParkedWorld();
    const archived = rigRepo.createRig("live");
    const nArch = rigRepo.addNode(archived.id, mintLogicalId("dev.old"), { runtime: "claude-code" });
    registerIdle(nArch.id, mintSessionName("dev-old@live"));
    rigRepo.archiveRig(archived.id);

    const live = rigRepo.createRig("live");
    const nLive = rigRepo.addNode(live.id, mintLogicalId("dev.now"), { runtime: "claude-code" });
    registerIdle(nLive.id, mintSessionName("dev-now@live"));

    const res = await app.request("/api/activity/parked?rig=live");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rig: { seats: { sessionName: string }[] } };
    expect(body.rig.seats.map((s) => s.sessionName)).toEqual(["dev-now@live"]);
  });

  it("prefers exact nodeId over sessionName when resolving ?seat=", async () => {
    const db = createFullTestDb();
    cleanups.push(() => db.close());
    const clock = { now: 9_000_000 };
    const oracle = new SeatActivityService({
      tmux: { readPaneLastActivity: () => Promise.resolve(null) },
      defaultWindowSeconds: 3,
      clock: { now: () => c1InstantOf((() => new Date(clock.now))()) },
    });
    const rigId = mintRigId("rig-prec");
    db.prepare("INSERT INTO rigs (id, name, created_at, updated_at) VALUES (?, ?, datetime('now'), datetime('now'))").run(rigId, "prec");
    // Seat 1 is inserted FIRST with session_name = "shared-ref"
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, created_at) VALUES (?, ?, ?, 'claude-code', datetime('now'))")
      .run("node-first", rigId, "dev.first");
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'running', datetime('now'))")
      .run("sess-1", "node-first", "shared-ref");
    // Seat 2 is inserted SECOND with id = "shared-ref" (exact nodeId collision with Seat 1's session_name)
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, created_at) VALUES (?, ?, ?, 'claude-code', datetime('now'))")
      .run("shared-ref", rigId, "dev.second");
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'running', datetime('now'))")
      .run("sess-2", "shared-ref", "second@prec");

    for (const [nid, sname] of [["node-first", "shared-ref"], ["shared-ref", "second@prec"]] as const) {
      oracle.declareRungInventory({ seatNodeId: mintNodeId(nid), sessionName: mintSessionName(sname) }, {
        adapterId: "tmux-generic",
        runtime: "tmux-generic",
        rungs: [{ rung: "window-sampling", lifecycleCoverage: "full", initialTrust: "authoritative" }],
      });
      oracle.reportEvidence({
        seatNodeId: mintNodeId(nid),
        sessionName: sname,
        rung: "window-sampling",
        sourceId: "tmux:window-activity",
        seq: 1,
        observedAt: new Date(clock.now).toISOString(),
        activity: "idle-at-prompt",
      });
    }

    const app = new Hono();
    app.use("*", async (c, next) => {
      setContextValue(c, "seatActivityService", oracle);
      setContextValue(c, "queueRepo", { openObligations: () => [], getParkWakeStatus: () => null });
      setContextValue(c, "seatLookup", new SqliteSeatLookup(db));
      await next();
    });
    app.route("/api/activity", activityRoutes);

    const res = await app.request(`/api/activity/parked?rig=${encodeURIComponent(rigId)}&seat=shared-ref`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { seat: { seatNodeId: string; sessionName: string } };
    expect(body.seat.seatNodeId).toBe("shared-ref");
    expect(body.seat.sessionName).toBe("second@prec");
  });
});

describe("workspaces-1kzs3 F512: GET /api/rigs/:id/status and RestoreCheckService isolate exact rigId", () => {
  it("RestoreCheckService.checkWithLiveness({ rigId }) and GET /api/rigs/:id/status never fold a same-name rig's recovery plan", async () => {
    const db = createFullTestDb();
    cleanups.push(() => db.close());
    const tmux = mockTmuxAdapter();
    tmux.hasSession = (name: string) => Promise.resolve(name === "dev-a@dup-status");
    const { app, rigRepo, sessionRegistry, appDependencies } = createTestApp(db, { tmux });

    const rigA = rigRepo.createRig("dup-status");
    const liveCwd = makeTempDir("g19-f512-cwd-");
    const nodeA = rigRepo.addNode(rigA.id, mintLogicalId("dev.a"), { runtime: "tmux-generic", cwd: liveCwd });
    const sessA = sessionRegistry.registerSession(nodeA.id, mintSessionName("dev-a@dup-status"));
    forceSessionStatus(sessionRegistry, sessA.id, "running");
    db.prepare("UPDATE sessions SET startup_status = 'ready' WHERE id = ?").run(sessA.id);

    // Duplicate-name rigB has an unstarted claude-code seat with a missing cwd -> blocked recovery
    const rigB = rigRepo.createRig("dup-status");
    rigRepo.addNode(rigB.id, mintLogicalId("dev.b"), { runtime: "claude-code", cwd: path.join(liveCwd, "missing-subdir") });

    // Direct service check with exact rigId returns ONLY rigA (never rigB)
    const svc = createRestoreCheckService(
      rigRepo,
      sessionRegistry.sessionRecords,
      appDependencies.seatInventory,
      appDependencies.snapshotRepo,
      appDependencies.eventBus.eventLog,
      tmux,
      {
        runtimeAdapters: appDependencies.runtimeAdapters ?? {},
        specReader: appDependencies.podInstantiator,
        sessionRecords: appDependencies.sessionRecords,
        startupStore: appDependencies.restoreOrchestrator.orchestrator.startupStore,
        continuityStates: new SqliteContinuityStates(db),
      },
    );
    const byRigId = await svc.checkWithLiveness({ rigId: rigA.id, noQueue: true, noHooks: true, recoveryOnly: true });
    expect(byRigId.rigs.map((r) => r.rigId)).toEqual([rigA.id]);
    expect(byRigId.recovery.status).toBe("not_needed");
    expect(byRigId.recovery.blocked).toEqual([]);

    // Route GET /api/rigs/:id/status scopes recovery to rigA only: restore-check provenance is not_needed, never rigB's blocked recovery
    const res = await app.request(`/api/rigs/${rigA.id}/status`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rigId: string; status: string; src: string[]; perSeat: { logicalId: string }[] };
    expect(body.rigId).toBe(rigA.id);
    expect(body.perSeat.map((s) => s.logicalId)).toEqual(["dev.a"]);
    expect(body.src).toContain("restore-check: not_needed");

    // GET /api/restore-check?rig=<rigId> also resolves exact rigId
    const rcRes = await app.request(`/api/restore-check?rig=${encodeURIComponent(rigA.id)}&noQueue=true&noHooks=true`);
    expect(rcRes.status).toBe(200);
    const rcBody = (await rcRes.json()) as { rigs: { rigId: string }[] };
    expect(rcBody.rigs.map((r) => r.rigId)).toEqual([rigA.id]);
  });
});

describe("workspaces-1kzs3 F522: GET /api/seat/renewals/:seatRef and sibling seatRef routes enforce canonical resolution & 409 on seat_ambiguous", () => {
  it("GET /api/seat/renewals/:seatRef returns 409 seat_ambiguous even when a raw pending_renewals row matches the string", async () => {
    const db = createFullTestDb();
    cleanups.push(() => db.close());
    const store = new SqlitePendingRenewal(db);
    const { app, rigRepo, sessionRegistry } = createTestApp(db, { pendingRenewals: store });

    const r1 = rigRepo.createRig("dup");
    const r2 = rigRepo.createRig("dup");
    const n1 = rigRepo.addNode(r1.id, mintLogicalId("dev"), { runtime: "claude-code" });
    const n2 = rigRepo.addNode(r2.id, mintLogicalId("dev"), { runtime: "claude-code" });
    forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(n1.id, mintSessionName("dev@dup")).id, "running");
    forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(n2.id, mintSessionName("dev@dup")).id, "running");

    // Case 1: no rows — must still return 409, NOT 200 { renewals: [] }
    const emptyAmb = await app.request("/api/seat/renewals/dev%40dup");
    expect(emptyAmb.status).toBe(409);
    expect(await emptyAmb.json()).toMatchObject({ ok: false, code: "seat_ambiguous" });

    // Case 2: raw row exists with seat="dev@dup" — must STILL return 409, NOT bypass resolution
    store.create({
      id: "renew-amb",
      seat: "dev@dup",
      requestedAt: "2026-12-15T00:00:00.000Z",
      expiresAt: "2026-12-16T00:00:00.000Z",
      source: "rebuild",
      reason: "refresh",
      requestedBy: "lead@dup",
      state: "pending",
    });
    const withRowAmb = await app.request("/api/seat/renewals/dev%40dup");
    expect(withRowAmb.status).toBe(409);
    expect(await withRowAmb.json()).toMatchObject({ ok: false, code: "seat_ambiguous" });

    // Case 3: exact rigId disambiguates cleanly -> 200
    const byId = await app.request(`/api/seat/renewals/${encodeURIComponent(`dev@${r1.id}`)}`);
    expect(byId.status).toBe(200);
    expect(await byId.json()).toMatchObject({ renewals: [{ id: "renew-amb" }] });
  });

  it("GET /api/seat/renewals/:seatRef enforces exact rigId precedence over raw seat string", async () => {
    const db = createFullTestDb();
    cleanups.push(() => db.close());
    const store = new SqlitePendingRenewal(db);
    const { app, rigRepo, sessionRegistry } = createTestApp(db, { pendingRenewals: store });

    // Rig 1 has id="alpha", name="real-one", occupant="dev@real-one" (NO renewals)
    db.prepare("INSERT INTO rigs (id, name, created_at, updated_at) VALUES (?, ?, datetime('now'), datetime('now'))")
      .run("alpha", "real-one");
    const n1 = rigRepo.addNode(mintRigId("alpha"), mintLogicalId("dev"), { runtime: "claude-code" });
    forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(n1.id, mintSessionName("dev@real-one")).id, "running");

    // Rig 2 has name="alpha", occupant="dev@alpha" (HAS a renewal)
    const r2 = rigRepo.createRig("alpha");
    const n2 = rigRepo.addNode(r2.id, mintLogicalId("dev"), { runtime: "claude-code" });
    forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(n2.id, mintSessionName("dev@alpha")).id, "running");
    store.create({
      id: "renew-r2",
      seat: "dev@alpha",
      requestedAt: "2026-12-15T00:00:00.000Z",
      expiresAt: "2026-12-16T00:00:00.000Z",
      source: "rebuild",
      reason: "refresh",
      requestedBy: "lead@alpha",
      state: "pending",
    });

    // dev@alpha resolves to Rig 1 (id="alpha", occupant="dev@real-one") -> empty renewals, NOT r2's row!
    const res = await app.request("/api/seat/renewals/dev%40alpha");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ renewals: [] });
  });

  it("sibling POST /api/seat/handover/:seatRef (whenIdle:true) returns 409 on seat_ambiguous", async () => {
    const db = createFullTestDb();
    cleanups.push(() => db.close());
    const store = new SqlitePendingRenewal(db);
    const { app, rigRepo, sessionRegistry } = createTestApp(db, { pendingRenewals: store });
    const r1 = rigRepo.createRig("dup");
    const r2 = rigRepo.createRig("dup");
    const n1 = rigRepo.addNode(r1.id, mintLogicalId("dev"), { runtime: "claude-code" });
    const n2 = rigRepo.addNode(r2.id, mintLogicalId("dev"), { runtime: "claude-code" });
    forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(n1.id, mintSessionName("dev@dup")).id, "running");
    forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(n2.id, mintSessionName("dev@dup")).id, "running");

    const res = await app.request("/api/seat/handover/dev%40dup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ whenIdle: true, source: "rebuild", reason: "refresh" }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, code: "seat_ambiguous" });
  });

  it("sibling GET /api/seat/held-messages/:seatRef preserves 400 on seat_identity_ambiguous (sosy contract)", async () => {
    const db = createFullTestDb();
    cleanups.push(() => db.close());
    const tmux = mockTmuxAdapter();
    tmux.deliveryGuard = stubOf<SeatDeliveryGuard>({
      target: () => { throw new DeliveryGuardError("seat_identity_ambiguous", "Ambiguous seat ref"); },
    });
    const { app } = createTestApp(db, { tmux });

    const res = await app.request("/api/seat/held-messages/dev%40dup");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "Ambiguous seat ref" });
  });
});

import { describe, it, expect, vi } from "vitest";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import { createApp } from "../src/server.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

interface DownResponse {
  error?: string;
  deleteBlocked?: boolean;
  deleted?: boolean;
  errors?: string[];
  snapshotId?: string;
  rigName?: string;
}

async function jsonOf<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}


describe("POST /api/down route", () => {
  // R1: missing rigId -> 400
  it("returns 400 when rigId is missing", async () => {
    const { app } = createTestApp(createFullTestDb());
    const res = await app.request("/api/down", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    const body = await jsonOf<DownResponse>(res);
    expect(body.error).toMatch(/rigId/);
  });

  // R2: nonexistent rig -> 404
  it("returns 404 for nonexistent rig", async () => {
    const { app } = createTestApp(createFullTestDb());
    const res = await app.request("/api/down", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: "nonexistent-rig" }),
    });
    expect(res.status).toBe(404);
    const body = await jsonOf<DownResponse>(res);
    expect(body.error).toMatch(/not found/i);
  });

  // R3: --delete blocked by kill failure -> 409
  it("returns 409 when delete is blocked by kill failures", async () => {
    const tmux = mockTmuxAdapter();
    (tmux.killSession as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false, message: "kill failed" });
    // The session is live, so teardown has something to kill and the kill fails. (The default double answers 'absent' to the
    // classified probe, in which case there is nothing to kill and the delete rightly goes ahead.)
    (tmux.hasSession as ReturnType<typeof vi.fn>).mockResolvedValue(true);
    const db = createFullTestDb();
    const { app, rigRepo, sessionRegistry } = createTestApp(db, { tmux });

    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("n1"));
    const session = sessionRegistry.registerSession(node.id, mintSessionName("r01-dev1"));
    forceSessionStatus(sessionRegistry, session.id, "running");

    const res = await app.request("/api/down", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id, delete: true }),
    });
    expect(res.status).toBe(409);
    const body = await jsonOf<DownResponse>(res);
    expect(body.deleteBlocked).toBe(true);
    expect(body.deleted).toBe(false);
  });

  // R4: same-db-handle invariant
  it("throws if teardownOrchestrator uses a different db", () => {
    const db1 = createFullTestDb();
    const testApp1 = createTestApp(db1);

    // Build a valid RigTeardownOrchestrator on a separate db
    const db2 = createFullTestDb();
    const { teardownOrchestrator: foreignTeardown } = createTestApp(db2);

    expect(() => {
      createApp({
        ...testApp1.appDependencies,
        teardownOrchestrator: foreignTeardown,
      });
    }).toThrow(/teardownOrchestrator must share the same db handle/);
  });

  // R5: internal delete failure -> 500 (via route catch, not TeardownResult)
  it("returns 500 for internal delete failure (not 409)", async () => {
    const tmux = mockTmuxAdapter();
    const db = createFullTestDb();
    const { app, rigRepo, sessionRegistry } = createTestApp(db, { tmux });

    const rig = rigRepo.createRig("test-rig-2");
    const node = rigRepo.addNode(rig.id, mintLogicalId("n1"));
    const session = sessionRegistry.registerSession(node.id, mintSessionName("r01-dev1"));
    forceSessionStatus(sessionRegistry, session.id, "running");

    // Kill succeeds but deleteRig throws (internal failure during atomicDelete)
    const origDelete = rigRepo.deleteRig.bind(rigRepo);
    rigRepo.deleteRig = () => { throw new Error("disk full"); };

    const res = await app.request("/api/down", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id, delete: true }),
    });
    expect(res.status).toBe(500);
    const body = await jsonOf<DownResponse>(res);
    // Route returns TeardownResult when orchestrator catches internally
    // but this path propagates via the non-alreadyStopped branch's try-catch
    expect(body.deleted).toBe(false);
    expect(body.deleteBlocked).toBe(false);

    rigRepo.deleteRig = origDelete;
  });

  // R6: --delete + snapshot failure + successful delete -> 200
  it("returns 200 when delete succeeds despite snapshot warnings", async () => {
    const tmux = mockTmuxAdapter();
    const db = createFullTestDb();
    const { app, rigRepo, sessionRegistry, snapshotCapture } = createTestApp(db, { tmux });

    const rig = rigRepo.createRig("test-rig-3");
    const node = rigRepo.addNode(rig.id, mintLogicalId("n1"));
    const session = sessionRegistry.registerSession(node.id, mintSessionName("r01-dev1"));
    forceSessionStatus(sessionRegistry, session.id, "running");

    // Sabotage snapshot to produce an error
    const origCapture = snapshotCapture.captureSnapshot.bind(snapshotCapture);
    snapshotCapture.captureSnapshot = () => { throw new Error("snapshot disk full"); };

    const res = await app.request("/api/down", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id, delete: true, snapshot: true }),
    });
    // Snapshot failure → errors[], but delete still succeeds → 200
    expect(res.status).toBe(200);
    const body = await jsonOf<DownResponse>(res);
    expect(body.deleted).toBe(true);
    expect(must(body.errors).length).toBeGreaterThan(0);

    snapshotCapture.captureSnapshot = origCapture;
  });

  // NS-T06: auto-snapshot on down
  it("auto-snapshots before teardown (auto-pre-down)", async () => {
    const db = createFullTestDb();
    const { app, rigRepo, sessionRegistry } = createTestApp(db);
    const rig = rigRepo.createRig("auto-snap-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("impl"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("r01-impl"));
    forceSessionStatus(sessionRegistry, session.id, "running");

    const res = await app.request("/api/down", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id }),
    });
    expect(res.status).toBe(200);
    const body = await jsonOf<DownResponse>(res);
    // Auto-snapshot should have been created
    expect(body.snapshotId).toBeTruthy();
    // Verify snapshot kind
    const snap = db.prepare("SELECT kind FROM snapshots WHERE id = ?").get(body.snapshotId) as { kind: string } | undefined;
    expect(snap?.kind).toBe("auto-pre-down");
    db.close();
  });

  // NS-T06: down response includes rig name for handoff
  it("response includes rigName for post-command handoff", async () => {
    const db = createFullTestDb();
    const { app, rigRepo, sessionRegistry } = createTestApp(db);
    const rig = rigRepo.createRig("handoff-test");
    const node = rigRepo.addNode(rig.id, mintLogicalId("impl"));
    const session = sessionRegistry.registerSession(node.id, mintSessionName("r01-impl"));
    forceSessionStatus(sessionRegistry, session.id, "running");

    const res = await app.request("/api/down", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: rig.id }),
    });
    const body = await jsonOf<DownResponse>(res);
    expect(body.rigName).toBe("handoff-test");
    db.close();
  });
});

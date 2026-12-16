// The route wiring of the refusal prediction: `POST /api/up` with plan:true and `GET /api/restore-check?fresh=...` ask
// the functions RestoreOrchestrator calls (the agreement table in restore-check-predicts-refusals.test.ts proves they
// agree with a real restore; this file proves the deployed routes actually use them).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

interface UpPlanBody {
  mutated: boolean;
  nodes: { logicalId: string; wouldRefuse?: string }[];
  refusalPredictionError?: string;
}

interface RestoreCheckBody {
  checks: { check: string; status: string; evidence: string }[];
}

interface RigStatusBody {
  src: string[];
}

interface SnapshotDataShape {
  nodeStartupContext: Record<string, { resolvedStartupFiles: (string | null)[] }>;
}

describe("refusal prediction through the routes", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;

  beforeEach(() => {
    db = createFullTestDb();
    setup = createTestApp(db, { wireRuntimeAdapters: true });
    const rig = setup.rigRepo.createRig("pred-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    // A rig whose recorded spec source no longer exists: a seat listed with --fresh is refused, one that is not is not.
    setup.rigRepo.setRigSpecSource(rig.id, "/nonexistent-of32/rig.yaml");
    const session = setup.sessionRegistry.registerSession(node.id, mintSessionName("worker@pred-rig"));
    db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, status = ? WHERE id = ?").run("claude_name", "tok-1", "running", session.id);
    setup.snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
    forceSessionStatus(setup.sessionRegistry, session.id, "detached");
  });

  afterEach(() => db.close());

  const plan = (extra: Record<string, unknown>) => setup.app.request("/api/up", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sourceRef: "pred-rig", plan: true, ...extra }),
  });

  it("`rig up --existing --fresh <seat> --plan` names the refusal restore would give, and mutates nothing", async () => {
    const restoreSpy = vi.spyOn(setup.restoreOrchestrator, "restore");
    const sessionsBefore = db.prepare("SELECT * FROM sessions ORDER BY id").all();

    const res = await plan({ freshLogicalIds: ["worker"] });

    expect(res.status).toBe(200);
    const body = (await res.json()) as UpPlanBody;
    expect(body.mutated).toBe(false);
    expect(must(body.nodes[0]).logicalId).toBe("worker");
    expect(must(body.nodes[0]).wouldRefuse).toContain("/nonexistent-of32/rig.yaml");
    expect(must(body.nodes[0]).wouldRefuse).toContain("the file (or a link on its path) no longer exists");
    expect(body.refusalPredictionError).toBeUndefined();
    expect(restoreSpy).not.toHaveBeenCalled();
    expect(db.prepare("SELECT * FROM sessions ORDER BY id").all()).toEqual(sessionsBefore);
  });

  it("the same plan with `--startup-from stored` names no refusal: the seat has no spec read to fail", async () => {
    // The seat has no saved startup context in this fixture, so the stored source falls back to the snapshot's copy.
    const body = (await (await plan({ freshLogicalIds: ["worker"], startupFrom: "stored" })).json()) as UpPlanBody;

    expect(must(body.nodes[0]).wouldRefuse).toBeUndefined();
  });

  it("a plan that lists no seat names no refusal", async () => {
    const body = (await (await plan({})).json()) as UpPlanBody;

    expect(must(body.nodes[0]).wouldRefuse).toBeUndefined();
  });

  it("GET /api/restore-check?fresh=<seat> is red with the refusal; without fresh it is not", async () => {
    const listed = (await (await setup.app.request("/api/restore-check?rig=pred-rig&noQueue=true&noHooks=true&fresh=worker")).json()) as RestoreCheckBody;
    const plain = (await (await setup.app.request("/api/restore-check?rig=pred-rig&noQueue=true&noHooks=true")).json()) as RestoreCheckBody;

    const pre = (result: { checks: { check: string; status: string; evidence: string }[] }) => must(result.checks.find((c) => c.check === "rig.pred-rig.restore-preconditions"));
    expect(pre(listed).status).toBe("red");
    expect(pre(listed).evidence).toContain("fresh_start_refused: Fresh start refused for worker:");
    expect(pre(listed).evidence).toContain("the file (or a link on its path) no longer exists");
    expect(pre(plain).evidence).not.toContain("fresh_start_refused");
  });

  // The rig-status route folds the same restore-check, and must ask restore's decisions too: a rig whose saved startup
  // context restore cannot replay is blocked there, not "actionable" because the snapshot's clean copy looked fine.
  it("GET /api/rigs/:id/status folds a blocked restore-check for a saved context restore cannot replay", async () => {
    const rig = setup.rigRepo.createRig("status-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    const session = setup.sessionRegistry.registerSession(node.id, mintSessionName("worker@status-rig"));
    db.prepare("UPDATE sessions SET restore_policy = 'checkpoint_only', status = 'exited' WHERE id = ?").run(session.id);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')").run(node.id);
    setup.snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
    const status = async () => ((await (await setup.app.request(`/api/rigs/${rig.id}/status`)).json()) as RigStatusBody).src;

    expect(await status()).toContain("restore-check: actionable");
    // The saved list of startup files has an empty member. OF-36: restore treats that row as unreadable and replays the
    // newest snapshot copy it can use, here the clean one: still actionable.
    db.prepare("UPDATE node_startup_context SET resolved_files_json = '[null]' WHERE node_id = ?").run(node.id);
    expect(await status()).toContain("restore-check: actionable");
    // The only snapshot's copy is broken too (as when `rig down` copied the broken row): restore refuses before it starts
    // anything, and the status route folds that refusal.
    const snap = db.prepare("SELECT id, data FROM snapshots WHERE rig_id = ?").get(rig.id) as { id: string; data: string };
    const data = JSON.parse(snap.data) as SnapshotDataShape;
    must(data.nodeStartupContext[node.id]).resolvedStartupFiles = [null];
    db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snap.id);

    expect(await status()).toContain("restore-check: blocked");
  });

  // Review nit R-4 (b712d20c): `restore` always targets one rig (`rig up <rig> --fresh <seat>`). Without a rig filter the
  // listed seat name was looked up in EVERY rig, so a rig the operator is not restoring turned the check red.
  // Measured at b712d20c: with a second rig sharing the seat name and a broken spec source, fresh=worker without ?rig
  // returned that other rig's refusal.
  it("GET /api/restore-check?fresh=<seat> without ?rig is refused, and names why; with ?rig other rigs are not predicted", async () => {
    const other = setup.rigRepo.createRig("other-rig");
    const node = setup.rigRepo.addNode(other.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    setup.rigRepo.setRigSpecSource(other.id, "/nonexistent-of32-other/rig.yaml");
    const session = setup.sessionRegistry.registerSession(node.id, mintSessionName("worker@other-rig"));
    db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, status = ? WHERE id = ?").run("claude_name", "tok-2", "running", session.id);
    setup.snapshotCapture.captureSnapshot(other.id, "auto-pre-down");
    forceSessionStatus(setup.sessionRegistry, session.id, "detached");

    const unscoped = await setup.app.request("/api/restore-check?noQueue=true&noHooks=true&fresh=worker");
    expect(unscoped.status).toBe(400);
    expect(await unscoped.json()).toMatchObject({ code: "fresh_requires_rig" });

    const scoped = (await (await setup.app.request("/api/restore-check?rig=pred-rig&noQueue=true&noHooks=true&fresh=worker")).json()) as RestoreCheckBody;
    const evidence = JSON.stringify(scoped.checks);
    expect(evidence).toContain("Fresh start refused for worker");
    expect(evidence).not.toContain("nonexistent-of32-other");
  });

  it("GET /api/restore-check rejects a --startup-from it does not know", async () => {
    const res = await setup.app.request("/api/restore-check?rig=pred-rig&fresh=worker&startupFrom=latest");

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "invalid_startup_from" });
  });
});

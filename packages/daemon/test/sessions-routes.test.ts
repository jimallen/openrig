import { nodeProcessIdentity } from "../src/adapters/node-process-identity.js";
import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { c5MonotonicClock } from "./helpers/c5-real-clocks.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { SnapshotData } from "../src/domain/snapshot-repository.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { createFullTestDb, createTestApp, mockTmuxAdapter, mockTmuxAdapterMembers } from "./helpers/test-app.js";
import { probeSessionFromHasSession } from "./helpers/probe-from-has-session.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SeatCredentials } from "../src/domain/seat-identity/seat-credentials.js";
import { SqliteSeatCredentialStore, cryptoSeatCredentialSource } from "../src/adapters/sqlite-seat-credentials.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { must } from "./helpers/must.js";
interface SessionListItem {
  sessionName?: string;
  nodeId?: string;
  logicalId?: string;
  nodeKind?: string;
  canonicalSessionName?: string;
  permissionDrift?: unknown;
  agentActivity: {
    sampledAt?: string;
    state?: string;
    reason?: string;
    evidenceSource?: string;
    fallback?: boolean;
    stale?: boolean;
    rawEvent?: string;
    rawSubtype?: string;
  };
}

interface SessionRouteBody {
  ok?: boolean;
  code?: string;
  error?: string;
  detail?: string;
  warnings?: string[];
  sessionName?: string;
  session: { sessionName: string };
  binding: { tmuxSession: string };
  launched: { logicalId: string; status: string }[];
  logicalId?: string;
  nodeKind?: string;
  startupFiles?: unknown[];
  recentEvents?: unknown[];
  permissionDrift?: unknown;
  activity?: Record<string, unknown>;
  peers: { logicalId: string; canonicalSessionName: string; runtime: string }[];
  edges: {
    outgoing: { kind: string; to: { logicalId: string } }[];
    incoming: { kind?: string; from: { logicalId: string } }[];
  };
  compactSpec: {
    name: string;
    version: string;
    profile: string;
    skillCount: number;
    guidanceCount: number;
  };
  transcript: {
    enabled: boolean;
    path: string | null;
    tailCommand: string | null;
  };
}

async function readJson<T = SessionRouteBody>(res: Response): Promise<T> {
  return (await res.json()) as T;
}


describe("Session routes", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createFullTestDb();
  });

  afterEach(() => {
    db.close();
  });

  it("GET /api/rigs/:rigId/sessions -> session list", async () => {
    const { app, rigRepo, sessionRegistry } = createTestApp(db);
    const rig = rigRepo.createRig("r01");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev1-impl"));
    sessionRegistry.registerSession(node.id, mintSessionName("r01-dev1-impl"));

    const res = await app.request(`/api/rigs/${rig.id}/sessions`);
    expect(res.status).toBe(200);
    const body = await readJson<SessionListItem[]>(res);
    expect(body).toHaveLength(1);
    expect(must(body[0]).sessionName).toBe("r01-dev1-impl");
  });


  it("POST clear-attention re-scopes a legacy attempt-zero reconciliation to the real restore attempt", async () => {
    const tmux = stubOf<TmuxAdapter>({
      ...mockTmuxAdapterMembers(),
      probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(true)),
      listPanes: vi.fn(() => Promise.resolve([{ id: "%1", index: 0, cwd: "/", width: 80, height: 24, active: true }])),
      getPanePid: vi.fn(() => Promise.resolve(1234)),
      getPaneCommand: vi.fn(() => Promise.resolve("claude")),
      capturePaneContent: vi.fn(() => Promise.resolve("Claude Code v2.1.89\n ❯ accept edits on")),
    });
    const { app, rigRepo, sessionRegistry, eventBus } = createTestApp(db, {
      tmux,
      listProcesses: () => Promise.resolve([
        { pid: 1234, ppid: 1, command: "zsh" },
        { pid: 1235, ppid: 1234, command: "claude.exe --resume tok-abc-123" },
      ]),
    });
    const rig = rigRepo.createRig("r90");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });
    const sessionName = "r90-worker";
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessionName });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(sessionName));
    forceSessionStatus(sessionRegistry, session.id, "running");
    forceStartupStatus(sessionRegistry, session.id, "ready");
    db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = ? WHERE id = ?")
      .run("tok-abc-123", session.id);
    const started = eventBus.emit({
      type: "restore.started",
      rigId: rig.id,
      snapshotId: "snap-1",
      intendedRoster: [{ nodeId: node.id, logicalId: mintLogicalId("worker") }],
    });
    eventBus.emit({
      type: "restore.completed",
      rigId: rig.id,
      snapshotId: "snap-1",
      result: {
        snapshotId: "snap-1",
        preRestoreSnapshotId: null,
        rigResult: "partially_restored",
        nodes: [{ nodeId: node.id, logicalId: mintLogicalId("worker"), status: "attention_required" }],
        warnings: [],
      },
    });
    eventBus.emit({
      type: "restore.outcome_reconciled",
      rigId: rig.id,
      nodeId: node.id,
      attemptId: 0,
      from: "attention_required",
      to: "operator_recovered",
      evidence: { source: "clear_attention_evidence", kind: "fresh_activity", runtimeCwdVerified: false },
    });

    const cleared = await app.request(`/api/sessions/${encodeURIComponent(sessionName)}/clear-attention`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });

    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({
      ok: true,
      clearedBy: "evidence",
      clearedClasses: ["restore_outcome"],
      derivedEvidence: {
        source: "restore_runtime_truth",
        attemptId: started.seq,
        resumeTokenUsed: true,
      },
    });

    const status = await app.request(`/api/rigs/${rig.id}/restore/status/${String(started.seq)}`);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({
      ok: true,
      attemptId: started.seq,
      currentIntendedSetVerdict: "fully_restored",
      reconciliations: [{ nodeId: node.id, to: "operator_recovered" }],
    });
    const reconciliations = db.prepare(
      "SELECT json_extract(payload, '$.attemptId') AS attemptId FROM events WHERE type = 'restore.outcome_reconciled' ORDER BY seq",
    ).all() as { attemptId: number }[];
    expect(reconciliations.map((row) => row.attemptId)).toEqual([0, started.seq]);
  });

  // workspaces-43k2.5: an unpodded seat launches through the node launcher, not restore; restore's archived rule is asked first.
  it("POST .../launch of a seat in an archived rig -> 409 rig_archived, no session made (workspaces-43k2.5)", async () => {
    const { app, rigRepo } = createTestApp(db);
    const rig = rigRepo.createRig("r-archived");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev1-impl"), { role: "worker" });
    expect(rigRepo.archiveRig(rig.id)).toBe(true);

    const res = await app.request(`/api/rigs/${rig.id}/nodes/dev1-impl/launch`, { method: "POST" });
    expect(res.status).toBe(409);
    expect((await readJson(res)).code).toBe("rig_archived");
    expect((db.prepare("SELECT count(*) AS n FROM sessions WHERE node_id = ?").get(node.id) as { n: number }).n).toBe(0);
  });

  it("POST .../launch -> 201 + sessionName + session + binding, binding.tmuxSession === sessionName", async () => {
    const { app, rigRepo } = createTestApp(db);
    const rig = rigRepo.createRig("r01");
    rigRepo.addNode(rig.id, mintLogicalId("dev1-impl"), { role: "worker" });

    const res = await app.request(`/api/rigs/${rig.id}/nodes/dev1-impl/launch`, {
      method: "POST",
    });
    expect(res.status).toBe(201);
    const body = await readJson(res);
    expect(body.sessionName).toBe("r01-dev1-impl");
    expect(body.session).toBeDefined();
    expect(body.session.sessionName).toBe("r01-dev1-impl");
    expect(body.binding).toBeDefined();
    expect(body.binding.tmuxSession).toBe("r01-dev1-impl");
    expect(body.binding.tmuxSession).toBe(body.sessionName);
  });

  it("refuses a stored retired pda node through the launch route before creating a session", async () => {
    const tmux = mockTmuxAdapter();
    const createSession = vi.spyOn(tmux, "createSession");
    const { app, rigRepo, sessionRegistry } = createTestApp(db, { tmux });
    const rig = rigRepo.createRig("legacy-launch");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.legacy"), { runtime: "terminal" });
    db.prepare("UPDATE nodes SET runtime = ?, pda_binding = ? WHERE id = ?").run("pda", '{"agent":"legacy"}', node.id);

    const res = await app.request(`/api/rigs/${rig.id}/nodes/dev.legacy/launch`, { method: "POST" });
    expect(res.status).toBe(409);
    const body = await res.json() as { ok: boolean; code: string; message: string };
    expect(body).toMatchObject({ ok: false, code: "unsupported_runtime" });
    expect(body.message).toMatch(/unsupported.*pda/i);
    expect(createSession).not.toHaveBeenCalled();
    expect(sessionRegistry.getSessionsForRig(rig.id)).toHaveLength(0);
    expect(db.prepare("SELECT pda_binding FROM nodes WHERE id = ?").get(node.id)).toEqual({ pda_binding: '{"agent":"legacy"}' });
  });

  it("still launches a stored terminal node through the launch route", async () => {
    const tmux = mockTmuxAdapter();
    const createSession = vi.spyOn(tmux, "createSession");
    const { app, rigRepo, sessionRegistry } = createTestApp(db, { tmux });
    const rig = rigRepo.createRig("terminal-launch");
    rigRepo.addNode(rig.id, mintLogicalId("dev.control"), { runtime: "terminal" });
    const res = await app.request(`/api/rigs/${rig.id}/nodes/dev.control/launch`, { method: "POST" });
    expect(res.status).toBe(201);
    expect(createSession).toHaveBeenCalledOnce();
    expect(sessionRegistry.getSessionsForRig(rig.id)).toHaveLength(1);
  });

  it("launches an unpodded terminal seat addressed by its node id", async () => {
    const tmux = mockTmuxAdapter();
    const { app, rigRepo, sessionRegistry } = createTestApp(db, { tmux });
    const rig = rigRepo.createRig("node-id-launch");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "terminal" });
    const response = await app.request(`/api/rigs/${rig.id}/nodes/${node.id}/launch`, { method: "POST" });
    expect(response.status).toBe(201);
    expect(sessionRegistry.getSessionsForRig(rig.id)).toHaveLength(1);
  });

  it("prefers an exact node id over another seat's matching logical id", async () => {
    const { app, rigRepo, sessionRegistry } = createTestApp(db, { tmux: mockTmuxAdapter() });
    const rig = rigRepo.createRig("node-ref-collision");
    const other = rigRepo.addNode(rig.id, mintLogicalId("other"), { runtime: "terminal" });
    const target = rigRepo.addNode(rig.id, mintLogicalId("target"), { runtime: "terminal" });
    db.prepare("UPDATE nodes SET logical_id = ? WHERE id = ?").run(target.id, other.id);
    const response = await app.request(`/api/rigs/${rig.id}/nodes/${target.id}/launch`, { method: "POST" });
    expect(response.status).toBe(201);
    expect(sessionRegistry.getSessionsForRig(rig.id).map((session) => session.nodeId)).toEqual([target.id]);
  });

  it("does not launch a node belonging to another rig", async () => {
    const { app, rigRepo, sessionRegistry } = createTestApp(db, { tmux: mockTmuxAdapter() });
    const rig = rigRepo.createRig("node-ref-rig");
    const other = rigRepo.createRig("node-ref-other");
    const node = rigRepo.addNode(other.id, mintLogicalId("worker"), { runtime: "terminal" });
    const response = await app.request(`/api/rigs/${rig.id}/nodes/${node.id}/launch`, { method: "POST" });
    expect(response.status).toBe(404);
    expect(sessionRegistry.getSessionsForRig(other.id)).toHaveLength(0);
  });

  it("refuses an archived seat addressed by node id before launching", async () => {
    const tmux = mockTmuxAdapter();
    const createSession = vi.spyOn(tmux, "createSession");
    const { app, rigRepo } = createTestApp(db, { tmux });
    const rig = rigRepo.createRig("archived-node-ref");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "terminal" });
    expect(rigRepo.archiveRig(rig.id)).toBe(true);
    const response = await app.request(`/api/rigs/${rig.id}/nodes/${node.id}/launch`, { method: "POST" });
    expect(response.status).toBe(409);
    expect((await readJson(response)).code).toBe("rig_archived");
    expect(createSession).not.toHaveBeenCalled();
  });

  it("routes a pod seat addressed by node id through its restore eligibility check", async () => {
    const { app, rigRepo } = createTestApp(db);
    const podRepo = new SqlitePodRepository(db);
    const rig = rigRepo.createRig("pod-node-ref");
    const pod = podRepo.createPod(rig.id, "dev", "Development");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", podId: pod.id, agentRef: "local:agents/impl", profile: "default" });
    const response = await app.request(`/api/rigs/${rig.id}/nodes/${node.id}/launch`, { method: "POST" });
    expect(response.status).toBe(409);
    expect((await readJson(response)).code).toBe("startup_source_unavailable");
  });

  it("POST .../launch already-bound -> 409", async () => {
    const { app, rigRepo, sessionRegistry } = createTestApp(db);
    const rig = rigRepo.createRig("r01");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev1-impl"));
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "r01-dev1-impl" });

    const res = await app.request(`/api/rigs/${rig.id}/nodes/dev1-impl/launch`, {
      method: "POST",
    });
    expect(res.status).toBe(409);
  });

  // OF-69: the person can fix a missing seat folder (create it), so the refusal is a 4xx that keeps its code, not a 500.
  it("POST .../launch on a seat whose folder is gone -> 409 seat_cwd_unusable, nothing launched", async () => {
    const { app, rigRepo, sessionRegistry } = createTestApp(db);
    const rig = rigRepo.createRig("r01");
    const gone = "/nonexistent-u12-seat-folder/impl";
    rigRepo.addNode(rig.id, mintLogicalId("dev1-impl"), { cwd: gone });

    const res = await app.request(`/api/rigs/${rig.id}/nodes/dev1-impl/launch`, { method: "POST" });

    expect(res.status).toBe(409);
    expect(await readJson(res)).toMatchObject({ ok: false, code: "seat_cwd_unusable" });
    expect(sessionRegistry.getSessionsForRig(rig.id)).toHaveLength(0);
  });

  it("POST .../launch on a seat whose own Claude home is gone -> 409 claude_config_dir_missing, nothing launched", async () => {
    const { app, rigRepo, sessionRegistry } = createTestApp(db);
    const rig = rigRepo.createRig("r01");
    rigRepo.addNode(rig.id, mintLogicalId("dev1-impl"), { runtime: "claude-code", claudeConfigDir: "/nonexistent-claude-home/cel" });

    const res = await app.request(`/api/rigs/${rig.id}/nodes/dev1-impl/launch`, { method: "POST" });

    expect(res.status).toBe(409);
    expect(await readJson(res)).toMatchObject({ ok: false, code: "claude_config_dir_missing" });
    expect(sessionRegistry.getSessionsForRig(rig.id)).toHaveLength(0);
  });

  it("POST .../launch nonexistent node -> 404", async () => {
    const { app, rigRepo } = createTestApp(db);
    const rig = rigRepo.createRig("r01");

    const res = await app.request(`/api/rigs/${rig.id}/nodes/nonexistent/launch`, {
      method: "POST",
    });
    expect(res.status).toBe(404);
  });

  it("POST .../launch with ordinary rig name normalizes to r00-managed session name", async () => {
    const { app, rigRepo } = createTestApp(db);
    // Ordinary rig names are normalized into the managed r00- namespace.
    const rig = rigRepo.createRig("badname");
    rigRepo.addNode(rig.id, mintLogicalId("worker"));

    const res = await app.request(`/api/rigs/${rig.id}/nodes/worker/launch`, {
      method: "POST",
    });
    expect(res.status).toBe(201);
    const body = await readJson(res);
    expect(body.sessionName).toBe("r00-badname-worker");
    expect(body.session.sessionName).toBe("r00-badname-worker");
    expect(body.binding.tmuxSession).toBe("r00-badname-worker");
  });

  it("POST .../launch routes pod-aware nodes through launchNodeSubset (OPR.0.3.4.11)", async () => {
    const { app, rigRepo } = createTestApp(db);
    const podRepo = new SqlitePodRepository(db);
    const rig = rigRepo.createRig("pod-rig");
    const pod = podRepo.createPod(rig.id, "dev", "Development");
    rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), {
      runtime: "claude-code",
      podId: pod.id,
      agentRef: "local:agents/impl",
      profile: "default",
    });

    const res = await app.request(`/api/rigs/${rig.id}/nodes/${encodeURIComponent("dev.impl")}/launch`, {
      method: "POST",
    });

    const body = await res.json() as { ok: boolean; code: string; message: string };
    // It reaches the restore path (launchNodeSubset). With no usable snapshot the route now takes one of the rig as it is now
    // (workspaces-sue), and a seat that was never launched has nothing to capture: refused with the eligibility blockers.
    expect(res.status).toBe(409);
    expect(body.ok).toBe(false);
    expect(body.code).toBe("startup_source_unavailable");
    expect(body.message).toContain("no persisted sessions to rehydrate");
    expect(body.message).toContain("node dev.impl is pod-aware but has no persisted startup context");
  });

  // OPR.0.4.3.28 correction — INVERT fail-closed-on-unknown. A failed tmux liveness probe is
  // NOT positive evidence of a live seat, so the launch route no longer hard-503s; it PROCEEDS
  // to launch and surfaces a non-blocking liveness_probe_unknown warning (verify-no-squat).
  it("POST .../launch does NOT 503 on tmux-probe-fail — launches with a liveness warning (OPR.0.4.3.28 inversion)", async () => {
    const tmuxMock = stubOf<TmuxAdapter>({
      createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
      probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => { return Promise.reject(new Error("tmux unavailable")); }),
      sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      capturePaneContent: vi.fn(() => Promise.resolve("")),
      getPaneCommand: vi.fn(() => Promise.resolve(null)),
      listSessions: vi.fn(() => Promise.resolve([])),
      startPipePane: vi.fn(() => Promise.resolve({ ok: true as const })),
      killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    });
    const { app, rigRepo, sessionRegistry } = createTestApp(db, { tmux: tmuxMock });
    const podRepo = new SqlitePodRepository(db);
    const rig = rigRepo.createRig("probe-fail-rig");
    const pod = podRepo.createPod(rig.id, "dev", "Development");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), {
      runtime: "claude-code",
      podId: pod.id,
      agentRef: "local:agents/impl",
      profile: "default",
    });
    // Seed a running session + usable snapshot so launchNodeSubset reaches the probe
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@probe-fail-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    const snapRepo = new SqliteSnapshotRepository(db);
    snapRepo.createSnapshot(rig.id, "manual", stubOf<SnapshotData>({
      rig: stubOf<SnapshotData["rig"]>({ id: rig.id, name: "probe-fail-rig" }),
      nodes: [stubOf<SnapshotData["nodes"][number]>({ id: node.id, logicalId: mintLogicalId("dev.impl"), rigId: rig.id, runtime: "claude-code", podId: pod.id })],
      sessions: [stubOf<SnapshotData["sessions"][number]>({ id: session.id, nodeId: node.id, sessionName: mintSessionName("dev-impl@probe-fail-rig"), status: "running", resumeType: "claude-native", resumeToken: "tok" })],
      edges: [],
      checkpoints: {},
    }));

    const res = await app.request(`/api/rigs/${rig.id}/nodes/${encodeURIComponent("dev.impl")}/launch`, {
      method: "POST",
    });

    // No longer a hard 503 / target_liveness_unknown deny-by-default.
    expect(res.status).not.toBe(503);
    const body = await readJson(res);
    expect(body.code).not.toBe("target_liveness_unknown");
    // The liveness uncertainty is surfaced as a non-blocking warning, never a block.
    expect((body.warnings ?? []).some((w: string) => w.includes("liveness_probe_unknown"))).toBe(true);
  });

  it("workspaces-y6h49: POST .../launch of a running seat answers already_running with the rig name, so the CLI can name the seat for its remedy", async () => {
    const createSession = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmuxMock = stubOf<TmuxAdapter>({
      createSession,
      probeSession: probeSessionFromHasSession, hasSession: vi.fn((name: string) => Promise.resolve(name === "dev-impl@running-rig")),
      sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      capturePaneContent: vi.fn(() => Promise.resolve("")),
      getPaneCommand: vi.fn(() => Promise.resolve(null)),
      listSessions: vi.fn(() => Promise.resolve([])),
      startPipePane: vi.fn(() => Promise.resolve({ ok: true as const })),
      killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    });
    const { app, rigRepo, sessionRegistry } = createTestApp(db, { tmux: tmuxMock });
    const podRepo = new SqlitePodRepository(db);
    const rig = rigRepo.createRig("running-rig");
    const pod = podRepo.createPod(rig.id, "dev", "Development");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", podId: pod.id, agentRef: "local:agents/impl", profile: "default" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@running-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    const snapRepo = new SqliteSnapshotRepository(db);
    snapRepo.createSnapshot(rig.id, "manual", stubOf<SnapshotData>({
      rig: stubOf<SnapshotData["rig"]>({ id: rig.id, name: "running-rig" }),
      nodes: [stubOf<SnapshotData["nodes"][number]>({ id: node.id, logicalId: mintLogicalId("dev.impl"), rigId: rig.id, runtime: "claude-code", podId: pod.id })],
      sessions: [stubOf<SnapshotData["sessions"][number]>({ id: session.id, nodeId: node.id, sessionName: mintSessionName("dev-impl@running-rig"), status: "running", resumeType: "claude-native", resumeToken: "tok" })],
      edges: [],
      checkpoints: {},
    }));

    const res = await app.request("/api/rigs/" + rig.id + "/nodes/" + encodeURIComponent("dev.impl") + "/launch", { method: "POST" });

    const body = await readJson(res);
    expect(body).toMatchObject({ ok: true, code: "already_running", rigId: rig.id, rigName: "running-rig", logicalId: "dev.impl" });
    expect(createSession).not.toHaveBeenCalled();
  });

  // workspaces-43k2.5: restore's launch door refuses an archived rig before it looks for a snapshot; the route maps it to 409.
  it("POST .../nodes/launch-subset of an archived rig -> 409 rig_archived (workspaces-43k2.5)", async () => {
    const { app, rigRepo } = createTestApp(db);
    const podRepo = new SqlitePodRepository(db);
    const rig = rigRepo.createRig("subset-archived");
    const pod = podRepo.createPod(rig.id, "dev", "Development");
    rigRepo.addNode(rig.id, mintLogicalId("dev.driver"), { runtime: "claude-code", podId: pod.id });
    expect(rigRepo.archiveRig(rig.id)).toBe(true);

    const res = await app.request(`/api/rigs/${rig.id}/nodes/launch-subset`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seats: ["dev.driver"] }),
    });
    expect(res.status).toBe(409);
    expect((await readJson(res)).code).toBe("rig_archived");
  });

  it("POST .../nodes/launch-subset returns no_usable_snapshot without snapshot", async () => {
    const { app, rigRepo } = createTestApp(db);
    const podRepo = new SqlitePodRepository(db);
    const rig = rigRepo.createRig("subset-rig");
    const pod = podRepo.createPod(rig.id, "dev", "Development");
    rigRepo.addNode(rig.id, mintLogicalId("dev.driver"), { runtime: "claude-code", podId: pod.id });
    rigRepo.addNode(rig.id, mintLogicalId("dev.guard"), { runtime: "codex", podId: pod.id });

    const res = await app.request(`/api/rigs/${rig.id}/nodes/launch-subset`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seats: ["dev.driver", "dev.guard"] }),
    });

    const body = await readJson(res);
    expect(body.ok).toBe(false);
    expect(body.code).toBe("no_usable_snapshot");
  });

  it("POST .../nodes/launch-subset launches multiple targets with usable snapshot (OPR.0.3.4.11)", async () => {
    // A successful fresh launch starts each harness: the route needs runtime adapters (as startup
    // wires them) and the snapshot needs each node's startup context (#107).
    const { app, rigRepo } = createTestApp(db, { wireRuntimeAdapters: true });
    const podRepo = new SqlitePodRepository(db);
    const rig = rigRepo.createRig("multi-rig");
    const pod = podRepo.createPod(rig.id, "dev", "Development");
    const n1 = rigRepo.addNode(rig.id, mintLogicalId("dev.driver"), { runtime: "claude-code", podId: pod.id });
    const n2 = rigRepo.addNode(rig.id, mintLogicalId("dev.guard"), { runtime: "codex", podId: pod.id });
    // Seed a usable snapshot
    const { SqliteSnapshotRepository } = await import("../src/adapters/sqlite-snapshot-repository.js");
    const snapRepo = new SqliteSnapshotRepository(db);
    snapRepo.createSnapshot(rig.id, "manual", stubOf<SnapshotData>({
      rig: stubOf<SnapshotData["rig"]>({ id: rig.id, name: "multi-rig" }),
      nodes: [
        stubOf<SnapshotData["nodes"][number]>({ id: n1.id, logicalId: mintLogicalId("dev.driver"), rigId: rig.id, runtime: "claude-code", podId: pod.id }),
        stubOf<SnapshotData["nodes"][number]>({ id: n2.id, logicalId: mintLogicalId("dev.guard"), rigId: rig.id, runtime: "codex", podId: pod.id }),
      ],
      sessions: [
        // Deliberate fresh (relaunch_fresh) → a genuine successful launch. FR-7: a
        // resume_if_possible seat with a token but no adapter to verify would instead
        // land awaiting-decision (covered by the next test).
        stubOf<SnapshotData["sessions"][number]>({ id: "s1", nodeId: n1.id, sessionName: mintSessionName("dev-driver@multi-rig"), status: "running", resumeType: "claude-native", resumeToken: "t1", restorePolicy: "relaunch_fresh" }),
        stubOf<SnapshotData["sessions"][number]>({ id: "s2", nodeId: n2.id, sessionName: mintSessionName("dev-guard@multi-rig"), status: "running", resumeType: "codex-native", resumeToken: "t2", restorePolicy: "relaunch_fresh" }),
      ],
      edges: [],
      checkpoints: {},
      nodeStartupContext: {
        [n1.id]: { projectionEntries: [], resolvedStartupFiles: [], startupActions: [], runtime: "claude-code" },
        [n2.id]: { projectionEntries: [], resolvedStartupFiles: [], startupActions: [], runtime: "codex" },
      },
    }));

    const res = await app.request(`/api/rigs/${rig.id}/nodes/launch-subset`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seats: ["dev.driver", "dev.guard"], holdReason: "test" }),
    });

    expect(res.status).toBe(201);
    const body = await readJson(res);
    expect(body.ok).toBe(true);
    expect(body.launched).toHaveLength(2);
    const launchedIds = body.launched.map((n: { logicalId: string }) => n.logicalId).sort();
    expect(launchedIds).toEqual(["dev.driver", "dev.guard"]);

    // Verify restore.subset_completed emitted with both nodes
    const events = db.prepare("SELECT payload FROM events WHERE type = 'restore.subset_completed'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(must(events[0]).payload) as { result: { nodes: { logicalId: string }[] } };
    const eventIds = payload.result.nodes.map((n: { logicalId: string }) => n.logicalId).sort();
    expect(eventIds).toEqual(["dev.driver", "dev.guard"]);
  });

  it("POST .../nodes/launch-subset plan discloses non-target effects before mutation", async () => {
    const { app, rigRepo } = createTestApp(db);
    const podRepo = new SqlitePodRepository(db);
    const rig = rigRepo.createRig("plan-rig");
    const pod = podRepo.createPod(rig.id, "dev", "Development");
    const driver = rigRepo.addNode(rig.id, mintLogicalId("dev.driver"), { runtime: "claude-code", podId: pod.id });
    const guard = rigRepo.addNode(rig.id, mintLogicalId("dev.guard"), { runtime: "codex", podId: pod.id });
    new SqliteSnapshotRepository(db).createSnapshot(rig.id, "manual", stubOf<SnapshotData>({
      rig: stubOf<SnapshotData["rig"]>({ id: rig.id, name: "plan-rig" }),
      nodes: [stubOf<SnapshotData["nodes"][number]>(driver), stubOf<SnapshotData["nodes"][number]>(guard)],
      sessions: [],
      edges: [],
      checkpoints: {},
    }));
    const before = {
      sessions: db.prepare("SELECT COUNT(*) AS n FROM sessions").get(),
      events: db.prepare("SELECT COUNT(*) AS n FROM events").get(),
    };

    const res = await app.request(`/api/rigs/${rig.id}/nodes/launch-subset`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seats: ["dev.driver"], holdReason: "operator hold", plan: true }),
    });
    const body = await readJson(res);

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      planOnly: true,
      targetNodes: [{ logicalId: "dev.driver" }],
      nonTargetEffects: {
        mode: "detach_and_hold",
        affected: [{ logicalId: "dev.guard", reason: "operator hold" }],
      },
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual(before.sessions);
    expect(db.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual(before.events);
  });

  it.each(["single", "subset"] as const)("%s launch does NOT report an awaiting-decision restore as a successful launch (FR-7)", async (mode) => {
    const { app, rigRepo } = createTestApp(db);
    const podRepo = new SqlitePodRepository(db);
    const rig = rigRepo.createRig("fr7-rig");
    const pod = podRepo.createPod(rig.id, "dev", "Development");
    const n1 = rigRepo.addNode(rig.id, mintLogicalId("dev.driver"), { runtime: "claude-code", podId: pod.id });
    const snapRepo = new SqliteSnapshotRepository(db);
    snapRepo.createSnapshot(rig.id, "manual", stubOf<SnapshotData>({
      rig: stubOf<SnapshotData["rig"]>({ id: rig.id, name: "fr7-rig" }),
      nodes: [stubOf<SnapshotData["nodes"][number]>({ id: n1.id, logicalId: mintLogicalId("dev.driver"), rigId: rig.id, runtime: "claude-code", podId: pod.id })],
      // resume_if_possible + token, but the route harness wires NO runtime adapter →
      // continuity cannot be verified → the seat lands awaiting-decision, NOT a 201.
      sessions: [stubOf<SnapshotData["sessions"][number]>({ id: "s1", nodeId: n1.id, sessionName: mintSessionName("dev-driver@fr7-rig"), status: "running", resumeType: "claude-native", resumeToken: "t1", restorePolicy: "resume_if_possible" })],
      edges: [],
      checkpoints: {},
    }));

    const url = mode === "single" ? `/api/rigs/${rig.id}/nodes/${encodeURIComponent("dev.driver")}/launch` : `/api/rigs/${rig.id}/nodes/launch-subset`;
    const res = await app.request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seats: ["dev.driver"] }),
    });

    // FR-7: a target with no running session must NOT be reported as a successful launch.
    expect(res.status).not.toBe(201);
    expect(res.status).toBe(409);
    const body = await readJson(res);
    expect(body.ok).toBe(false);
    const driver = body.launched.find((n: { logicalId: string; status: string }) => n.logicalId === "dev.driver");
    expect(must(driver).status).toBe("awaiting-decision");
  });

  it("POST .../nodes/launch-subset rejects empty seats array", async () => {
    const { app, rigRepo } = createTestApp(db);
    const rig = rigRepo.createRig("empty-rig");

    const res = await app.request(`/api/rigs/${rig.id}/nodes/launch-subset`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seats: [] }),
    });

    expect(res.status).toBe(400);
    const body = await readJson(res);
    expect(body.code).toBe("invalid_request");
  });

  it.each(["focus", "open-cmux"])("POST .../%s -> 404: cmux was removed, the route is gone", async (action) => {
    const { app, rigRepo } = createTestApp(db);
    const rig = rigRepo.createRig("r01");
    rigRepo.addNode(rig.id, mintLogicalId("dev1-impl"));

    const res = await app.request(`/api/rigs/${rig.id}/nodes/dev1-impl/${action}`, { method: "POST" });
    expect(res.status).toBe(404);
  });

  // NS-T08: node inventory route
  it("reports which current seat launches have a live credential", async () => {
    const records = new SqliteSessionRecords(db);
    const credentials = new SeatCredentials({ store: new SqliteSeatCredentialStore(db), source: cryptoSeatCredentialSource, records });
    const { app, rigRepo } = createTestApp(db, { seatCredentials: credentials });
    const rig = rigRepo.createRig("credential-rig");
    const ready = rigRepo.addNode(rig.id, mintLogicalId("dev.ready"));
    const missing = rigRepo.addNode(rig.id, mintLogicalId("dev.missing"));
    records.registerSession(ready.id, mintSessionName("dev-ready@credential-rig"), { reservedGeneration: "ready-generation" });
    credentials.mint(ready.id, "ready-generation", "launch");
    records.registerSession(missing.id, mintSessionName("dev-missing@credential-rig"), { reservedGeneration: "missing-generation" });
    const response = await app.request(`/api/rigs/${rig.id}/nodes`);
    expect(response.status).toBe(200);
    const rows = await response.json() as { nodeId: string; seatCredentialReady: boolean }[];
    expect(rows.find((row) => row.nodeId === ready.id)).toMatchObject({ seatCredentialReady: true });
    expect(rows.find((row) => row.nodeId === missing.id)).toMatchObject({ seatCredentialReady: false });
  });
  it("GET /api/rigs/:rigId/nodes -> node inventory array", async () => {
    const { app, rigRepo, sessionRegistry } = createTestApp(db);
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));

    const res = await app.request(`/api/rigs/${rig.id}/nodes`);
    expect(res.status).toBe(200);
    const body = await readJson<SessionListItem[]>(res);
    expect(Array.isArray(body)).toBe(true);
    expect(body).toHaveLength(1);
    expect(must(body[0]).nodeId).toBe(node.id);
    expect(must(body[0]).logicalId).toBe("dev.impl");
    expect(must(body[0]).nodeKind).toBe("agent");
    expect(must(body[0]).canonicalSessionName).toBe("dev-impl@test-rig");
  });

  it("keeps permission observation off the fleet list and attaches it only to single-node detail", async () => {
    const diagnose = vi.fn(() => ({
      transport: { state: "healthy" as const },
      cwdRead: { state: "visible" as const },
      commandPath: { state: "available" as const },
      enforcement: { axis: "sandbox" as const, state: "aligned" as const, expected: "workspace-write", effective: "workspace-write", sourcePath: null },
      observedAt: "2026-08-08T00:00:00.000Z",
    }));
    const { app, rigRepo, sessionRegistry } = createTestApp(db, { permissionDriftObserver: { diagnose } });
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex" });
    sessionRegistry.registerClaimedSession(node.id, "dev-impl@test-rig");

    const list = await app.request(`/api/rigs/${rig.id}/nodes?full=true`);
    expect(list.status).toBe(200);
    expect(must((await readJson<SessionListItem[]>(list))[0]).permissionDrift).toBeUndefined();
    expect(diagnose).not.toHaveBeenCalled();

    const detail = await app.request(`/api/rigs/${rig.id}/nodes/${encodeURIComponent("dev.impl")}`);
    expect(detail.status).toBe(200);
    expect((await readJson(detail)).permissionDrift).toMatchObject({ enforcement: { axis: "sandbox", state: "aligned" } });
    expect(diagnose).toHaveBeenCalledOnce();
    expect(diagnose).toHaveBeenCalledWith(node.id);
  });

  it("GET /api/rigs/:rigId/nodes includes read-only agent activity evidence", async () => {
    const capturePaneContent = vi.fn(() => Promise.resolve("Working on task...\n⠋ Processing files\nesc to interrupt"));
    const tmux = stubOf<TmuxAdapter>({
      probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(true)),
      capturePaneContent,
    });
    const { app, rigRepo, sessionRegistry } = createTestApp(db, { tmux });
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "dev-impl@test-rig", attachmentType: "tmux" });

    // OPR.0.4.3 healthz-wedge: the per-node tmux pane-heuristic is now behind
    // ?full=true (cheap-default skips it) — request full to exercise the probe.
    const res = await app.request(`/api/rigs/${rig.id}/nodes?full=true`);

    expect(res.status).toBe(200);
    const body = await readJson<SessionListItem[]>(res);
    expect(must(body[0]).agentActivity).toMatchObject({
      state: "running",
      reason: "mid_work_pattern",
      evidenceSource: "pane_heuristic",
      fallback: true,
    });
    expect(typeof must(body[0]).agentActivity.sampledAt).toBe("string");
    expect(capturePaneContent).toHaveBeenCalledWith("dev-impl@test-rig", 20);
  });

  it("GET /api/rigs/:rigId/nodes prefers fresh hook activity over pane fallback", async () => {
    const capturePaneContent = vi.fn(() => Promise.resolve("› idle\n\ngpt-5.5 xhigh fast · Context [████ ]"));
    const tmux = stubOf<TmuxAdapter>({
      probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(true)),
      capturePaneContent,
    });
    const { app, rigRepo, sessionRegistry, agentActivityStore } = createTestApp(db, {
      tmux,
      activityHookToken: "test-token",
    });
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "dev-impl@test-rig", attachmentType: "tmux" });
    agentActivityStore.recordHookEvent({
      runtime: "claude-code",
      sessionName: "dev-impl@test-rig",
      hookEvent: "Notification",
      subtype: "permission_prompt",
      occurredAt: new Date().toISOString(),
      // W2a-1 — carry the emitting occupant generation (source-bound) so the read RESOLVES and the fresh
      // hook state is honored, rather than degrading to generation_unverifiable.
      generation: sessionRegistry.currentOccupantTenure(node.id)?.generationUuid ?? null,
    });

    const res = await app.request(`/api/rigs/${rig.id}/nodes`);

    expect(res.status).toBe(200);
    const body = await readJson<SessionListItem[]>(res);
    expect(must(body[0]).agentActivity).toMatchObject({
      state: "needs_input",
      reason: "permission_prompt",
      evidenceSource: "runtime_hook",
      fallback: false,
      rawEvent: "Notification",
      rawSubtype: "permission_prompt",
    });
    expect(capturePaneContent).not.toHaveBeenCalled();
  });

  it("GET /api/rigs/:rigId/nodes reports stale hook evidence as unknown without pane fallback", async () => {
    const capturePaneContent = vi.fn(() => Promise.resolve("Working on task...\n⠋ Processing files\nesc to interrupt"));
    const tmux = stubOf<TmuxAdapter>({
      probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(true)),
      capturePaneContent,
    });
    const { app, rigRepo, sessionRegistry, agentActivityStore } = createTestApp(db, {
      tmux,
      activityHookToken: "test-token",
      activityFreshnessMs: 1,
    });
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "dev-impl@test-rig", attachmentType: "tmux" });
    agentActivityStore.recordHookEvent({
      runtime: "claude-code",
      sessionName: "dev-impl@test-rig",
      hookEvent: "UserPromptSubmit",
      occurredAt: "2000-01-01T00:00:00.000Z",
      // W2a-1 — carry the emitting generation so the read RESOLVES, letting the CLOCK-staleness verdict
      // (stale_runtime_hook) fire — rather than the generation gate short-circuiting to unverifiable.
      generation: sessionRegistry.currentOccupantTenure(node.id)?.generationUuid ?? null,
    });

    const res = await app.request(`/api/rigs/${rig.id}/nodes`);

    expect(res.status).toBe(200);
    const body = await readJson<SessionListItem[]>(res);
    expect(must(body[0]).agentActivity).toMatchObject({
      state: "unknown",
      reason: "stale_runtime_hook",
      evidenceSource: "runtime_hook",
      stale: true,
    });
    expect(capturePaneContent).not.toHaveBeenCalled();
  });

  it("GET /api/rigs/:rigId/nodes marks external CLI activity unsupported instead of idle", async () => {
    const { app, rigRepo, sessionRegistry } = createTestApp(db);
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("orch.lead"), { runtime: "claude-code" });
    sessionRegistry.registerClaimedSession(node.id, "orch-lead@test-rig");
    seedSeatBinding(sessionRegistry, node.id, {
      attachmentType: "external_cli",
      externalSessionName: mintSessionName("orch-lead@test-rig"),
    });

    // OPR.0.4.3 healthz-wedge: probe classification is behind ?full=true now.
    const res = await app.request(`/api/rigs/${rig.id}/nodes?full=true`);

    expect(res.status).toBe(200);
    const body = await readJson<SessionListItem[]>(res);
    expect(must(body[0]).agentActivity).toMatchObject({
      state: "unknown",
      reason: "unsupported_attachment",
      evidenceSource: "external_cli",
    });
  });

  it("GET /api/rigs/:rigId/nodes is CHEAP by default (OPR.0.4.3 healthz-wedge) — a hook-less seat gets the unknown/no_runtime_hook placeholder and NO per-node tmux capture", async () => {
    const capturePaneContent = vi.fn(() => Promise.resolve("Working on task...\nesc to interrupt"));
    const tmux = stubOf<TmuxAdapter>({
      probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(true)),
      capturePaneContent,
    });
    const { app, rigRepo, sessionRegistry } = createTestApp(db, { tmux });
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "dev-impl@test-rig", attachmentType: "tmux" });

    // No ?full → cheap default.
    const res = await app.request(`/api/rigs/${rig.id}/nodes`);

    expect(res.status).toBe(200);
    const body = await readJson<SessionListItem[]>(res);
    expect(must(body[0]).agentActivity).toMatchObject({
      state: "unknown",
      reason: "no_runtime_hook",
      evidenceSource: "session_registry",
      fallback: true,
    });
    // THE cure: no per-node tmux capture on the default hot path.
    expect(capturePaneContent).not.toHaveBeenCalled();
  });

  // workspaces-06u5 (D3): the hook token is deleted; what stays is the managed-seat check: a hook from a session that is not a
  // managed seat is refused (404 session_not_found), with no token in play.
  it("POST /api/activity/hooks refuses a hook from a session that is not a managed seat", async () => {
    const { app } = createTestApp(db);

    const res = await app.request("/api/activity/hooks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        runtime: "claude-code",
        sessionName: "dev-impl@test-rig",
        hookEvent: "UserPromptSubmit",
      }),
    });

    expect(res.status).toBe(404);
    const body = await readJson(res);
    expect(body.code).toBe("session_not_found");
  });

  it("POST /api/activity/hooks ingests authenticated runtime hook events", async () => {
    const { app, rigRepo, sessionRegistry } = createTestApp(db, { activityHookToken: "test-token" });
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");

    const res = await app.request("/api/activity/hooks", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "authorization": "Bearer test-token",
      },
      body: JSON.stringify({
        runtime: "claude-code",
        sessionName: "dev-impl@test-rig",
        hookEvent: "PreToolUse",
        occurredAt: "2026-04-24T11:59:00.000Z",
      }),
    });

    expect(res.status).toBe(200);
    const body = await readJson(res);
    expect(body.activity).toMatchObject({
      state: "running",
      reason: "pre_tool_use",
      evidenceSource: "runtime_hook",
    });
  });

  it("GET /api/rigs/:rigId/nodes -> 404 for unknown rig", async () => {
    const { app } = createTestApp(db);
    const res = await app.request("/api/rigs/nonexistent/nodes");
    expect(res.status).toBe(404);
    const body = await readJson(res);
    expect(body.error).toContain("not found");
  });

  // NS-T09: node detail route
  it("node detail orders current work by stored instant", async () => {
    const { app, rigRepo, sessionRegistry } = createTestApp(db);
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
    const insert = db.prepare("INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body) VALUES (?, ?, ?, 'sender@test-rig', 'dev-impl@test-rig', 'in-progress', 'work')");
    insert.run("q-earlier", "2026-11-24T11:00:00.000Z", "2026-11-24T11:00:00.000Z");
    insert.run("q-later", "2026-11-24 12:00:00", "2026-11-24 12:00:00");
    const response = await app.request(`/api/rigs/${rig.id}/nodes/${encodeURIComponent("dev.impl")}`);
    expect(response.status).toBe(200);
    const body = await response.json() as { currentQitems: { qitemId: string }[] };
    expect(body.currentQitems.map((row) => row.qitemId)).toEqual(["q-later", "q-earlier"]);
  });

  it("GET /api/rigs/:rigId/nodes/:logicalId -> node detail", async () => {
    const { app, rigRepo, sessionRegistry } = createTestApp(db);
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));

    const res = await app.request(`/api/rigs/${rig.id}/nodes/${encodeURIComponent("dev.impl")}`);
    expect(res.status).toBe(200);
    const body = await readJson(res);
    expect(body.logicalId).toBe("dev.impl");
    expect(body.nodeKind).toBe("agent");
    expect(Array.isArray(body.startupFiles)).toBe(true);
    expect(Array.isArray(body.recentEvents)).toBe(true);
  });

  it("GET /api/rigs/:rigId/nodes/:logicalId -> 404 for unknown node", async () => {
    const { app, rigRepo } = createTestApp(db);
    const rig = rigRepo.createRig("test-rig");
    const res = await app.request(`/api/rigs/${rig.id}/nodes/nonexistent`);
    expect(res.status).toBe(404);
    const body = await readJson(res);
    expect(body.error).toContain("not found");
  });

  // Task 5: node detail returns peers, edges, transcript, compactSpec
  it("node detail returns peers for other nodes in same rig", async () => {
    const { app, rigRepo, sessionRegistry } = createTestApp(db);
    const rig = rigRepo.createRig("test-rig");
    const n1 = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    const n2 = rigRepo.addNode(rig.id, mintLogicalId("dev.qa"), { runtime: "codex" });
    sessionRegistry.registerSession(n1.id, mintSessionName("dev-impl@test"));
    sessionRegistry.registerSession(n2.id, mintSessionName("dev-qa@test"));

    const res = await app.request(`/api/rigs/${rig.id}/nodes/${encodeURIComponent("dev.impl")}`);
    expect(res.status).toBe(200);
    const body = await readJson(res);
    expect(body.peers).toHaveLength(1);
    expect(must(body.peers[0]).logicalId).toBe("dev.qa");
    expect(must(body.peers[0]).canonicalSessionName).toBe("dev-qa@test");
    expect(must(body.peers[0]).runtime).toBe("codex");
  });

  it("node detail returns outgoing and incoming edges", async () => {
    const { app, rigRepo, sessionRegistry } = createTestApp(db);
    const rig = rigRepo.createRig("test-rig");
    const n1 = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    const n2 = rigRepo.addNode(rig.id, mintLogicalId("dev.qa"), { runtime: "codex" });
    sessionRegistry.registerSession(n1.id, mintSessionName("dev-impl@test"));
    sessionRegistry.registerSession(n2.id, mintSessionName("dev-qa@test"));
    rigRepo.addEdge(rig.id, n1.id, n2.id, "delegates_to");

    const res = await app.request(`/api/rigs/${rig.id}/nodes/${encodeURIComponent("dev.impl")}`);
    const body = await readJson(res);
    expect(body.edges.outgoing).toHaveLength(1);
    expect(must(body.edges.outgoing[0]).kind).toBe("delegates_to");
    expect(must(body.edges.outgoing[0]).to.logicalId).toBe("dev.qa");
    expect(body.edges.incoming).toHaveLength(0);

    // Check from qa perspective
    const res2 = await app.request(`/api/rigs/${rig.id}/nodes/${encodeURIComponent("dev.qa")}`);
    const body2 = await readJson(res2);
    expect(body2.edges.incoming).toHaveLength(1);
    expect(must(body2.edges.incoming[0]).from.logicalId).toBe("dev.impl");
    expect(body2.edges.outgoing).toHaveLength(0);
  });

  it("node detail returns compact spec summary", async () => {
    const { app, rigRepo, sessionRegistry } = createTestApp(db);
    const rig = rigRepo.createRig("test-rig");
    const n1 = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", profile: "default" });
    // Set resolved spec fields
    db.prepare("UPDATE nodes SET resolved_spec_name = ?, resolved_spec_version = ? WHERE id = ?")
      .run("impl-agent", "1.0.0", n1.id);
    sessionRegistry.registerSession(n1.id, mintSessionName("dev-impl@test"));

    const res = await app.request(`/api/rigs/${rig.id}/nodes/${encodeURIComponent("dev.impl")}`);
    const body = await readJson(res);
    expect(body.compactSpec).toBeDefined();
    expect(body.compactSpec.name).toBe("impl-agent");
    expect(body.compactSpec.version).toBe("1.0.0");
    expect(body.compactSpec.profile).toBe("default");
    expect(typeof body.compactSpec.skillCount).toBe("number");
    expect(typeof body.compactSpec.guidanceCount).toBe("number");
  });

  it("node detail returns transcript info (defaults to disabled without TranscriptStore)", async () => {
    const { app, rigRepo, sessionRegistry } = createTestApp(db);
    const rig = rigRepo.createRig("test-rig");
    const n1 = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    sessionRegistry.registerSession(n1.id, mintSessionName("dev-impl@test"));

    const res = await app.request(`/api/rigs/${rig.id}/nodes/${encodeURIComponent("dev.impl")}`);
    const body = await readJson(res);
    expect(body.transcript).toBeDefined();
    expect(body.transcript.enabled).toBe(false);
    expect(body.transcript.path).toBeNull();
    expect(body.transcript.tailCommand).toBeNull();
  });

  it("node detail returns enriched transcript info when TranscriptStore is enabled", async () => {
    const { TranscriptStore } = await import("../src/domain/transcript-store.js");
    const os = await import("node:os");
    const path = await import("node:path");
    const fs = await import("node:fs");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-test-transcript-"));  // workspaces-42t: mkdtemp, not a guessable name
    fs.mkdirSync(tmpDir, { recursive: true });

    const { nodeTranscriptFiles } = await import("../src/adapters/node-transcript-files.js");
    const { TranscriptRotator } = await import("../src/domain/transcript-rotation.js");
    const { nodeTimerPort } = await import("../src/adapters/node-timer.js");
    const transcriptStore = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: tmpDir, rotator: new TranscriptRotator({ timers: nodeTimerPort }) });
    const { createApp } = await import("../src/server.js");
    const setup = createTestApp(db);
    const rig = setup.rigRepo.createRig("test-rig");
    const n1 = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    setup.sessionRegistry.registerSession(n1.id, mintSessionName("dev-impl@test-rig"));

    // Build a minimal app with TranscriptStore wired
    const appWithTranscript = createApp({ ...setup.appDependencies, transcriptStore });

    const res = await appWithTranscript.request(`/api/rigs/${rig.id}/nodes/${encodeURIComponent("dev.impl")}`);
    const body = await readJson(res);
    expect(body.transcript.enabled).toBe(true);
    expect(body.transcript.path).toBe(path.join(tmpDir, "test-rig", "dev-impl@test-rig.log"));
    expect(body.transcript.tailCommand).toBe("rig transcript dev-impl@test-rig --tail 100");

    // Cleanup
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // --- Context refresh route tests ---

  it("GET /api/rigs/:id/nodes?refresh=true calls contextMonitor.pollOnce before projection", async () => {
    const db2 = createFullTestDb();
    const pollOnceSpy = vi.fn(async () => { await Promise.resolve(); });
    const setup = createTestApp(db2);
    const { createApp } = await import("../src/server.js");
    const appWithMonitor = createApp({ ...setup.appDependencies, contextMonitor: { pollOnce: pollOnceSpy } });
    const rig = setup.rigRepo.createRig("refresh-rig");
    setup.rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });

    await appWithMonitor.request(`/api/rigs/${rig.id}/nodes?refresh=true`);

    expect(pollOnceSpy).toHaveBeenCalledOnce();
    db2.close();
  });

  it("GET /api/rigs/:id/nodes without refresh does not call pollOnce", async () => {
    const db2 = createFullTestDb();
    const pollOnceSpy = vi.fn(async () => { await Promise.resolve(); });
    const setup = createTestApp(db2);
    const { createApp } = await import("../src/server.js");
    const appWithMonitor = createApp({ ...setup.appDependencies, contextMonitor: { pollOnce: pollOnceSpy } });
    const rig = setup.rigRepo.createRig("no-refresh-rig");
    setup.rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });

    await appWithMonitor.request(`/api/rigs/${rig.id}/nodes`);

    expect(pollOnceSpy).not.toHaveBeenCalled();
    db2.close();
  });

  it("GET /api/rigs/:id/nodes?refresh=true returns 502 when pollOnce throws", async () => {
    const db2 = createFullTestDb();
    const pollOnceSpy = vi.fn(() => { return Promise.reject(new Error("statusline read failed")); });
    const setup = createTestApp(db2);
    const { createApp } = await import("../src/server.js");
    const appWithMonitor = createApp({ ...setup.appDependencies, contextMonitor: { pollOnce: pollOnceSpy } });
    const rig = setup.rigRepo.createRig("fail-refresh-rig");
    setup.rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });

    const res = await appWithMonitor.request(`/api/rigs/${rig.id}/nodes?refresh=true`);

    expect(res.status).toBe(502);
    const body = await readJson(res);
    expect(body.code).toBe("context_refresh_failed");
    expect(body.detail).toContain("statusline read failed");
    db2.close();
  });

  it("GET /api/rigs/:id/nodes?refresh=true works when no contextMonitor is wired", async () => {
    const db2 = createFullTestDb();
    const setup = createTestApp(db2);
    const { createApp } = await import("../src/server.js");
    const appNoMonitor = createApp({ ...setup.appDependencies }); // no contextMonitor
    const rig = setup.rigRepo.createRig("no-monitor-rig");
    setup.rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });

    const res = await appNoMonitor.request(`/api/rigs/${rig.id}/nodes?refresh=true`);

    // Should succeed (no monitor = nothing to poll; returns stale data honestly)
    expect(res.status).toBe(200);
    db2.close();
  });
});

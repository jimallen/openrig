import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { rigsRoutes } from "../src/routes/rigs.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import type { RigRepository } from "../src/domain/rig-repository.js";
import type { SessionRegistry } from "../src/domain/session-registry.js";
import type { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import type { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { SeededSeatIdentityStore } from "./helpers/seeded-seat-identity-store.js";
import { setOffCommands, closesCleanly } from "./helpers/shell-argv.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { instantOf } from "../src/domain/time-values.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
async function jsonOf<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

interface RigResponse {
  id: string;
  name: string;
}

interface RigGraphDetailResponse {
  rig: { name: string };
  nodes: { logicalId: string; binding: unknown }[];
  edges: { kind: string }[];
}

interface GraphNodeData {
  logicalId?: string;
  status?: string | null;
  binding?: unknown;
  startupStatus?: string | null;
  podId?: string | null;
  podLabel?: string | null;
  canonicalSessionName?: string;
  restoreOutcome?: string;
  rigId?: string;
  hasAssignedWork?: boolean;
  assignedWorkCount?: number;
  pendingWorkCount?: number;
  inProgressWorkCount?: number;
  blockedWorkCount?: number;
}

interface GraphResponse {
  nodes: { id: string; type: string; data: GraphNodeData }[];
  edges: { source: string; target: string }[];
}

interface RigSummaryRow {
  id: string;
  name: string;
  nodeCount: number;
  hasLiveAgents: boolean | null;
  lifecycleState: string;
  hasServices: boolean;
  latestSnapshotId: string | null;
  latestSnapshotAt: string | null;
}

interface UpResponse {
  status?: string;
  code?: string;
  error?: string;
  mode?: string;
  mutated?: boolean;
  snapshot?: unknown;
  snapshotKind?: string;
  warnings?: string[];
  rigResult?: string;
  wouldCaptureCurrentState?: boolean;
  nodes?: { status?: string; intendedAction?: string }[];
  blockers?: { path?: string }[];
}

function insertStartupContextRow(db: Database.Database, nodeId: string) {
  db.prepare(
    "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)"
  ).run(nodeId, "[]", "[]", "[]", "claude-code");
}

describe("Rig CRUD routes", () => {
  let db: Database.Database;
  let app: Hono;
  let repo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let snapshotCapture: SnapshotCapture;
  let restoreOrchestrator: RestoreOrchestrator;

  beforeEach(() => {
    db = createFullTestDb();
    const setup = createTestApp(db);
    app = setup.app;
    repo = setup.rigRepo;
    sessionRegistry = setup.sessionRegistry;
    snapshotCapture = setup.snapshotCapture;
    restoreOrchestrator = setup.restoreOrchestrator;
  });

  afterEach(() => {
    db.close();
  });

  it("POST /api/rigs -> 405: a rig is created only from its spec, so nothing is created (workspaces-oz5y)", async () => {
    const res = await app.request("/api/rigs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "test-rig" }),
    });

    expect(res.status).toBe(405);
    expect(repo.listRigs()).toEqual([]);
  });

  it("GET /api/rigs -> list of rigs", async () => {
    repo.createRig("rig-a");
    repo.createRig("rig-b");

    const res = await app.request("/api/rigs");
    expect(res.status).toBe(200);
    const body = await jsonOf<RigResponse[]>(res);
    expect(body).toHaveLength(2);
    expect(must(body[0]).name).toBeDefined();
  });

  it("GET /api/rigs/:id -> full graph with nodes, edges, bindings", async () => {
    const rig = repo.createRig("test-rig");
    const n1 = repo.addNode(rig.id, mintLogicalId("orchestrator"), { role: "orchestrator" });
    const n2 = repo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
    repo.addEdge(rig.id, n1.id, n2.id, "delegates_to");

    const res = await app.request(`/api/rigs/${rig.id}`);
    expect(res.status).toBe(200);
    const body = await jsonOf<RigGraphDetailResponse>(res);
    expect(body.rig.name).toBe("test-rig");
    expect(body.nodes).toHaveLength(2);
    expect(body.edges).toHaveLength(1);
    expect(must(body.edges[0]).kind).toBe("delegates_to");
  });

  it("GET /api/rigs/:id -> unbound nodes have binding: null (not omitted)", async () => {
    const rig = repo.createRig("test-rig");
    repo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });

    const res = await app.request(`/api/rigs/${rig.id}`);
    expect(res.status).toBe(200);
    const body = await jsonOf<RigGraphDetailResponse>(res);

    const worker = body.nodes.find((n) => n.logicalId === "worker");
    expect(worker).toBeDefined();
    expect(worker).toHaveProperty("binding");
    expect(must(worker).binding).toBeNull();
  });

  it("serves rig, edge and binding time text verbatim", async () => {
    const rig = repo.createRig("time-bytes");
    const n1 = repo.addNode(rig.id, mintLogicalId("first"));
    const n2 = repo.addNode(rig.id, mintLogicalId("second"));
    repo.addEdge(rig.id, n1.id, n2.id, "delegates_to");
    db.prepare("INSERT INTO bindings (id, node_id, updated_at) VALUES (?, ?, ?)").run("time-binding", n1.id, "binding time as stored");
    db.prepare("UPDATE rigs SET created_at = ?, updated_at = ? WHERE id = ?").run("2026-01-02 03:04:05", "bad rig time", rig.id);
    db.prepare("UPDATE edges SET created_at = ? WHERE rig_id = ?").run("edge time as stored", rig.id);
    const res = await app.request(`/api/rigs/${rig.id}`);
    expect(res.status).toBe(200);
    const body = await res.json() as { rig: { createdAt: string; updatedAt: string }; edges: { createdAt: string }[]; nodes: { id: string; binding: { updatedAt: string } | null }[] };
    expect(body.rig.createdAt).toBe("2026-01-02 03:04:05");
    expect(body.rig.updatedAt).toBe("bad rig time");
    expect(body.edges).toHaveLength(1);
    expect(must(body.edges[0]).createdAt).toBe("edge time as stored");
    expect(must(must(body.nodes.find((node) => node.id === n1.id)).binding).updatedAt).toBe("binding time as stored");
  });

  it("GET /api/rigs/:id with nonexistent id -> 404", async () => {
    const res = await app.request("/api/rigs/nonexistent");
    expect(res.status).toBe(404);
  });

  it("DELETE /api/rigs/:id -> 204", async () => {
    const rig = repo.createRig("test-rig");

    const res = await app.request(`/api/rigs/${rig.id}`, { method: "DELETE" });
    expect(res.status).toBe(204);
    expect(repo.getRig(rig.id)).toBeNull();
  });

  it("DELETE /api/rigs/:id -> rig.deleted event row in DB", async () => {
    const rig = repo.createRig("test-rig");

    const res = await app.request(`/api/rigs/${rig.id}`, { method: "DELETE" });
    expect(res.status).toBe(204);

    const events = db
      .prepare("SELECT type, payload FROM events WHERE type = 'rig.deleted'")
      .all() as { type: string; payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(must(events[0]).payload) as { rigId: string };
    expect(payload.rigId).toBe(rig.id);
  });

  it("DELETE /api/rigs/:id with nonexistent id -> 204 + no rig.deleted event", async () => {
    const res = await app.request("/api/rigs/nonexistent", { method: "DELETE" });
    expect(res.status).toBe(204);

    const events = db
      .prepare("SELECT * FROM events WHERE type = 'rig.deleted'")
      .all();
    expect(events).toHaveLength(0);
  });

  it("DELETE /api/rigs/:id with sabotaged events -> rig still exists + no event row", async () => {
    const rig = repo.createRig("test-rig");

    // Sabotage events table so event insert fails inside the transaction
    db.exec("DROP TABLE events");
    db.exec(
      "CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, rig_id TEXT, node_id TEXT, type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), CONSTRAINT force_fail CHECK(length(type) < 1))"
    );

    const res = await app.request(`/api/rigs/${rig.id}`, { method: "DELETE" });
    // Should fail (transaction rolled back)
    expect(res.status).toBe(500);

    // Rig still exists (rollback)
    expect(repo.getRig(rig.id)).not.toBeNull();

    // No partial event row
    const events = db.prepare("SELECT * FROM events").all();
    expect(events).toHaveLength(0);
  });

  it("POST /api/rigs with invalid body -> the same 405, nothing created (workspaces-oz5y)", async () => {
    const res = await app.request("/api/rigs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(405);
    expect(repo.listRigs()).toEqual([]);
  });

  it("archives a mixed healthy-plus-missing rig without force, as on main", async () => {
    const rig = repo.createRig("mixed-archive");
    const healthy = repo.addNode(rig.id, mintLogicalId("dev.healthy"), { runtime: "codex" });
    const missing = repo.addNode(rig.id, mintLogicalId("dev.missing"), { runtime: "codex" });
    const healthySession = sessionRegistry.registerSession(healthy.id, mintSessionName("dev-healthy@mixed-archive"));
    const missingSession = sessionRegistry.registerSession(missing.id, mintSessionName("dev-missing@mixed-archive"));
    for (const session of [healthySession, missingSession]) forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, missing.id, {
      tmuxSession: missingSession.sessionName, tmuxPane: "%1", attachmentType: "tmux",
    });
    new SeededSeatIdentityStore(db).upsert({
      nodeId: missing.id,
      sessionName: missingSession.sessionName,
      verdict: "pane_missing",
      evidenceSource: "tmux_session",
      reason: "session_missing",
      evidence: { registeredPane: "%1", observedPid: null, observedCommand: null, matchedLayer: null },
      observedAt: instantOf(new Date(Date.now() + 1)),
    });

    const res = await app.request(`/api/rigs/${rig.id}/archive`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    expect(repo.getRigSummaries({ archivedOnly: true }).map((entry) => entry.id)).toContain(rig.id);
  });

  it("requires force for a live seat plus stored-detached missing seat", async () => {
    const rig = repo.createRig("stored-detached-archive");
    const healthy = repo.addNode(rig.id, mintLogicalId("dev.healthy"), { runtime: "codex" });
    const missing = repo.addNode(rig.id, mintLogicalId("dev.missing"), { runtime: "codex" });
    const healthySession = sessionRegistry.registerSession(healthy.id, mintSessionName("dev-healthy@stored-detached-archive"));
    const missingSession = sessionRegistry.registerSession(missing.id, mintSessionName("dev-missing@stored-detached-archive"));
    forceSessionStatus(sessionRegistry, healthySession.id, "running");
    forceSessionStatus(sessionRegistry, missingSession.id, "detached");
    seedSeatBinding(sessionRegistry, missing.id, {
      tmuxSession: missingSession.sessionName, tmuxPane: "%1", attachmentType: "tmux",
    });
    new SeededSeatIdentityStore(db).upsert({
      nodeId: missing.id, sessionName: missingSession.sessionName,
      verdict: "pane_missing", evidenceSource: "tmux_session", reason: "session_missing",
      evidence: { registeredPane: "%1", observedPid: null, observedCommand: null, matchedLayer: null },
      observedAt: instantOf(new Date(Date.now() + 1)),
    });

    const archive = (force: boolean) => app.request(`/api/rigs/${rig.id}/archive`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ force }),
    });
    expect((await archive(false)).status).toBe(409);
    expect((await archive(true)).status).toBe(200);
  });

  // -- T21: Graph projection endpoint --

  it("GET /api/rigs/:id/graph -> RF JSON with correct node/edge counts", async () => {
    const rig = repo.createRig("r01");
    const n1 = repo.addNode(rig.id, mintLogicalId("orchestrator"), { role: "orchestrator" });
    const n2 = repo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
    repo.addEdge(rig.id, n1.id, n2.id, "delegates_to");

    const res = await app.request(`/api/rigs/${rig.id}/graph`);
    expect(res.status).toBe(200);
    const body = await jsonOf<GraphResponse>(res);
    expect(body.nodes).toHaveLength(2);
    expect(body.edges).toHaveLength(1);
  });

  it("GET /api/rigs/:id/graph -> node.data includes status from session", async () => {
    const rig = repo.createRig("r01");
    const node = repo.addNode(rig.id, mintLogicalId("dev1-impl"), { role: "worker" });
    // Seed session through the app's injected sessionRegistry
    const session = sessionRegistry.registerSession(node.id, mintSessionName("r01-dev1-impl"));
    forceSessionStatus(sessionRegistry, session.id, "running");

    const res = await app.request(`/api/rigs/${rig.id}/graph`);
    const body = await jsonOf<GraphResponse>(res);
    const nodeData = body.nodes.find((n) => n.data.logicalId === "dev1-impl");
    expect(must(nodeData).data.status).toBe("running");
  });

  it("GET /api/rigs/:id/graph -> node.data carries the resume token the session records hold (U12c-6b-1: the rig's sessions come from the port)", async () => {
    const rig = repo.createRig("r01");
    const node = repo.addNode(rig.id, mintLogicalId("dev1-impl"), { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("r01-dev1-impl"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    expect(updateResumeToken(sessionRegistry, session.id, "claude_id", "11111111-2222-3333-4444-555555555555")).toBe(true);

    const body = (await (await app.request(`/api/rigs/${rig.id}/graph`)).json()) as { nodes: { data: { logicalId: string; resumeToken: string | null } }[] };
    expect(body.nodes.find((n) => n.data.logicalId === "dev1-impl")?.data.resumeToken).toBe("11111111-2222-3333-4444-555555555555");
  });

  // workspaces-fmfe: the two routes read one seat the same way. A seat whose session is confirmed missing read detached on the
  // node route and "running" + a re-derived attention_required on the graph route (a blocked launch, ✕ on the TUI's graph).
  it("GET /api/rigs/:id/graph -> a seat whose session is gone carries the node route's session and startup status", async () => {
    const rig = repo.createRig("gone-rig");
    const node = repo.addNode(rig.id, mintLogicalId("dev.gone"), { runtime: "codex" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-gone@gone-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: session.sessionName, tmuxPane: "%1", attachmentType: "tmux" });
    new SeededSeatIdentityStore(db).upsert({
      nodeId: node.id, sessionName: session.sessionName, verdict: "pane_missing", evidenceSource: "tmux_session", reason: "session_missing",
      evidence: { registeredPane: "%1", observedPid: null, observedCommand: null, matchedLayer: null },
      observedAt: instantOf(new Date(Date.now() + 1)),
    });

    const seat = ((await (await app.request(`/api/rigs/${rig.id}/nodes`)).json()) as { logicalId: string; sessionStatus: string | null; startupStatus: string | null }[])
      .find((n) => n.logicalId === "dev.gone");
    const graph = ((await (await app.request(`/api/rigs/${rig.id}/graph`)).json()) as { nodes: { data: { logicalId: string; status: string | null; startupStatus: string | null } }[] })
      .nodes.find((n) => n.data.logicalId === "dev.gone");
    expect(seat?.sessionStatus, "positive control: the node route reads the seat detached").toBe("detached");
    expect({ status: graph?.data.status, startupStatus: graph?.data.startupStatus }).toEqual({ status: seat?.sessionStatus, startupStatus: seat?.startupStatus });
  });

  // workspaces-fmfe (verify-qa review): the node route served a held seat's heldReason and the graph route served null, so the
  // TUI's graph drew ○ for a seat the node route said was held (the table read "? unknown" then: workspaces-0xml). Every field
  // the graph's seat data shares with the node route's entry (by name, plus the graph's status = sessionStatus and its context
  // fields = contextUsage) must agree; the list is read from the two payloads, so a field added to both later is held to it too.
  it("GET /api/rigs/:id/graph -> every field it shares with the node route agrees, a held seat's reason included", async () => {
    const rig = repo.createRig("held-rig");
    const node = repo.addNode(rig.id, mintLogicalId("dev.held"), { runtime: "codex", role: "worker" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-held@held-rig"));
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("UPDATE sessions SET startup_status = 'ready' WHERE id = ?").run(session.id);
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)")
      .run(rig.id, node.id, "node.held", JSON.stringify({ type: "node.held", rigId: rig.id, nodeId: node.id, logicalId: "dev.held", reason: "waiting for operator" }));

    // one clock for both reads: an activity sample is stamped when it is read
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2031-03-04T16:00:00.000Z"));
    let seat: Record<string, unknown>;
    let data: Record<string, unknown>;
    try {
      seat = must(((await (await app.request(`/api/rigs/${rig.id}/nodes`)).json()) as Record<string, unknown>[])
        .find((n) => n["logicalId"] === "dev.held"));
      data = must(((await (await app.request(`/api/rigs/${rig.id}/graph`)).json()) as { nodes: { data: Record<string, unknown> }[] })
        .nodes.find((n) => n.data["logicalId"] === "dev.held")).data;
    } finally {
      vi.useRealTimers();
    }
    expect(seat["heldReason"], "positive control: the node route reads the seat held").toBe("waiting for operator");
    const usage = (seat["contextUsage"] ?? {}) as Record<string, unknown>;
    const nodeRoute: Record<string, unknown> = {
      ...Object.fromEntries(Object.keys(data).filter((k) => k in seat).map((k) => [k, seat[k]])),
      status: seat["sessionStatus"],
      ...("contextUsage" in seat ? { contextUsedPercentage: usage["usedPercentage"] ?? null, contextFresh: usage["fresh"] ?? false,
        contextAvailability: usage["availability"] ?? "unknown", contextTotalInputTokens: usage["totalInputTokens"] ?? null,
        contextTotalOutputTokens: usage["totalOutputTokens"] ?? null } : {}),
    };
    const graphRoute = Object.fromEntries(Object.keys(nodeRoute).map((k) => [k, data[k]]));
    expect(Object.keys(nodeRoute).length, `positive control: the fields compared (${Object.keys(nodeRoute).sort().join(", ")})`).toBeGreaterThanOrEqual(20);
    expect(graphRoute).toEqual(nodeRoute);
  });

  // workspaces-wu6q: the graph serves the status the node route decided, so the TUI's graph draws it and keeps no copy of the rule.
  it("GET /api/rigs/:id/graph -> a held seat's node carries seatStatus held, the one the node route serves", async () => {
    const rig = repo.createRig("held-status-rig");
    const node = repo.addNode(rig.id, mintLogicalId("dev.heldst"), { runtime: "codex", role: "worker" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-heldst@held-status-rig"));
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("UPDATE sessions SET startup_status = 'ready' WHERE id = ?").run(session.id);
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)")
      .run(rig.id, node.id, "node.held", JSON.stringify({ type: "node.held", rigId: rig.id, nodeId: node.id, logicalId: "dev.heldst", reason: "waiting for operator" }));

    const seat = ((await (await app.request(`/api/rigs/${rig.id}/nodes`)).json()) as { logicalId: string; seatStatus?: { status: string } }[])
      .find((n) => n.logicalId === "dev.heldst");
    const data = ((await (await app.request(`/api/rigs/${rig.id}/graph`)).json()) as { nodes: { data: { logicalId: string; seatStatus?: { status: string } | null } }[] })
      .nodes.find((n) => n.data.logicalId === "dev.heldst")?.data;
    expect(seat?.seatStatus?.status, "positive control: the node route serves the seat held").toBe("held");
    expect(data?.seatStatus).toEqual(seat?.seatStatus);
  });

  // workspaces-k3qe: a running seat whose pane does not match its identity is served startupStatus attention_required (the
  // identity down-rank) beside its stored startup status. The TUI reads a blocked launch from the stored one, so the graph must
  // carry it too, or its seat reads ✕ blocked while the table reads ◐ needs you.
  it("GET /api/rigs/:id/graph -> a running seat with a mismatched pane carries the node route's stored startup status", async () => {
    const rig = repo.createRig("mismatch-rig");
    const node = repo.addNode(rig.id, mintLogicalId("dev.odd"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-odd@mismatch-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    db.prepare("UPDATE sessions SET startup_status = 'ready' WHERE id = ?").run(session.id);
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: session.sessionName, tmuxPane: "%1", attachmentType: "tmux" });
    new SeededSeatIdentityStore(db).upsert({
      nodeId: node.id, sessionName: session.sessionName, verdict: "mismatch", evidenceSource: "pane_process", reason: "process_identity_mismatch",
      evidence: { registeredPane: "%1", observedPid: 4242, observedCommand: "bash", matchedLayer: null },
      observedAt: instantOf(new Date(Date.now() + 1)),
    });

    const seat = ((await (await app.request(`/api/rigs/${rig.id}/nodes`)).json()) as { logicalId: string; startupStatus: string | null; storedStartupStatus?: string | null }[])
      .find((n) => n.logicalId === "dev.odd");
    const graph = ((await (await app.request(`/api/rigs/${rig.id}/graph`)).json()) as { nodes: { data: { logicalId: string; startupStatus: string | null; storedStartupStatus?: string | null } }[] })
      .nodes.find((n) => n.data.logicalId === "dev.odd");
    expect({ startupStatus: seat?.startupStatus, storedStartupStatus: seat?.storedStartupStatus },
      "positive control: the node route down-ranks the running seat and keeps its stored startup status").toEqual({ startupStatus: "attention_required", storedStartupStatus: "ready" });
    expect({ startupStatus: graph?.data.startupStatus, storedStartupStatus: graph?.data.storedStartupStatus })
      .toEqual({ startupStatus: "attention_required", storedStartupStatus: "ready" });
  });

  it("GET /api/rigs/:id/graph -> node.data carries the honest assigned-work breakdown", async () => {
    const rig = repo.createRig("r01");
    const node = repo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@r01"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    const ts = "2026-08-28 10:00:00";
    for (const [index, state] of ["pending", "in-progress", "blocked", "done"].entries()) {
      db.prepare(`
        INSERT INTO queue_items
          (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tier, body)
        VALUES (?, ?, ?, 'op@test', 'dev-impl@r01', ?, 'routine', 'routine', 'body')
      `).run(`q-graph-${String(index)}`, ts, ts, state);
    }

    const res = await app.request(`/api/rigs/${rig.id}/graph`);
    expect(res.status).toBe(200);
    const body = await jsonOf<GraphResponse>(res);
    const data = must(body.nodes.find((n) => n.data.logicalId === "dev.impl")).data;
    expect(data.hasAssignedWork).toBe(true);
    expect(data.assignedWorkCount).toBe(3);
    expect(data.pendingWorkCount).toBe(1);
    expect(data.inProgressWorkCount).toBe(1);
    expect(data.blockedWorkCount).toBe(1);
  });

  it("GET /api/rigs/:id/graph -> unbound node has binding: null in data", async () => {
    const rig = repo.createRig("r01");
    repo.addNode(rig.id, mintLogicalId("worker"));

    const res = await app.request(`/api/rigs/${rig.id}/graph`);
    const body = await jsonOf<GraphResponse>(res);
    const nodeData = must(body.nodes[0]);
    expect(nodeData.data).toHaveProperty("binding");
    expect(nodeData.data.binding).toBeNull();
  });

  it("GET /api/rigs/:id/graph -> nodes have type: 'rigNode'", async () => {
    const rig = repo.createRig("r01");
    repo.addNode(rig.id, mintLogicalId("worker"));

    const res = await app.request(`/api/rigs/${rig.id}/graph`);
    const body = await jsonOf<GraphResponse>(res);
    expect(must(body.nodes[0]).type).toBe("rigNode");
  });

  it("GET /api/rigs/:id/graph -> RF identity: node.id = opaque PK, edge uses PKs", async () => {
    const rig = repo.createRig("r01");
    const n1 = repo.addNode(rig.id, mintLogicalId("a"));
    const n2 = repo.addNode(rig.id, mintLogicalId("b"));
    repo.addEdge(rig.id, n1.id, n2.id, "delegates_to");

    const res = await app.request(`/api/rigs/${rig.id}/graph`);
    const body = await jsonOf<GraphResponse>(res);

    expect(must(body.nodes[0]).id).toBe(n1.id);
    expect(must(body.nodes[1]).id).toBe(n2.id);
    expect(must(body.edges[0]).source).toBe(n1.id);
    expect(must(body.edges[0]).target).toBe(n2.id);
  });

  it("GET /api/rigs/:id/graph -> node with no session has status: null", async () => {
    const rig = repo.createRig("r01");
    repo.addNode(rig.id, mintLogicalId("worker"));

    const res = await app.request(`/api/rigs/${rig.id}/graph`);
    const body = await jsonOf<GraphResponse>(res);
    expect(must(body.nodes[0]).data).toHaveProperty("status");
    expect(must(body.nodes[0]).data.status).toBeNull();
  });

  it("GET /api/rigs/:id/graph with nonexistent id -> 404", async () => {
    const res = await app.request("/api/rigs/nonexistent/graph");
    expect(res.status).toBe(404);
  });

  // -- UX-T01b: Rig summary endpoint --

  it("GET /api/rigs/summary -> rig list with node counts", async () => {
    const rig1 = repo.createRig("alpha");
    repo.addNode(rig1.id, mintLogicalId("orchestrator"), { runtime: "claude-code" });
    repo.addNode(rig1.id, mintLogicalId("worker"), { runtime: "codex" });

    const rig2 = repo.createRig("beta");
    repo.addNode(rig2.id, mintLogicalId("solo"), { runtime: "claude-code" });

    const res = await app.request("/api/rigs/summary");
    expect(res.status).toBe(200);
    const body = await jsonOf<RigSummaryRow[]>(res);

    expect(body).toHaveLength(2);
    const alpha = must(body.find((r) => r.name === "alpha"));
    const beta = must(body.find((r) => r.name === "beta"));
    expect(alpha.id).toBe(rig1.id);
    expect(alpha.nodeCount).toBe(2);
    expect(beta.id).toBe(rig2.id);
    expect(beta.nodeCount).toBe(1);
  });

  it("summary separates observed agent presence from attention, idle work and infrastructure", async () => {
    const add = (name: string, status: string | null, runtime = "codex", attention = false) => {
      const rig = repo.createRig(name);
      const node = repo.addNode(rig.id, mintLogicalId("worker"), { runtime });
      if (status !== null) {
        const session = sessionRegistry.registerSession(node.id, mintSessionName(`worker@${name}`));
        forceSessionStatus(sessionRegistry, session.id, status);
        if (attention) forceStartupStatus(sessionRegistry, session.id, "attention_required");
      }
    };
    add("live-degraded", "running", "codex", true);
    add("idle-prompt", "idle");
    add("stopped", "stopped");
    add("exited", "exited");
    add("unstarted", null);
    add("unknown", "unknown");
    add("infrastructure", "running", "terminal");
    const res = await app.request("/api/rigs/summary");
    expect(res.status).toBe(200);
    const rows = await jsonOf<RigSummaryRow[]>(res);
    const row = (name: string) => must(rows.find((r) => r.name === name));
    expect(row("live-degraded")).toMatchObject({ hasLiveAgents: true, lifecycleState: "attention_required" });
    expect(row("idle-prompt").hasLiveAgents).toBe(true);
    for (const name of ["stopped", "exited", "unstarted", "infrastructure"]) expect(row(name).hasLiveAgents, name).toBe(false);
    expect(row("unknown").hasLiveAgents).toBeNull();
  });

  it("GET /api/rigs/summary -> includes hasServices from persisted rig services metadata", async () => {
    const rig1 = repo.createRig("svc-rig");
    repo.addNode(rig1.id, mintLogicalId("worker"), { runtime: "claude-code" });
    repo.setServicesRecord(rig1.id, {
      kind: "compose",
      specJson: JSON.stringify({ services: { kind: "compose", compose_file: "svc.compose.yaml" } }),
      rigRoot: "/tmp",
      composeFile: "svc.compose.yaml",
      projectName: "svc-rig",
      latestReceiptJson: null,
    });

    const rig2 = repo.createRig("plain-rig");
    repo.addNode(rig2.id, mintLogicalId("worker"), { runtime: "claude-code" });

    const res = await app.request("/api/rigs/summary");
    expect(res.status).toBe(200);
    const body = await jsonOf<RigSummaryRow[]>(res);

    const svcRig = must(body.find((r) => r.name === "svc-rig"));
    const plainRig = must(body.find((r) => r.name === "plain-rig"));
    expect(svcRig.hasServices).toBe(true);
    expect(plainRig.hasServices).toBe(false);
  });

  it("GET /api/rigs/summary -> multiple snapshots with explicit timestamps, newest wins", async () => {
    const rig = repo.createRig("gamma");
    repo.addNode(rig.id, mintLogicalId("worker"), { runtime: "codex" });

    // Insert snapshots with explicit timestamps to prove newest-wins
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("snap-old", rig.id, "manual", "complete", "{}", "2026-03-23 01:00:00");
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("snap-new", rig.id, "manual", "complete", "{}", "2026-03-23 03:00:00");
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("snap-mid", rig.id, "manual", "complete", "{}", "2026-03-23 02:00:00");

    const res = await app.request("/api/rigs/summary");
    expect(res.status).toBe(200);
    const body = await jsonOf<RigSummaryRow[]>(res);

    const gamma = must(body.find((r) => r.name === "gamma"));
    expect(gamma.latestSnapshotId).toBe("snap-new");
    expect(gamma.latestSnapshotAt).toBe("2026-03-23 03:00:00");
  });

  it("GET /api/rigs/summary -> no snapshots: both latestSnapshotAt and latestSnapshotId are null", async () => {
    const rig = repo.createRig("delta");
    repo.addNode(rig.id, mintLogicalId("worker"), { runtime: "codex" });

    const res = await app.request("/api/rigs/summary");
    expect(res.status).toBe(200);
    const body = await jsonOf<RigSummaryRow[]>(res);

    const delta = body.find((r) => r.name === "delta");
    expect(delta).toBeDefined();
    expect(must(delta).latestSnapshotAt).toBeNull();
    expect(must(delta).latestSnapshotId).toBeNull();
  });

  it("GET /api/rigs/summary -> empty DB returns empty array", async () => {
    const res = await app.request("/api/rigs/summary");
    expect(res.status).toBe(200);
    const body = await jsonOf<RigSummaryRow[]>(res);
    expect(body).toEqual([]);
  });

  it("GET /api/rigs/summary -> returns array shape, not rig-by-id shape (route order guardrail)", async () => {
    // This test proves /summary is not swallowed by /:id
    // If /:id resolves first, "summary" would be treated as a rig ID
    // and return either a 404 or a rig-by-id object — not an array
    const res = await app.request("/api/rigs/summary");
    expect(res.status).toBe(200);
    const body: unknown = await res.json();

    // Must be an array (summary shape), not an object (rig-by-id shape or 404 error shape)
    expect(Array.isArray(body)).toBe(true);
  });

  it("GET /api/rigs/summary -> same-second snapshots: no duplicate rig rows, deterministic tiebreak by id", async () => {
    const rig = repo.createRig("epsilon");
    repo.addNode(rig.id, mintLogicalId("worker"), { runtime: "codex" });

    // Two snapshots with identical created_at — ULID "ZZZZ" sorts after "AAAA"
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("AAAA_snap", rig.id, "manual", "complete", "{}", "2026-03-23 05:00:00");
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("ZZZZ_snap", rig.id, "manual", "complete", "{}", "2026-03-23 05:00:00");

    const res = await app.request("/api/rigs/summary");
    expect(res.status).toBe(200);
    const body = await jsonOf<RigSummaryRow[]>(res);

    // Must have exactly one row for epsilon (no duplicates)
    const epsilons = body.filter((r) => r.name === "epsilon");
    expect(epsilons).toHaveLength(1);
    // ZZZZ sorts after AAAA, so ZZZZ_snap should win the tiebreak
    expect(must(epsilons[0]).latestSnapshotId).toBe("ZZZZ_snap");
  });

  // NS-T12: graph route returns enriched data with inventory overlay
  it("GET /api/rigs/:id/graph returns enriched node data with startupStatus and podId", async () => {
    const rig = repo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-1", rig.id, "Dev");
    const node = repo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", podId: "pod-1" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    forceStartupStatus(sessionRegistry, session.id, "ready");

    const res = await app.request(`/api/rigs/${rig.id}/graph`);
    expect(res.status).toBe(200);
    const body = await jsonOf<GraphResponse>(res);
    // Find the enriched node (not the group node)
    const graphNode = body.nodes.find((n) => n.data.logicalId === "dev.impl");
    expect(graphNode).toBeDefined();
    expect(must(graphNode).data.startupStatus).toBe("ready");
    expect(must(graphNode).data.podId).toBe("pod-1");
    expect(must(graphNode).data.canonicalSessionName).toBe("dev-impl@test-rig");
    expect(must(graphNode).data.restoreOutcome).toBe("n-a");
    expect(must(graphNode).data.rigId).toBeDefined();
    // Group node for pod
    const groupNode = body.nodes.find((n) => n.id === "pod-pod-1");
    expect(groupNode).toBeDefined();
    expect(must(groupNode).type).toBe("podGroup");
    expect(must(groupNode).data.podLabel).toBe("Dev");
  });

  // NS-T06: POST /api/rigs/:id/up — power-on from auto-pre-down snapshot
  it("POST /api/rigs/:id/up returns 404 when no auto-pre-down snapshot exists", async () => {
    const rig = repo.createRig("no-snap-rig");
    const res = await app.request(`/api/rigs/${rig.id}/up`, { method: "POST" });
    expect(res.status).toBe(404);
    const body = await jsonOf<UpResponse>(res);
    expect(body.code).toBe("no_snapshot");
  });

  // workspaces-43k2.5: a restore never wakes an archived rig, through this route as through POST /api/up. The refusal
  // comes before the auto-rehydrate capture (itself a write) and before the plan preview.
  describe("an archived rig (workspaces-43k2.5)", () => {
    function archivedRehydratableRig(name: string) {
      const rig = repo.createRig(name);
      const node = repo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
      const session = sessionRegistry.registerSession(node.id, mintSessionName(`dev-impl@${name}`));
      forceSessionStatus(sessionRegistry, session.id, "stopped");
      forceStartupStatus(sessionRegistry, session.id, "failed");
      insertStartupContextRow(db, node.id);
      expect(repo.archiveRig(rig.id)).toBe(true);
      return rig;
    }
    const snapshotCount = (rigId: string): number =>
      (db.prepare("SELECT count(*) AS n FROM snapshots WHERE rig_id = ?").get(rigId) as { n: number }).n;

    it("is refused with 409 rig_archived, with no snapshot captured and no restore run", async () => {
      const rig = archivedRehydratableRig("archived-rig");
      const restore = vi.spyOn(restoreOrchestrator, "restore");
      const res = await app.request(`/api/rigs/${rig.id}/up`, { method: "POST" });
      expect(res.status).toBe(409);
      expect((await jsonOf<UpResponse>(res)).code).toBe("rig_archived");
      expect(snapshotCount(rig.id)).toBe(0);
      expect(restore).not.toHaveBeenCalled();
    });

    it("is refused for a plan too", async () => {
      const rig = archivedRehydratableRig("archived-plan-rig");
      const res = await app.request(`/api/rigs/${rig.id}/up`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ plan: true }),
      });
      expect(res.status).toBe(409);
      expect((await jsonOf<UpResponse>(res)).code).toBe("rig_archived");
    });

    it("comes up once unarchived (control)", async () => {
      const rig = archivedRehydratableRig("unarchived-rig");
      expect(repo.unarchiveRig(rig.id)).toBe(true);
      const res = await app.request(`/api/rigs/${rig.id}/up`, { method: "POST" });
      expect(res.status).toBe(200);
      expect((await jsonOf<UpResponse>(res)).status).toBe("restored");
    });
  });

  it("POST /api/rigs/:id/up captures auto-rehydrate snapshot from durable current state", async () => {
    const rig = repo.createRig("rehydrate-rig");
    const node = repo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@rehydrate-rig"));
    forceSessionStatus(sessionRegistry, session.id, "stopped");
    forceStartupStatus(sessionRegistry, session.id, "failed");
    insertStartupContextRow(db, node.id);

    const res = await app.request(`/api/rigs/${rig.id}/up`, { method: "POST" });
    expect(res.status).toBe(200);
    const body = await jsonOf<UpResponse>(res);
    expect(body.status).toBe("restored");
    expect(body.snapshotKind).toBe("auto-rehydrate");
    expect(body.warnings).toContain("No restore-usable snapshot existed; captured current DB state as auto-rehydrate snapshot for reboot recovery.");
    const autoRehydrate = db
      .prepare("SELECT kind FROM snapshots WHERE rig_id = ? AND kind = 'auto-rehydrate'")
      .get(rig.id) as { kind: string } | undefined;
    expect(autoRehydrate?.kind).toBe("auto-rehydrate");
  });

  it("POST /api/rigs/:id/up includes rigResult from restore rollup", async () => {
    const rig = repo.createRig("restore-rig");
    const node = repo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("worker@restore-rig"));
    db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, restore_policy = ? WHERE id = ?")
      .run("claude_name", "tok-restore", "relaunch_fresh", session.id);
    forceSessionStatus(sessionRegistry, session.id, "running");
    snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
    forceSessionStatus(sessionRegistry, session.id, "exited");

    const res = await app.request(`/api/rigs/${rig.id}/up`, { method: "POST" });
    expect(res.status).toBe(200);
    const body = await jsonOf<UpResponse>(res);
    expect(body.status).toBe("restored");
    expect(body.rigResult).toBe("partially_restored");
    expect(must(must(body.nodes)[0]).status).toBe("fresh-primed");
  });

  it("POST /api/rigs/:id/up returns validation blockers as not_attempted", async () => {
    const rig = repo.createRig("restore-rig");
    const fixtureNode = repo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
    const session = sessionRegistry.registerSession(fixtureNode.id, mintSessionName("worker@restore-rig"));
    db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, restore_policy = ? WHERE id = ?")
      .run("claude_name", "tok-blocked", "relaunch_fresh", session.id);
    forceSessionStatus(sessionRegistry, session.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    const data = structuredClone(snap.data);
    const node = must(data.nodes[0]);
    const missingPath = `/tmp/openrig-slice7-rigs-missing-${String(Date.now())}.md`;
    data.nodeStartupContext = data.nodeStartupContext ?? {};
    data.nodeStartupContext[node.id] = {
      projectionEntries: [],
      resolvedStartupFiles: [{
        path: "startup.md",
        absolutePath: missingPath,
        ownerRoot: "/tmp",
        deliveryHint: "guidance_merge",
        required: true,
        appliesOn: ["restore"],
      }],
      startupActions: [],
      runtime: "claude-code",
    };
    db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snap.id);

    const res = await app.request(`/api/rigs/${rig.id}/up`, { method: "POST" });
    expect(res.status).toBe(409);
    const body = await jsonOf<UpResponse>(res);
    expect(body.status).toBe("not_attempted");
    expect(body.code).toBe("pre_restore_validation_failed");
    expect(body.rigResult).toBe("not_attempted");
    expect(must(must(body.blockers)[0]).path).toBe(missingPath);
  });

  it("POST /api/rigs/:id/up returns 404 for nonexistent rig", async () => {
    const res = await app.request("/api/rigs/nonexistent/up", { method: "POST" });
    expect(res.status).toBe(404);
    expect((await jsonOf<UpResponse>(res)).error).toContain("not found");
  });

  // L3b: /:id/up mirrors the rig-name path: prefer auto-pre-down, fall back to
  // latest restore-usable manual snapshot, echo `snapshotKind`.
  it("L3b: POST /api/rigs/:id/up falls back to manual snapshot when no auto-pre-down exists; echoes snapshotKind", async () => {
    const rig = repo.createRig("manual-only-byid");
    repo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
    snapshotCapture.captureSnapshot(rig.id, "manual");

    const res = await app.request(`/api/rigs/${rig.id}/up`, { method: "POST" });
    expect(res.status).toBe(200);
    const body = await jsonOf<UpResponse>(res);
    expect(body.status).toBe("restored");
    expect(body.snapshotKind).toBe("manual");
  });

  it("L3b: POST /api/rigs/:id/up prefers auto-pre-down over a newer manual snapshot", async () => {
    const rig = repo.createRig("auto-pref-byid");
    repo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
    // Capture order doesn't matter; the helper orders by `(kind = 'auto-pre-down') DESC`.
    snapshotCapture.captureSnapshot(rig.id, "manual");
    snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");

    const res = await app.request(`/api/rigs/${rig.id}/up`, { method: "POST" });
    expect(res.status).toBe(200);
    const body = await jsonOf<UpResponse>(res);
    expect(body.snapshotKind).toBe("auto-pre-down");
  });

  it("L3b: POST /api/rigs/:id/up returns 404 with updated 'no restore-usable snapshot' message", async () => {
    const rig = repo.createRig("no-usable-snap");

    const res = await app.request(`/api/rigs/${rig.id}/up`, { method: "POST" });
    expect(res.status).toBe(404);
    const body = await jsonOf<UpResponse>(res);
    expect(body.code).toBe("no_snapshot");
    expect(body.error).toContain("restore-usable");
    expect(body.error).not.toContain("auto-pre-down snapshot");
    // OF-288: the start-fresh command is set off.
    expect(setOffCommands(must(body.error))).toEqual(["rig up <spec-path>"]);
    expect(closesCleanly(must(body.error), must(setOffCommands(must(body.error))[0]))).toBe(true);
  });

  // OPR.0.3.4.9 — Option Y: auto-periodic co-equal with auto-pre-down via Explorer /:id/up.
  it("OPR.0.3.4.9 Option Y: stale auto-pre-down + newer auto-periodic -> restores from auto-periodic via /:id/up", async () => {
    const rig = repo.createRig("option-y-explorer");
    repo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
    snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
    await new Promise((r) => setTimeout(r, 10));
    snapshotCapture.captureSnapshot(rig.id, "auto-periodic");

    const res = await app.request(`/api/rigs/${rig.id}/up`, { method: "POST" });
    expect(res.status).toBe(200);
    const body = await jsonOf<UpResponse>(res);
    expect(body.snapshotKind).toBe("auto-periodic");
  });

  // OPR.0.3.4.4 — the Explorer restore route is INDEPENDENT of /api/up (it
  // parsed no body at all), so plan:true was silently ignored and the route
  // always mutated. These tests pin the daemon-level read-only gate here too.
  describe("OPR.0.3.4.4 --plan read-only restore gate (Explorer /:id/up)", () => {
    it("plan:true returns a read-only preview: restore() NOT called, zero session/snapshot mutation", async () => {
      const rig = repo.createRig("explorer-plan-rig");
      const node = repo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
      const sess = sessionRegistry.registerSession(node.id, mintSessionName("worker@explorer-plan-rig"));
      db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, status = ? WHERE id = ?")
        .run("claude_name", "tok-1", "running", sess.id);
      snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
      forceSessionStatus(sessionRegistry, sess.id, "detached");
      const restoreSpy = vi.spyOn(restoreOrchestrator, "restore");
      const sessionsBefore = db.prepare("SELECT * FROM sessions ORDER BY id").all();
      const snapshotsBefore = db.prepare("SELECT * FROM snapshots ORDER BY id").all();
      const bindingsBefore = db.prepare("SELECT * FROM bindings ORDER BY id").all();

      const res = await app.request(`/api/rigs/${rig.id}/up`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan: true }),
      });

      expect(res.status).toBe(200);
      const body = await jsonOf<UpResponse>(res);
      expect(body.status).toBe("plan");
      expect(body.mode).toBe("restore");
      expect(body.mutated).toBe(false);
      expect(body.nodes).toHaveLength(1);
      expect(must(must(body.nodes)[0]).intendedAction).toBe("resume-original");
      // THE gate: no restore mutation of any kind.
      expect(restoreSpy).not.toHaveBeenCalled();
      expect(db.prepare("SELECT * FROM sessions ORDER BY id").all()).toEqual(sessionsBefore);
      expect(db.prepare("SELECT * FROM snapshots ORDER BY id").all()).toEqual(snapshotsBefore);
      expect(db.prepare("SELECT * FROM bindings ORDER BY id").all()).toEqual(bindingsBefore);
    });

    it("plan:true with no usable snapshot reports wouldCaptureCurrentState WITHOUT capturing", async () => {
      const rig = repo.createRig("explorer-plan-rehydrate");
      const node = repo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
      const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@explorer-plan-rehydrate"));
      forceSessionStatus(sessionRegistry, session.id, "stopped");
      forceStartupStatus(sessionRegistry, session.id, "failed");
      insertStartupContextRow(db, node.id);
      const restoreSpy = vi.spyOn(restoreOrchestrator, "restore");

      const res = await app.request(`/api/rigs/${rig.id}/up`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan: true }),
      });

      expect(res.status).toBe(200);
      const body = await jsonOf<UpResponse>(res);
      expect(body.snapshot).toBeNull();
      expect(body.wouldCaptureCurrentState).toBe(true);
      const rows = db.prepare("SELECT COUNT(*) as c FROM snapshots WHERE rig_id = ?").get(rig.id) as { c: number };
      expect(rows.c).toBe(0);
      expect(restoreSpy).not.toHaveBeenCalled();
    });

    it("APPLY regression: body without plan still restores; bodyless POST unchanged", async () => {
      const rig = repo.createRig("explorer-apply-rig");
      repo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
      snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
      const restoreSpy = vi.spyOn(restoreOrchestrator, "restore");

      const res = await app.request(`/api/rigs/${rig.id}/up`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan: false }),
      });

      expect(res.status).toBe(200);
      expect((await jsonOf<UpResponse>(res)).status).toBe("restored");
      expect(restoreSpy).toHaveBeenCalledTimes(1);
    });

    it("returns 500 instead of throwing when restoreOrchestrator is absent from context (oi4t.23.83 F12)", async () => {
      const setup = createTestApp(db);
      const deps = setup.appDependencies;
      const rig = deps.rigRepo.createRig("explorer-no-orch");
      deps.rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
      deps.snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");

      const bare = new Hono();
      bare.use("*", async (c, next) => {
        c.set("rigRepo", deps.rigRepo);
        c.set("snapshotRepo", deps.snapshotRepo);
        c.set("sessionRegistry", deps.sessionRegistry);
        c.set("eventBus", deps.eventBus);
        c.set("startupReadPorts", setup.restoreOrchestrator.startupStore);
        c.set("snapshotCapture", deps.snapshotCapture);
        c.set("continuityStates", new SqliteContinuityStates(db));
        c.set("seatLeases", deps.seatLeases);
        c.set("seatInventory", deps.seatInventory);
        await next();
      });
      bare.route("/api/rigs", rigsRoutes);

      const res = await bare.request(`/api/rigs/${rig.id}/up`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan: false }),
      });
      expect(res.status).toBe(500);
      expect(await jsonOf<UpResponse>(res)).toEqual({ error: "Restore orchestrator not available" });
    });

    it("captures eligible current state before reporting an unavailable restore executor", async () => {
      const setup = createTestApp(db);
      const deps = setup.appDependencies;
      const rig = deps.rigRepo.createRig("explorer-no-orch-current");
      const node = deps.rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });
      const session = deps.sessionRegistry.registerSession(node.id, mintSessionName("worker@explorer-no-orch-current"));
      forceSessionStatus(deps.sessionRegistry, session.id, "stopped");
      forceStartupStatus(deps.sessionRegistry, session.id, "failed");
      insertStartupContextRow(db, node.id);
      const bare = new Hono();
      bare.use("*", async (c, next) => {
        c.set("rigRepo", deps.rigRepo);
        c.set("snapshotRepo", deps.snapshotRepo);
        c.set("sessionRegistry", deps.sessionRegistry);
        c.set("eventBus", deps.eventBus);
        c.set("startupReadPorts", setup.restoreOrchestrator.startupStore);
        c.set("snapshotCapture", deps.snapshotCapture);
        c.set("continuityStates", new SqliteContinuityStates(db));
        c.set("seatLeases", deps.seatLeases);
        c.set("seatInventory", deps.seatInventory);
        await next();
      });
      bare.route("/api/rigs", rigsRoutes);
      const res = await bare.request(`/api/rigs/${rig.id}/up`, { method: "POST" });
      expect(res.status).toBe(500);
      expect(await jsonOf<UpResponse>(res)).toEqual({ error: "Restore orchestrator not available" });
      expect(deps.snapshotRepo.listSnapshots(rig.id).map((snapshot) => snapshot.kind)).toEqual(["auto-rehydrate"]);
    });
  });
});

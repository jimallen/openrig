import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { SqliteSeatIdentityRunningSeats } from "../src/adapters/sqlite-seat-identity-reconciler.js";
// OPR.0.3.4.3 — no-launch reconcile (adopt a hand-resumed canonical session).
//
// THE NO-INPUT DISCRIMINATOR (guard rev1, load-bearing): a spy tmux adapter
// proves reconcile_session calls NONE of launchNode / createSession /
// killSession / sendText / sendKeys on the target — the input-injection that a
// PID-unchanged proof cannot see. deliverClaimHint is implemented via
// sendText+sendKeys, so zero calls to those subsumes it.

import { TEST_SEAT_TASK_ID } from "./helpers/admit-any-task.js";
import { seatClaudeHomeReaders } from "../src/adapters/seat-claude-home-readers.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { ExpansionRequest } from "../src/domain/rig-expansion-service.js";
import { convergeOp, SUPPORTED_OP_KINDS, isSupportedOpKind } from "../src/domain/topology/topology-converge.js";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { probeSessionFromHasSession } from "./helpers/probe-from-has-session.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";
/** Fully-instrumented tmux adapter: records every call by method name. */
function spyTmux(overrides?: Partial<TmuxAdapter>) {
  const calls: Record<string, unknown[][]> = {};
  const record = <A extends unknown[], R>(name: string, impl: (...args: A) => R) =>
    vi.fn((...args: A): R => {
      (calls[name] ??= []).push(args);
      return impl(...args);
    });
  const adapter = stubOf<TmuxAdapter>({
    probeSession: probeSessionFromHasSession, hasSession: record("hasSession", () => Promise.resolve(true)),
    createSession: record("createSession", () => Promise.resolve({ ok: true as const })),
    killSession: record("killSession", () => Promise.resolve({ ok: true as const })),
    sendText: record("sendText", () => Promise.resolve({ ok: true as const })),
    sendKeys: record("sendKeys", () => Promise.resolve({ ok: true as const })),
    listSessions: record("listSessions", () => Promise.resolve([])),
    listWindows: record("listWindows", () => Promise.resolve([])),
    listPanes: record("listPanes", () => Promise.resolve([])),
    startPipePane: record("startPipePane", () => Promise.resolve({ ok: true as const })),
    stopPipePane: record("stopPipePane", () => Promise.resolve({ ok: true as const })),
    setSessionOption: record("setSessionOption", () => Promise.resolve({ ok: true as const })),
    markSeatIdentity: record("markSeatIdentity", () => Promise.resolve()),
    getSessionOption: record("getSessionOption", () => Promise.resolve(null)),
    getPanePid: record("getPanePid", () => Promise.resolve(4242)),
    getPaneCommand: record("getPaneCommand", () => Promise.resolve("zsh")),
    ...overrides,
  });
  return { adapter, calls };
}

function terminalPodFragment(id = "infra", memberId = "server"): ExpansionRequest["pod"] {
  return {
    id,
    label: "Infrastructure",
    members: [{ id: memberId, runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" }],
    edges: [],
  };
}

describe("SessionReconciler.reconcileSession (OPR.0.3.4.3)", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;
  let tmuxCalls: Record<string, unknown[][]>;

  beforeEach(() => {
    db = createFullTestDb();
    const spy = spyTmux();
    tmuxCalls = spy.calls;
    setup = createTestApp(db, { tmux: spy.adapter });
  });

  afterEach(() => { db.close(); });

  /** Seed a managed seat then simulate the outage: the daemon's latest session
   *  row goes non-running while a live tmux session keeps the canonical name
   *  (the operator hand-resumed inside it). */
  async function seedDetachedSeat(podId = "infra", memberId = "server") {
    const rig = setup.rigRepo.createRig("test-rig");
    const expanded = await setup.rigExpansionService.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment(podId, memberId) });
    expect(expanded.ok).toBe(true);
    const node = must(must(setup.rigRepo.getRig(rig.id)).nodes.find((n) => n.logicalId === `${podId}.${memberId}`));
    const sessionName = `${podId}-${memberId}@test-rig`;
    const sessions = setup.sessionRegistry.getSessionsForRig(rig.id).filter((s) => s.nodeId === node.id);
    for (const s of sessions) setup.sessionRegistry.markDetached(s.id);
    return { rig, node, sessionName };
  }

  function latestSessionStatus(nodeId: string): string | undefined {
    const row = db.prepare("SELECT status FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
      .get(nodeId) as { status: string } | undefined;
    return row?.status;
  }

  it("adopts the live session back into its persisted node: same node id, projection flips to running", async () => {
    const { rig, node, sessionName } = await seedDetachedSeat();
    expect(latestSessionStatus(node.id)).toBe("detached");

    const result = await setup.sessionReconciler.reconcileSession({ sessionName });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // No re-key: SAME node id, same logical id, same rig.
    expect(result.result.nodeId).toBe(node.id);
    expect(result.result.logicalId).toBe("infra.server");
    expect(result.result.rigId).toBe(rig.id);
    // Projection flipped: latest session row is running (ps liveness source).
    expect(latestSessionStatus(node.id)).toBe("running");
    // Binding points at the live canonical session.
    expect(setup.sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe(sessionName);
    // Node table unchanged: no new node minted.
    const nodes = must(setup.rigRepo.getRig(rig.id)).nodes;
    expect(nodes).toHaveLength(1);
    expect(must(nodes[0]).id).toBe(node.id);
    // The adopted session is marked with its seat through the domain verb (43k2.55); which tmux options carry it is the adapter's.
    expect(tmuxCalls["markSeatIdentity"]).toEqual([[sessionName, { nodeId: node.id, sessionName, rigId: rig.id, rigName: rig.name, logicalId: "infra.server" }]]);
  });

  it("a re-adopted process keeps the Claude home it was launched on: the new row carries it, so readers of its files look there", async () => {
    const { node, sessionName } = await seedDetachedSeat();
    // An earlier occupant ran on another home; the live process (the newest row of this name) was launched on the seat's own home,
    // and the seat's choice was cleared since (set-claude-home restarts nothing).
    db.prepare("UPDATE sessions SET claude_config_dir = '/h/old' WHERE node_id = ? AND session_name = ?").run(node.id, sessionName);
    const newestLaunch = setup.sessionRegistry.registerSession(node.id, mintSessionName(sessionName));
    db.prepare("UPDATE sessions SET claude_config_dir = '/h/cel' WHERE id = ?").run(newestLaunch.id);
    setup.sessionRegistry.markDetached(newestLaunch.id);
    const result = await setup.sessionReconciler.reconcileSession({ sessionName });
    expect(result.ok).toBe(true);
    const newest = db.prepare("SELECT claude_config_dir AS dir, origin FROM sessions WHERE node_id = ? ORDER BY rowid DESC LIMIT 1").get(node.id);
    expect(newest).toEqual({ dir: "/h/cel", origin: "claimed" });
    expect(seatClaudeHomeReaders(db, "/h/.claude").homeOfRunningNode(node.id)).toBe("/h/cel");
  });

  // workspaces-o9o.123, finding 4: Code Mode belongs to the conversation, and a re-adoption is the same live process: the new row
  // carries the mode the newest row of this name recorded, whatever the seat declares now, so its later resume decides the same way.
  it.each([[true], [false]])("a re-adopted process keeps the Code Mode its conversation was launched in (%s), not the seat's current declaration", async (launchedInCodeMode) => {
    const { node, sessionName } = await seedDetachedSeat();
    const newestLaunch = setup.sessionRegistry.registerSession(node.id, mintSessionName(sessionName));
    db.prepare("UPDATE sessions SET code_mode = ? WHERE id = ?").run(launchedInCodeMode ? 1 : null, newestLaunch.id);
    new SqliteRigRepositoryRecords(db).setNodeCodeMode(node.id, !launchedInCodeMode);
    setup.sessionRegistry.markDetached(newestLaunch.id);
    expect((await setup.sessionReconciler.reconcileSession({ sessionName })).ok).toBe(true);
    const newest = db.prepare("SELECT code_mode, origin FROM sessions WHERE node_id = ? ORDER BY rowid DESC LIMIT 1").get(node.id);
    expect(newest).toEqual({ code_mode: launchedInCodeMode ? 1 : null, origin: "claimed" });
  });

  it("a re-adopted process launched on the daemon's own home records none", async () => {
    const { node, sessionName } = await seedDetachedSeat();
    expect((await setup.sessionReconciler.reconcileSession({ sessionName })).ok).toBe(true);
    expect(seatClaudeHomeReaders(db, "/h/.claude").homeOfRunningNode(node.id)).toBe("/h/.claude");
  });

  it("reconcileSession replaces a NULL binding pane with the live pane and the next identity pass verifies it", async () => {
    const localDb = createFullTestDb();
    const panes = [{ id: "%refreshed", index: 0, cwd: "/tmp", width: 80, height: 24, active: true }];
    const spy = spyTmux({
      listSessions: vi.fn(() => Promise.resolve([stubOf<Awaited<ReturnType<TmuxAdapter["listSessions"]>>[number]>({ name: "infra-server@test-rig" })])),
      listPanes: vi.fn(() => Promise.resolve(panes)),
      getPanePid: vi.fn(() => Promise.resolve(4242)),
      getPaneCommand: vi.fn(() => Promise.resolve("zsh")),
    });
    const local = createTestApp(localDb, { tmux: spy.adapter });
    const rig = local.rigRepo.createRig("test-rig");
    const expanded = await local.rigExpansionService.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: terminalPodFragment() });
    expect(expanded.ok).toBe(true);
    const node = must(must(local.rigRepo.getRig(rig.id)).nodes.find((candidate) => candidate.logicalId === "infra.server"));
    const sessions = local.sessionRegistry.getSessionsForRig(rig.id).filter((session) => session.nodeId === node.id);
    for (const session of sessions) local.sessionRegistry.markDetached(session.id);
    localDb.prepare("UPDATE bindings SET tmux_pane = NULL WHERE node_id = ?").run(node.id);

    const result = await local.sessionReconciler.reconcileSession({ sessionName: "infra-server@test-rig" });

    expect(result.ok).toBe(true);
    expect(local.sessionRegistry.getBindingForNode(node.id)?.tmuxPane).toBe("%refreshed");
    await new SeatIdentityReconciler({ clock: c1SystemClock, seatWriter: new SqliteSeatWriter(localDb, new SessionRegistry(new SqliteSessionRecords(localDb))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(localDb), tmux: spy.adapter }).reconcileAll();
    const verdict = new SqliteSeatReader(localDb).identityForNode(node.id);
    expect(verdict?.verdict).toBe("verified");
    expect(verdict?.evidence.registeredPane).toBe("%refreshed");
    localDb.close();
  });

  it("NO-INPUT DISCRIMINATOR: reconcile calls no launch/kill/create/sendText/sendKeys on the target", async () => {
    const { sessionName } = await seedDetachedSeat();
    const launchSpy = vi.spyOn(setup.nodeLauncher, "launchNode");

    // Reset the call log AFTER seeding (expand legitimately creates sessions).
    for (const calls of Object.values(tmuxCalls)) calls.length = 0;

    const result = await setup.sessionReconciler.reconcileSession({ sessionName });
    expect(result.ok).toBe(true);

    expect(launchSpy).not.toHaveBeenCalled();
    expect(tmuxCalls["createSession"] ?? []).toHaveLength(0);
    expect(tmuxCalls["killSession"] ?? []).toHaveLength(0);
    // Zero keystrokes/text into the pane — subsumes deliverClaimHint.
    expect(tmuxCalls["sendText"] ?? []).toHaveLength(0);
    expect(tmuxCalls["sendKeys"] ?? []).toHaveLength(0);
    // The allowed ops are read/metadata only.
    expect((tmuxCalls["hasSession"] ?? []).length).toBeGreaterThan(0);
  });

  it("emits node.reconciled (not node.claimed) so the operator knows which op happened", async () => {
    const { node, sessionName } = await seedDetachedSeat();
    await setup.sessionReconciler.reconcileSession({ sessionName });

    const events = db.prepare("SELECT payload FROM events WHERE type = 'node.reconciled'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(must(events[0]).payload) as { nodeId: string; sessionName: string };
    expect(payload.nodeId).toBe(node.id);
    expect(payload.sessionName).toBe(sessionName);
    expect(db.prepare("SELECT 1 FROM events WHERE type = 'node.claimed'").all()).toHaveLength(0);
  });

  it("HONEST DRIFT: reports unproven metadata separately and never claims continuity", async () => {
    // A claude-code node whose live pane command reads "zsh" cannot be proven.
    const rig = setup.rigRepo.createRig("drift-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", cwd: "/work/repo" });
    const sess = setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@drift-rig"));
    setup.sessionRegistry.markDetached(sess.id);
    seedSeatBinding(setup.sessionRegistry, node.id, { tmuxSession: "dev-impl@drift-rig" });

    const result = await setup.sessionReconciler.reconcileSession({ sessionName: "dev-impl@drift-rig" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.projectionDrift.join(" ")).toContain("runtime unverified");
    expect(result.result.projectionDrift.join(" ")).toContain("cwd unverified");
    // Continuity is NEVER asserted.
    expect(result.result.continuity).toBe("unverified");
  });

  it("session_not_found when no live tmux session has the canonical name (never adopts a ghost)", async () => {
    const spy = spyTmux({ probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(false)) });
    const localDb = createFullTestDb();
    const local = createTestApp(localDb, { tmux: spy.adapter });
    const rig = local.rigRepo.createRig("ghost-rig");
    const node = local.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "terminal" });
    local.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@ghost-rig"));

    const result = await local.sessionReconciler.reconcileSession({ sessionName: "dev-impl@ghost-rig" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("session_not_found");
    localDb.close();
  });

  it("node_not_found for a session name the daemon never managed (names no removed command)", async () => {
    const result = await setup.sessionReconciler.reconcileSession({ sessionName: "stranger@nowhere" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("node_not_found");
    // `rig discover` and `rig bind` were removed with adoption (hc cutover decision 13): advice must not name them.
    expect(result.message).not.toMatch(/rig (discover|bind)/);
    expect(result.message).toContain("rig seat launch");
  });

  it("IDENTITY BOUNDARY: explicit --rig/--node cannot bind an arbitrary never-managed session (re-key bypass)", async () => {
    // Guard re-review finding: a live session named outside the node's
    // canonical/managed name, with NO daemon-history mapping, must be refused
    // even with explicit --rig/--node. tmux hasSession is true (spy default).
    const rig = setup.rigRepo.createRig("bypass-rig");
    const podId = "pod-bypass";
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run(podId, rig.id, "dev", "Dev");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "terminal", podId });

    const result = await setup.sessionReconciler.reconcileSession({
      sessionName: "stranger@nowhere",
      rigId: rig.id,
      logicalId: mintLogicalId("dev.impl"),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("node_mismatch");
    expect(result.message).toContain("dev-impl@bypass-rig"); // points at the canonical name
    expect(result.message).not.toMatch(/rig (discover|bind)/);
    expect(result.message).toContain("rig seat launch");
    // NOTHING mutated: no binding, no session row, no event.
    expect(setup.sessionRegistry.getBindingForNode(node.id)).toBeNull();
    expect(db.prepare("SELECT 1 FROM sessions WHERE node_id = ?").all(node.id)).toHaveLength(0);
    expect(db.prepare("SELECT 1 FROM events WHERE type = 'node.reconciled'").all()).toHaveLength(0);
  });

  it("explicit --rig/--node WITH no history mapping still works for the node's OWN canonical name", async () => {
    // Positive: history purged but the operator names the node's exact
    // canonical session - explicit disambiguation is allowed.
    const rig = setup.rigRepo.createRig("canon-rig");
    const podId = "pod-canon";
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run(podId, rig.id, "dev", "Dev");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "terminal", podId });

    const result = await setup.sessionReconciler.reconcileSession({
      sessionName: "dev-impl@canon-rig",
      rigId: rig.id,
      logicalId: mintLogicalId("dev.impl"),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodeId).toBe(node.id);
    expect(setup.sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("dev-impl@canon-rig");
  });

  it("node_mismatch when explicit --rig/--node disagrees with the daemon's session mapping", async () => {
    const { rig, sessionName } = await seedDetachedSeat();
    // A second node in the same rig that does NOT map to this session.
    const other = setup.rigRepo.addNode(rig.id, mintLogicalId("infra.other"), { runtime: "terminal" });

    const result = await setup.sessionReconciler.reconcileSession({ sessionName, rigId: rig.id, logicalId: mintLogicalId("infra.other") });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("node_mismatch");
    // Nothing mutated for the mismatched node.
    expect(setup.sessionRegistry.getBindingForNode(other.id)).toBeNull();
  });

  it("cross-runtime: claude-code, codex, and terminal nodes each reconcile", async () => {
    for (const runtime of ["claude-code", "codex", "terminal"] as const) {
      const rig = setup.rigRepo.createRig(`rt-${runtime}`);
      const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime });
      const sess = setup.sessionRegistry.registerSession(node.id, mintSessionName(`dev-impl@rt-${runtime}`));
      setup.sessionRegistry.markDetached(sess.id);

      const result = await setup.sessionReconciler.reconcileSession({ sessionName: `dev-impl@rt-${runtime}` });
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.result.nodeId).toBe(node.id);
      expect(latestSessionStatus(node.id)).toBe("running");
    }
  });
});

describe("reconcile_session on the converge spine (OPR.0.3.4.3)", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;

  beforeEach(() => {
    db = createFullTestDb();
    setup = createTestApp(db, { tmux: spyTmux().adapter });
  });
  afterEach(() => { db.close(); });

  it("reconcile_session is a SUPPORTED op kind on the spine", () => {
    expect(SUPPORTED_OP_KINDS).toContain("reconcile_session");
    expect(isSupportedOpKind("reconcile_session")).toBe(true);
  });

  it("convergeOp dispatches reconcile_session to the claim service (on-spine, not a one-off)", async () => {
    const rig = setup.rigRepo.createRig("spine-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "terminal" });
    const sess = setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@spine-rig"));
    setup.sessionRegistry.markDetached(sess.id);

    const result = await convergeOp(
      { instantiator: setup.podInstantiator, sessionReconciler: setup.sessionReconciler },
      "",
      { kind: "reconcile_session", sessionName: "dev-impl@spine-rig" },
      ".",
    );

    expect(result.kind).toBe("reconcile_session");
    expect(result.supported).toBe(true);
    if (result.kind !== "reconcile_session" || !result.supported) return;
    expect(result.outcome.ok).toBe(true);
    if (!result.outcome.ok) return;
    expect(result.outcome.result.nodeId).toBe(node.id);
  });

  it("convergeOp without a claim service reports an honest error (no silent skip)", async () => {
    const result = await convergeOp(
      { instantiator: setup.podInstantiator },
      "",
      { kind: "reconcile_session", sessionName: "dev-impl@spine-rig" },
      ".",
    );
    expect(result.kind).toBe("reconcile_session");
    if (result.kind !== "reconcile_session" || !result.supported) return;
    expect(result.outcome.ok).toBe(false);
  });
});

describe("POST /api/sessions/:sessionName/reconcile (OPR.0.3.4.3)", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;

  beforeEach(() => {
    db = createFullTestDb();
    setup = createTestApp(db, { tmux: spyTmux().adapter });
  });
  afterEach(() => { db.close(); });

  function post(sessionName: string, body: Record<string, unknown> = {}) {
    return setup.app.request(`/api/sessions/${encodeURIComponent(sessionName)}/reconcile`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("returns 200 with the reconcile result for a live detached seat", async () => {
    const rig = setup.rigRepo.createRig("route-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "terminal" });
    const sess = setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@route-rig"));
    setup.sessionRegistry.markDetached(sess.id);

    const res = await post("dev-impl@route-rig");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; result: { nodeId: string; continuity: string } };
    expect(body.ok).toBe(true);
    expect(body.result.nodeId).toBe(node.id);
    expect(body.result.continuity).toBe("unverified");
  });

  it("returns 404 for an unmapped session name", async () => {
    const res = await post("stranger@nowhere");
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("node_not_found");
  });

  it("returns 409 for a node_mismatch", async () => {
    const rig = setup.rigRepo.createRig("route-rig2");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "terminal" });
    setup.rigRepo.addNode(rig.id, mintLogicalId("dev.other"), { runtime: "terminal" });
    setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@route-rig2"));

    const res = await post("dev-impl@route-rig2", { rigId: rig.id, logicalId: "dev.other" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("node_mismatch");
  });

  it("returns 400 when only one of rigId/logicalId is given", async () => {
    const res = await post("dev-impl@route-rig3", { rigId: "some-rig" });
    expect(res.status).toBe(400);
  });

  it("returns 409 for the explicit-rig/node arbitrary-session re-key bypass (nothing mutated)", async () => {
    const rig = setup.rigRepo.createRig("route-bypass");
    const podId = "pod-rb";
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run(podId, rig.id, "dev", "Dev");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "terminal", podId });

    const res = await post("stranger@nowhere", { rigId: rig.id, logicalId: "dev.impl" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("node_mismatch");
    expect(setup.sessionRegistry.getBindingForNode(node.id)).toBeNull();
  });
});

import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
// `rig edge add|list` (daemon side): put an edge back between existing seats after `rig remove` + `rig add` lost the cross-pod ones.
// Each row names the consequence for the kernel: stuck-item escalation reads delegates_to edges, restore orders launches by them.
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createFullTestDb, mockTmuxAdapter } from "./helpers/test-app.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { RigEdgeService } from "../src/domain/rig-edge-service.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import type { RigRecords } from "../src/domain/rig-records.js";
import { SqliteWaitingRecoveryOwner } from "../src/adapters/sqlite-waiting-recovery-owner.js";
import { rigsRoutes } from "../src/routes/rigs.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import { must } from "./helpers/must.js";

const WORK_DIR = existingRigRoot("work");

describe("rig edge add / list", () => {
  let db: Database.Database;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigRepo: RigRepository;
  let eventBus: EventBus;
  let rigRecords: SqliteRigRecords;
  let service: RigEdgeService;
  let rigId: string;

  const seats = ["advisor.lead", "operator.agent", "queue.worker"];

  beforeEach(() => {
    db = createFullTestDb();
    composedRigRepo = composeRigRepository(db); rigRepo = composedRigRepo.repository;
    eventBus = new EventBus(new SqliteRigEventLog(db));
    rigRecords = new SqliteRigRecords(db, composedRigRepo);
    service = new RigEdgeService({ rigRepo, eventBus, rigRecords });
    const rig = rigRepo.createRig("kernel");
    rigId = rig.id;
    for (const logicalId of seats) rigRepo.addNode(rig.id, mintLogicalId(logicalId), { role: "worker", runtime: "codex", cwd: WORK_DIR });
  });
  afterEach(() => db.close());

  const edgeCount = () => must(rigRepo.getRig(mintRigId(rigId))).edges.length;
  const auditEvents = () => db.prepare("SELECT payload FROM events WHERE type = 'rig.edge_added' ORDER BY seq").pluck().all().map((p) => JSON.parse(String(p)) as {
    type: string; rigId: string; edgeId: string; from: string; to: string; kind: string; reason: string; operator: string;
  });
  const add = (from: string, to: string, kind: string) => service.add({ rigId: mintRigId(rigId), from, to, kind });

  it("restores the three edges a seat move lost, and the read-back lists exactly them by seat logical id", () => {
    expect(add("advisor.lead", "operator.agent", "delegates_to").ok).toBe(true);
    expect(add("advisor.lead", "queue.worker", "delegates_to").ok).toBe(true);
    expect(add("queue.worker", "advisor.lead", "escalates_to").ok).toBe(true);
    const listed = service.list(mintRigId(rigId));
    expect(listed.ok && listed.edges.map((e) => `${e.from} ${e.kind} ${e.to}`).sort()).toEqual([
      "advisor.lead delegates_to operator.agent",
      "advisor.lead delegates_to queue.worker",
      "queue.worker escalates_to advisor.lead",
    ]);
  });

  it("adding an edge that exists changes nothing: same edge id, no second row, no second audit event", () => {
    const first = add("advisor.lead", "queue.worker", "delegates_to");
    const again = add("advisor.lead", "queue.worker", "delegates_to");
    expect(first.ok && again.ok && first.created && !again.created && first.edge.id === again.edge.id).toBe(true);
    expect(edgeCount()).toBe(1);
    expect(auditEvents()).toHaveLength(1);
  });

  it("the same pair under another kind is a different edge", () => {
    add("advisor.lead", "queue.worker", "delegates_to");
    expect(add("advisor.lead", "queue.worker", "can_observe").ok).toBe(true);
    expect(edgeCount()).toBe(2);
  });

  it("takes node ids as well as logical ids", () => {
    const [lead, worker] = [must(must(rigRepo.getRig(mintRigId(rigId))).nodes.find((n) => n.logicalId === "advisor.lead")), must(must(rigRepo.getRig(mintRigId(rigId))).nodes.find((n) => n.logicalId === "queue.worker"))];
    const r = add(lead.id, worker.id, "delegates_to");
    expect(r.ok && r.edge).toMatchObject({ from: "advisor.lead", to: "queue.worker" });
  });

  it.each(["from", "to"] as const)("an exact node id selects its seat for the %s edge endpoint", (endpoint) => {
    const nodes = must(rigRepo.getRig(mintRigId(rigId))).nodes;
    const earlier = must(nodes.find((n) => n.logicalId === "advisor.lead"));
    const target = must(nodes.find((n) => n.logicalId === "operator.agent"));
    db.prepare("UPDATE nodes SET logical_id = ? WHERE id = ?").run(target.id, earlier.id);
    const result = endpoint === "from"
      ? add(target.id, "queue.worker", "can_observe")
      : add("queue.worker", target.id, "can_observe");
    expect(result.ok).toBe(true);
    const edge = must(must(rigRepo.getRig(mintRigId(rigId))).edges[0]);
    expect(endpoint === "from" ? edge.sourceId : edge.targetId).toBe(target.id);
  });

  it("tells live subscribers about the add, once, and not about a repeat", () => {
    const seen: string[] = [];
    eventBus.subscribe((e) => { seen.push(e.type); });
    add("advisor.lead", "queue.worker", "delegates_to");
    add("advisor.lead", "queue.worker", "delegates_to");
    expect(seen).toEqual(["rig.edge_added"]);
  });

  it("refuses a self-edge, writing nothing", () => {
    const r = add("queue.worker", "queue.worker", "escalates_to");
    expect(!r.ok && r.code).toBe("self_edge");
    expect(edgeCount()).toBe(0);
    expect(auditEvents()).toHaveLength(0);
  });

  it.each([["ghost.seat", "queue.worker", "ghost.seat"], ["advisor.lead", "ghost.seat", "ghost.seat"], ["ghost.from", "ghost.to", "ghost.from"]])("refuses an endpoint that is not a seat of the rig (%s -> %s)", (from, to, missing) => {
    const r = add(from, to, "delegates_to");
    expect(!r.ok && r.code).toBe("node_not_found");
    expect(!r.ok && r.message).toBe(`'${missing}' is not a seat of rig 'kernel'. Seats: advisor.lead, operator.agent, queue.worker.`);
    expect(edgeCount()).toBe(0);
  });

  it("refuses an unknown rig and a bad kind, and names the kinds that exist", () => {
    const rig = service.add({ rigId: mintRigId("nope"), from: "a", to: "b", kind: "delegates_to" });
    expect(!rig.ok && rig.code).toBe("rig_not_found");
    const bad = add("advisor.lead", "queue.worker", "friends_with");
    expect(!bad.ok && bad.code).toBe("invalid_kind");
    expect(!bad.ok && bad.message).toContain("escalates_to");
    expect(edgeCount()).toBe(0);
  });

  it.each([[{ from: "", to: "queue.worker", kind: "delegates_to" }], [{ from: "advisor.lead", to: 7, kind: "delegates_to" }], [{ from: "advisor.lead", to: "queue.worker", kind: undefined }]])("refuses a malformed request %j", (body) => {
    const r = service.add({ rigId: mintRigId(rigId), ...body });
    expect(!r.ok && r.code).toBe("validation_failed");
    expect(edgeCount()).toBe(0);
  });

  describe("launch-order cycles", () => {
    it("refuses delegates_to that closes a loop, directly and through a third seat", () => {
      add("advisor.lead", "queue.worker", "delegates_to");
      const direct = add("queue.worker", "advisor.lead", "delegates_to");
      expect(!direct.ok && direct.code).toBe("would_cycle");
      add("queue.worker", "operator.agent", "delegates_to");
      const indirect = add("operator.agent", "advisor.lead", "delegates_to");
      expect(!indirect.ok && indirect.code).toBe("would_cycle");
      expect(edgeCount()).toBe(2);
    });

    it("reads spawned_by in the opposite direction: the target launches first", () => {
      add("advisor.lead", "queue.worker", "delegates_to"); // lead launches before worker
      const r = add("advisor.lead", "queue.worker", "spawned_by"); // would make worker launch before lead
      expect(!r.ok && r.code).toBe("would_cycle");
      expect(add("queue.worker", "advisor.lead", "spawned_by").ok).toBe(true); // same order as the delegates_to: fine
    });

    it("control: kinds that only record (escalates_to, collaborates_with) may point both ways, as the kernel's own pair does", () => {
      add("advisor.lead", "queue.worker", "delegates_to");
      expect(add("queue.worker", "advisor.lead", "escalates_to").ok).toBe(true);
      expect(add("advisor.lead", "queue.worker", "collaborates_with").ok).toBe(true);
      expect(add("queue.worker", "advisor.lead", "collaborates_with").ok).toBe(true);
    });
  });

  it("audits the add once, with the rig, the seats, the kind, the reason and the operator, and not for a refusal", () => {
    service.add({ rigId: mintRigId(rigId), from: "advisor.lead", to: "queue.worker", kind: "delegates_to", reason: "restore after pi move", operator: "engineer@kernel" });
    add("queue.worker", "queue.worker", "delegates_to");
    const events = auditEvents();
    expect(typeof events[0]?.edgeId).toBe("string");
    expect(events).toEqual([{
      type: "rig.edge_added", rigId, edgeId: events[0]?.edgeId, from: "advisor.lead", to: "queue.worker", kind: "delegates_to",
      reason: "restore after pi move", operator: "engineer@kernel",
    }]);
  });

  describe("what reads edges sees the added one", () => {
    it("stuck-item escalation: the destination's orchestrator is the delegating seat's session once the edge is back", () => {
      const nodes = must(rigRepo.getRig(mintRigId(rigId))).nodes;
      const bind = (logicalId: string, session: string) => db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')").run(`s-${logicalId}`, must(nodes.find((n) => n.logicalId === logicalId)).id, session);
      bind("advisor.lead", "advisor-lead@kernel");
      bind("queue.worker", "queue-worker@kernel");
      expect(new SqliteWaitingRecoveryOwner(db).resolve("queue-worker@kernel")).toBeNull();
      expect(sqliteQueuePorts(db).recoveryOwner.resolve("queue-worker@kernel")).toBeNull();
      add("advisor.lead", "queue.worker", "delegates_to");
      expect(new SqliteWaitingRecoveryOwner(db).resolve("queue-worker@kernel")).toBe("advisor-lead@kernel");
      expect(sqliteQueuePorts(db).recoveryOwner.resolve("queue-worker@kernel")).toBe("advisor-lead@kernel");
    });

    it("chooses the newest parent session and breaks equal timestamps by descending id", () => {
      const nodes = must(rigRepo.getRig(mintRigId(rigId))).nodes;
      const lead = must(nodes.find((node) => node.logicalId === "advisor.lead")).id;
      const worker = must(nodes.find((node) => node.logicalId === "queue.worker")).id;
      const bind = db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'running', ?)");
      bind.run("worker-session", worker, "queue-worker@kernel", "2026-01-01T00:00:00Z");
      bind.run("z-old", lead, "old@kernel", "2025-01-01T00:00:00Z");
      bind.run("a-new", lead, "new-a@kernel", "2026-01-01T00:00:00Z");
      bind.run("z-new", lead, "new-z@kernel", "2026-01-01T00:00:00Z");
      add("advisor.lead", "queue.worker", "delegates_to");
      expect(sqliteQueuePorts(db).recoveryOwner.resolve("queue-worker@kernel")).toBe("new-z@kernel");
    });

    it("recovery owner reads the same transaction and observes rollback", () => {
      const nodes = must(rigRepo.getRig(mintRigId(rigId))).nodes;
      const lead = must(nodes.find((node) => node.logicalId === "advisor.lead")).id;
      const worker = must(nodes.find((node) => node.logicalId === "queue.worker")).id;
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')").run("tx-lead", lead, "advisor-lead@kernel");
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')").run("tx-worker", worker, "queue-worker@kernel");
      const owner = sqliteQueuePorts(db).recoveryOwner;
      expect(sqliteConnectionOf(owner).sharesConnectionWith(db)).toBe(true);
      expect(() => db.transaction(() => {
        db.prepare("INSERT INTO edges (id, rig_id, source_id, target_id, kind) VALUES (?, ?, ?, ?, 'delegates_to')").run("tx-edge", rigId, lead, worker);
        expect(owner.resolve("queue-worker@kernel")).toBe("advisor-lead@kernel");
        throw new Error("rollback control");
      })()).toThrow("rollback control");
      expect(owner.resolve("queue-worker@kernel")).toBeNull();
    });

    it("restore order and the snapshot: the added edge is in the snapshot and makes its source launch first", async () => {
      const second = rigRepo.createRig("order");
      const alpha = rigRepo.addNode(second.id, mintLogicalId("alpha"), { role: "worker", runtime: "claude-code", cwd: WORK_DIR });
      const beta = rigRepo.addNode(second.id, mintLogicalId("beta"), { role: "worker", runtime: "claude-code", cwd: WORK_DIR });
      const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
      const snapshotRepo = new SqliteSnapshotRepository(db);
      const checkpointStore = new SqliteCheckpointStore(db);
      const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
      const tmuxAdapter = mockTmuxAdapter();
      const orchestrator = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
        db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture, checkpointStore,
        nodeLauncher: composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter, db }), tmuxAdapter,
        claudeResume: new ClaudeResumeAdapter(tmuxAdapter), codexResume: new CodexResumeAdapter(tmuxAdapter),
      })).orchestrator;
      const orderOf = async () => {
        const snap = snapshotCapture.captureSnapshot(second.id, "manual");
        const restored = await orchestrator.restore(snap.id);
        return { snap, order: restored.ok ? restored.result.nodes.map((n) => n.logicalId) : [] };
      };
      expect((await orderOf()).order).toEqual(["alpha", "beta"]); // control: alphabetical with no edge
      const added = service.add({ rigId: second.id, from: "beta", to: "alpha", kind: "delegates_to" });
      expect(added.ok).toBe(true);
      const { snap, order } = await orderOf();
      expect(snap.data.edges.map((e) => [e.sourceId, e.targetId, e.kind])).toEqual([[beta.id, alpha.id, "delegates_to"]]);
      expect(order).toEqual(["beta", "alpha"]);
    });
  });

  describe("HTTP", () => {
    function app(rigEdges: Pick<RigEdgeService, "add"> = service) {
      const a: Hono<{ Variables: { rigRepo: RigRepository; eventBus: EventBus; rigRecords: RigRecords; rigEdges: Pick<RigEdgeService, "add"> } }> = new Hono();
      a.use("*", async (c, next) => { c.set("rigRepo", rigRepo); c.set("eventBus", eventBus); c.set("rigRecords", rigRecords); c.set("rigEdges", rigEdges); await next(); });
      a.route("/api/rigs", rigsRoutes);
      return a;
    }
    const post = (body: unknown, headers: Record<string, string> = {}, id = rigId) =>
      app().request(`/api/rigs/${id}/edges`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

    it("POST creates (201), repeats (200), and GET reads back", async () => {
      const body = { from: "advisor.lead", to: "queue.worker", kind: "delegates_to" };
      expect((await post(body)).status).toBe(201);
      expect((await post(body)).status).toBe(200);
      const got = await app().request(`/api/rigs/${rigId}/edges`);
      expect(got.status).toBe(200);
      expect(((await got.json()) as { edges: unknown[] }).edges).toHaveLength(1);
    });

    it("maps refusals to 404 (unknown rig or seat), 409 (cycle), 400 (self, kind)", async () => {
      await post({ from: "advisor.lead", to: "queue.worker", kind: "delegates_to" });
      expect((await post({ from: "a", to: "b", kind: "delegates_to" }, {}, "nope")).status).toBe(404);
      expect((await app().request("/api/rigs/nope/edges")).status).toBe(404);
      expect((await post({ from: "ghost", to: "queue.worker", kind: "delegates_to" })).status).toBe(404);
      expect((await post({ from: "queue.worker", to: "advisor.lead", kind: "delegates_to" })).status).toBe(409);
      expect((await post({ from: "queue.worker", to: "queue.worker", kind: "delegates_to" })).status).toBe(400);
      expect((await post({ from: "advisor.lead", to: "queue.worker", kind: "nope" })).status).toBe(400);
    });

    it("pocg.9.20: POST adds through the injected rigEdges service, never one the route builds from a db handle", async () => {
      const add = vi.fn((input: Parameters<RigEdgeService["add"]>[0]) => service.add(input));
      const res = await app({ add }).request(`/api/rigs/${rigId}/edges`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from: "advisor.lead", to: "queue.worker", kind: "delegates_to" }),
      });
      expect(res.status).toBe(201);
      expect(add).toHaveBeenCalledOnce();
      expect(must(add.mock.calls[0])[0]).toMatchObject({ rigId, from: "advisor.lead", to: "queue.worker", kind: "delegates_to" });
    });

    it("records the actor: the transport identity wins over a body operator, else the body operator", async () => {
      await post({ from: "advisor.lead", to: "queue.worker", kind: "delegates_to", operator: "claimed@kernel" }, { "x-openrig-session": "engineer@kernel" });
      await post({ from: "advisor.lead", to: "operator.agent", kind: "delegates_to", operator: "claimed@kernel" });
      expect(auditEvents().map((e) => e.operator)).toEqual(["engineer@kernel", "claimed@kernel"]);
    });
  });
});

import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { composeRigEdgeService, composeRigLifecycleService } from "../src/adapters/sqlite-lifecycle-b-composition.js";
import { composeRigSpecSourceService } from "../src/adapters/sqlite-rig-source-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
// workspaces-pocg.9 U12a-1a, U12a-2: the RigRecords port and its SQLite adapter. One contract table of rows over the real adapter (the port has no fake
// yet: its only consumers, the lifecycle and the spec-source service, are tested over this adapter), the atomicity rows, the same-connection
// guard rows (the adapter's own, the spec-source service's, and the honest "unavailable" shape where the port is not wired).
import { readFileSync } from "node:fs";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteRigDirectory } from "../src/adapters/sqlite-rig-directory.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import type { RigId } from "../src/domain/rig-id.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { EventBus } from "../src/domain/event-bus.js";
import { sqliteConnectionForEventBus, SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { createApp } from "../src/server.js";
import { nodeSpecSourceFiles } from "../src/adapters/node-guarded-file-reader.js";
import { PERMISSIVE_JUDGE_IO } from "./helpers/spec-source-trust.js";
import { must } from "./helpers/must.js";

const AUDIT = { operator: "op", operatorIdentity: "claimed:v1", authorizedBy: "trusted_spec_root" } as const;
const GUARD_TEXT = "RigSpecSourceService: eventBus must share the rig repository's db handle";
const ADAPTER_TEXT = "SqliteRigRecords: the rig repository must share the adapter's db handle";
const RECORDS_TEXT = "RigSpecSourceService: rigRecords must share the rig repository's db handle";

const opened: Database.Database[] = [];
function fresh() {
  const db = createFullTestDb();
  opened.push(db);
  const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
  return { db, rigRepo, composedRigRepo, records: new SqliteRigRecords(db, composedRigRepo) };
}
afterEach(() => { while (opened.length) must(opened.pop()).close(); });

const eventsOf = (db: Database.Database, type: string) => db.prepare("SELECT payload FROM events WHERE type = ? ORDER BY seq").all(type) as { payload: string }[];
/** Replace the events table by one that refuses every row: the write after the record's change fails, so the change must be rolled back. */
const breakEvents = (db: Database.Database) => {
  db.exec("DROP TABLE events");
  db.exec("CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, rig_id TEXT, node_id TEXT, type TEXT NOT NULL CHECK (type = 'never'), payload TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
};

describe("RigRecords over SQLite: what each method commits", () => {
  it("archiveRig writes the flag and its event together; a second archive writes neither", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("a-rig");
    const first = records.archiveRig(rig.id);
    expect(first.changed).toBe(true);
    expect(first.event).toMatchObject({ type: "rig.archived", rigId: rig.id });
    expect(rigRepo.getRigSummaries({ archivedOnly: true }).map((r) => r.id)).toContain(rig.id);
    expect(records.archiveRig(rig.id)).toEqual({ changed: false, event: null });
    expect(eventsOf(db, "rig.archived")).toHaveLength(1);
  });

  it("unarchiveRig writes the event only when the flag changed", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("b-rig");
    records.archiveRig(rig.id);
    expect(records.unarchiveRig(rig.id)).toMatchObject({ ok: true, changed: true, event: { type: "rig.unarchived", rigId: rig.id } });
    expect(records.unarchiveRig(rig.id)).toEqual({ ok: true, changed: false, event: null });
    expect(eventsOf(db, "rig.unarchived")).toHaveLength(1);
    expect(rigRepo.getRigSummaries({ archivedOnly: true })).toEqual([]);
  });

  it("setSpecSource records the path and an event that carries the audit, and reports what was recorded before", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("c-rig");
    const first = records.setSpecSource(rig.id, "/specs/one.yaml", AUDIT);
    expect(first.from).toBeNull();
    expect(first.event).toMatchObject({ type: "rig.spec_source_changed", rigId: rig.id, from: null, to: "/specs/one.yaml", ...AUDIT });
    expect(rigRepo.getRigSpecSource(rig.id)).toBe("/specs/one.yaml");
    const second = records.setSpecSource(rig.id, "/specs/two.yaml", { ...AUDIT, operator: "other" });
    expect(second.from).toBe("/specs/one.yaml");
    expect(JSON.parse(must(eventsOf(db, "rig.spec_source_changed")[1]).payload)).toMatchObject({ from: "/specs/one.yaml", to: "/specs/two.yaml", operator: "other" });
  });

  it("setSpecSource over the value already recorded changes nothing and writes no event", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("d-rig");
    records.setSpecSource(rig.id, "/specs/one.yaml", AUDIT);
    expect(records.setSpecSource(rig.id, "/specs/one.yaml", AUDIT)).toEqual({ from: "/specs/one.yaml", event: null });
    expect(eventsOf(db, "rig.spec_source_changed")).toHaveLength(1);
  });
});

describe("RigRecords over SQLite: the change and its event are one commit", () => {
  it("archiveRig: an event that cannot be written leaves the rig unarchived", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("e-rig");
    breakEvents(db);
    expect(() => records.archiveRig(rig.id)).toThrow();
    expect(rigRepo.getRigSummaries({ archivedOnly: true })).toEqual([]);
  });

  it("unarchiveRig: an event that cannot be written leaves the rig archived", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("f-rig");
    records.archiveRig(rig.id);
    breakEvents(db);
    expect(() => records.unarchiveRig(rig.id)).toThrow();
    expect(rigRepo.getRigSummaries({ archivedOnly: true }).map((r) => r.id)).toEqual([rig.id]);
  });

  it("setSpecSource: an event that cannot be written leaves the recorded source as it was", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("g-rig");
    breakEvents(db);
    expect(() => records.setSpecSource(rig.id, "/specs/one.yaml", AUDIT)).toThrow();
    expect(rigRepo.getRigSpecSource(rig.id)).toBeNull();
  });
});

describe("RigRecords over SQLite: deleteRig", () => {
  it("removes the rig and stores rig.deleted when changes > 0, and returns the stored event", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("j-rig");
    const committed = records.deleteRig(rig.id);
    expect(committed.changed).toBe(true);
    expect(committed.event).toMatchObject({ type: "rig.deleted", rigId: rig.id });
    expect(rigRepo.getRig(rig.id)).toBeNull();
    const stored = db.prepare("SELECT seq, type FROM events WHERE type = 'rig.deleted'").all() as { seq: number; type: string }[];
    expect(stored.map((row) => row.seq)).toEqual([committed.event?.seq]);
    expect(records.deleteRig(rig.id)).toEqual({ changed: false, event: null });
    expect(eventsOf(db, "rig.deleted")).toHaveLength(1);
  });

  it("an event that cannot be written leaves the rig in place", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("k-rig");
    breakEvents(db);
    expect(() => records.deleteRig(rig.id)).toThrow();
    expect(rigRepo.getRig(rig.id)).not.toBeNull();
  });

  it("a delete that fails after the event was stored takes the event back with it", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("l-rig");
    db.exec("CREATE TRIGGER refuse_rig_delete BEFORE DELETE ON rigs BEGIN SELECT RAISE(ABORT, 'refused'); END");
    expect(() => records.deleteRig(rig.id)).toThrow(/refused/);
    expect(rigRepo.getRig(rig.id)).not.toBeNull();
    expect(eventsOf(db, "rig.deleted")).toEqual([]);
  });
});

const seat = (rigRepo: RigRepository, rigId: RigId, logicalId: string, podId?: string) =>
  rigRepo.addNode(rigId, mintLogicalId(logicalId), { role: "worker", runtime: "codex", cwd: "/tmp", ...(podId ? { podId } : {}) });
const orderOf = (db: Database.Database) => (db.prepare("SELECT type FROM events ORDER BY seq").all() as { type: string }[]).map((row) => row.type);

describe("RigRecords over SQLite: addEdge (U12a-2)", () => {
  it("stores the edge and rig.edge_added together and returns both", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("e1-rig");
    const a = seat(rigRepo, rig.id, "a.lead");
    const b = seat(rigRepo, rig.id, "b.worker");
    const done = records.addEdge(rig.id, { sourceId: a.id, targetId: b.id, kind: "delegates_to", from: "a.lead", to: "b.worker", reason: "why", operator: "op@r" });
    expect(must(rigRepo.getRig(rig.id)).edges.map((edge) => [edge.id, edge.sourceId, edge.targetId, edge.kind])).toEqual([[done.edgeId, a.id, b.id, "delegates_to"]]);
    expect(done.event).toMatchObject({ type: "rig.edge_added", rigId: rig.id, edgeId: done.edgeId, from: "a.lead", to: "b.worker", kind: "delegates_to", reason: "why", operator: "op@r" });
    expect(eventsOf(db, "rig.edge_added")).toHaveLength(1);
  });

  it("an event that cannot be written leaves no edge", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("e2-rig");
    const a = seat(rigRepo, rig.id, "a.lead");
    const b = seat(rigRepo, rig.id, "b.worker");
    breakEvents(db);
    expect(() => records.addEdge(rig.id, { sourceId: a.id, targetId: b.id, kind: "delegates_to", from: "a.lead", to: "b.worker", reason: null, operator: null })).toThrow();
    expect(must(rigRepo.getRig(rig.id)).edges).toEqual([]);
  });
});

describe("RigRecords over SQLite: removeNode (U12a-2)", () => {
  it("a roster write that fails after the detach and node.removed events and the delete takes every one of them, and the delete, back", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("n5-rig");
    const one = seat(rigRepo, rig.id, "one.seat");
    db.exec("CREATE TRIGGER refuse_roster BEFORE INSERT ON events WHEN NEW.type = 'topology.roster_recorded' BEGIN SELECT RAISE(ABORT, 'roster refused'); END");
    expect(() => records.removeNode(rig.id, one.id, ["s@n5-rig"])).toThrow(/roster refused/);
    expect(must(rigRepo.getRig(rig.id)).nodes).toHaveLength(1);
    expect(orderOf(db), "no session.detached and no node.removed survive the failed roster write").toEqual([]);
  });

  it("stores each session.detached, then node.removed, deletes the node, then names the seats that remain; the events come back in storage order", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("n1-rig");
    const keep = seat(rigRepo, rig.id, "keep.one");
    const gone = seat(rigRepo, rig.id, "gone.two");
    const events = records.removeNode(rig.id, gone.id, ["newest@n1-rig", "older@n1-rig"]);
    expect(events.map((event) => event.type)).toEqual(["session.detached", "session.detached", "node.removed", "topology.roster_recorded"]);
    expect(events.map((event) => ("sessionName" in event ? event.sessionName : null))).toEqual(["newest@n1-rig", "older@n1-rig", null, null]);
    expect(events.map((event) => event.seq)).toEqual([...events.map((event) => event.seq)].sort((x, y) => x - y));
    expect(events[3]).toMatchObject({ type: "topology.roster_recorded", intendedNodeIds: [keep.id], source: "materialized_topology" });
    expect(must(rigRepo.getRig(rig.id)).nodes.map((node) => node.id)).toEqual([keep.id]);
    expect(orderOf(db)).toEqual(events.map((event) => event.type));
  });

  it("with no session to detach it stores node.removed and the roster only", () => {
    const { rigRepo, records } = fresh();
    const rig = rigRepo.createRig("n2-rig");
    const only = seat(rigRepo, rig.id, "only.one");
    expect(records.removeNode(rig.id, only.id, []).map((event) => event.type)).toEqual(["node.removed", "topology.roster_recorded"]);
    expect(must(rigRepo.getRig(rig.id)).nodes).toEqual([]);
  });

  // workspaces-2kk9 U1 (verify-qa F1): the node row is deleted before node.removed is published, so the event carries the seat's cwd for the
  // worktree sweep; the stored payload has it too. A seat with no cwd gets no cwd key.
  it("node.removed carries the removed seat's cwd, stored and published; none when the seat had none", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("n4-rig");
    const withCwd = rigRepo.addNode(rig.id, mintLogicalId("dev.cwd"), { cwd: "/q/.workspaces/dev-cwd" });
    const without = rigRepo.addNode(rig.id, mintLogicalId("dev.none"), {});
    const removed = records.removeNode(rig.id, withCwd.id, []).find((event) => event.type === "node.removed");
    expect(removed).toMatchObject({ type: "node.removed", nodeId: withCwd.id, cwd: "/q/.workspaces/dev-cwd" });
    const bare = records.removeNode(rig.id, without.id, []).find((event) => event.type === "node.removed");
    expect(bare && "cwd" in bare).toBe(false);
    const stored = db.prepare("SELECT payload FROM events WHERE type = 'node.removed' ORDER BY seq").all() as { payload: string }[];
    expect(stored.map((row) => (JSON.parse(row.payload) as { cwd?: string }).cwd)).toEqual(["/q/.workspaces/dev-cwd", undefined]);
  });

  it("an event that cannot be written leaves the node in place", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("n3-rig");
    const one = seat(rigRepo, rig.id, "one.seat");
    breakEvents(db);
    expect(() => records.removeNode(rig.id, one.id, ["s@n3-rig"])).toThrow();
    expect(must(rigRepo.getRig(rig.id)).nodes).toHaveLength(1);
  });

  it("a delete that fails after the events were stored takes every one of them back", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("n4-rig");
    const one = seat(rigRepo, rig.id, "one.seat");
    db.exec("CREATE TRIGGER refuse_node_delete BEFORE DELETE ON nodes BEGIN SELECT RAISE(ABORT, 'refused'); END");
    expect(() => records.removeNode(rig.id, one.id, ["s@n4-rig"])).toThrow(/refused/);
    expect(must(rigRepo.getRig(rig.id)).nodes).toHaveLength(1);
    expect(orderOf(db)).toEqual([]);
  });
});

describe("RigRecords over SQLite: deletePod (U12a-2)", () => {
  it("removes the pod and stores pod.deleted when changes > 0, and its seat keeps its row unpodded", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("p1-rig");
    const pod = new SqlitePodRepository(db).createPod(rig.id, "dev", "Dev");
    const member = seat(rigRepo, rig.id, "dev.impl", pod.id);
    const committed = records.deletePod(rig.id, pod.id);
    expect(committed.changed).toBe(true);
    expect(committed.event).toMatchObject({ type: "pod.deleted", rigId: rig.id, podId: pod.id });
    expect(new SqlitePodRepository(db).getPodsForRig(rig.id)).toEqual([]);
    expect(must(rigRepo.getRig(rig.id)).nodes.map((node) => [node.id, node.podId])).toEqual([[member.id, null]]);
    expect(orderOf(db)).toEqual(["pod.deleted"]);
    expect(records.deletePod(rig.id, pod.id)).toEqual({ changed: false, event: null });
    expect(eventsOf(db, "pod.deleted")).toHaveLength(1);
  });

  it("an event that cannot be written leaves the pod in place", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("p2-rig");
    const pod = new SqlitePodRepository(db).createPod(rig.id, "dev", "Dev");
    breakEvents(db);
    expect(() => records.deletePod(rig.id, pod.id)).toThrow();
    expect(new SqlitePodRepository(db).getPodsForRig(rig.id)).toHaveLength(1);
  });

  it("a delete that fails after the event was stored takes the event back with it", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("p3-rig");
    const pod = new SqlitePodRepository(db).createPod(rig.id, "dev", "Dev");
    db.exec("CREATE TRIGGER refuse_pod_delete BEFORE DELETE ON pods BEGIN SELECT RAISE(ABORT, 'refused'); END");
    expect(() => records.deletePod(rig.id, pod.id)).toThrow(/refused/);
    expect(new SqlitePodRepository(db).getPodsForRig(rig.id)).toHaveLength(1);
    expect(eventsOf(db, "pod.deleted")).toEqual([]);
  });
});

describe("RigEdgeService: the same-connection guard on rigRecords, and the route takes the composition root's service (U12a-2, pocg.9.20)", () => {
  it("refuses a rigRecords that writes on another connection, and accepts its own", () => {
    const one = fresh();
    const other = fresh();
    const bus = new EventBus(new SqliteRigEventLog(one.db));
    const build = (rigRecords: SqliteRigRecords) => () => composeRigEdgeService({ db: one.db, rigRepo: one.rigRepo, eventBus: bus, rigRecords });
    expect(build(other.records)).toThrow("RigEdgeService: rigRecords must share the same db handle");
    expect(build(one.records)).not.toThrow();
  });

  // pocg.9.20 (CoS 2026-11-30 07:27Z: required, no 503 fallback): the route no longer builds the service from its own rigRecords, so an app
  // whose route-level rigRecords is unset still adds through AppDeps.rigEdges. This row replaced "answers 503 and adds nothing".
  it("POST /api/rigs/:id/edges adds through AppDeps.rigEdges even where the route's rigRecords is unset, and GET lists it", async () => {
    const db = createFullTestDb();
    opened.push(db);
    const setup = createTestApp(db, { appDeps: { rigRecords: undefined } });
    const rig = setup.rigRepo.createRig("q-rig");
    seat(setup.rigRepo, rig.id, "a.lead");
    seat(setup.rigRepo, rig.id, "b.worker");
    const post = await setup.app.request(`/api/rigs/${rig.id}/edges`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from: "a.lead", to: "b.worker", kind: "delegates_to" }) });
    expect(post.status).toBe(201);
    expect(must(setup.rigRepo.getRig(rig.id)).edges).toHaveLength(1);
    const listed = await setup.app.request(`/api/rigs/${rig.id}/edges`);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({ edges: [{ kind: "delegates_to" }] });
  });
});

describe("shrinkPod tells subscribers of the committed pod.deleted (U12a-2)", () => {
  it("one pod.deleted notification, with the stored sequence, after the pod is gone", async () => {
    const { db, rigRepo, composedRigRepo, records } = fresh();
    const bus = new EventBus(new SqliteRigEventLog(db));
    const lifecycle = composeRigLifecycleService(composedRigRepo, { sessionRecords: new SqliteSessionRecords(db),
      host: fixedHostEnvironment(), db, rigRecords: records, rigDirectory: new SqliteRigDirectory(db), eventBus: bus,
      discoveryRepo: new SqliteDiscoveryRepository(db), queueRepo: composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock }),
    });
    const rig = rigRepo.createRig("s-rig");
    const pod = new SqlitePodRepository(db).createPod(rig.id, "crew", "Crew");
    const heard: { type: string; seq: number; podGone: boolean }[] = [];
    bus.subscribe((event) => { if (event.type === "pod.deleted") heard.push({ type: event.type, seq: event.seq, podGone: new SqlitePodRepository(db).getPodsForRig(rig.id).length === 0 }); });
    const result = await lifecycle.shrinkPod(rig.id, pod.id);
    expect(result.ok && result.status, JSON.stringify(result)).toBe("ok");
    const stored = eventsOf(db, "pod.deleted");
    expect(stored).toHaveLength(1);
    const storedSeq = (db.prepare("SELECT seq FROM events WHERE type = 'pod.deleted'").get() as { seq: number }).seq;
    expect(heard).toEqual([{ type: "pod.deleted", seq: storedSeq, podGone: true }]);
  });
});

describe("removeNode tells subscribers of every committed event, in storage order (U12a-2)", () => {
  it("one notification per stored event (session.detached, node.removed, roster), each with its stored sequence, after the node is gone", async () => {
    const { db, rigRepo, composedRigRepo, records } = fresh();
    const bus = new EventBus(new SqliteRigEventLog(db));
    const lifecycle = composeRigLifecycleService(composedRigRepo, { sessionRecords: new SqliteSessionRecords(db),
      host: fixedHostEnvironment(), db, rigRecords: records, rigDirectory: new SqliteRigDirectory(db), eventBus: bus,
      discoveryRepo: new SqliteDiscoveryRepository(db), queueRepo: composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock }),
    });
    const rig = rigRepo.createRig("r-rig");
    seat(rigRepo, rig.id, "keep.one");
    const gone = seat(rigRepo, rig.id, "gone.two");
    const heard: { type: string; seq: number; nodeGone: boolean }[] = [];
    bus.subscribe((event) => {
      if (event.type === "node.removed" || event.type === "topology.roster_recorded" || event.type === "session.detached") {
        heard.push({ type: event.type, seq: event.seq, nodeGone: must(rigRepo.getRig(rig.id)).nodes.every((node) => node.id !== gone.id) });
      }
    });
    const result = await lifecycle.removeNode(rig.id, gone.id);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const stored = db.prepare("SELECT seq, type FROM events ORDER BY seq").all() as { seq: number; type: string }[];
    expect(stored.map((row) => row.type)).toContain("node.removed");
    expect(heard, "exactly the stored events, in order, each seen once").toEqual(stored.map((row) => ({ type: row.type, seq: row.seq, nodeGone: true })));
  });
});

describe("createApp: the same-connection guard on rigRecords (U12a-2, verify-screen2)", () => {
  it("refuses a rigRecords that writes on another connection than the rig repository, accepts its own, and accepts none (a partial composition)", () => {
    const own = createFullTestDb();
    const other = fresh();
    opened.push(own);
    const setup = createTestApp(own);
    expect(() => createApp({ ...setup.appDependencies, rigRecords: other.records })).toThrow("createApp: rigRecords must share the same db handle");
    expect(() => createApp({ ...setup.appDependencies })).not.toThrow();
    expect(() => createApp({ ...setup.appDependencies, rigRecords: undefined })).not.toThrow();
  });
});

describe("RigLifecycleService: the same-connection guard on rigRecords", () => {
  it("refuses a rigRecords that writes on another connection, and accepts its own", () => {
    const one = fresh();
    const other = fresh();
    const bus = new EventBus(new SqliteRigEventLog(one.db));
    const build = (rigRecords: SqliteRigRecords) => () => composeRigLifecycleService(one.composedRigRepo, { sessionRecords: new SqliteSessionRecords(one.db),
      host: fixedHostEnvironment(), db: one.db, rigRecords, rigDirectory: new SqliteRigDirectory(one.db), eventBus: bus,
      discoveryRepo: new SqliteDiscoveryRepository(one.db), queueRepo: composeQueueRepository(one.db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock }),
    });
    expect(build(other.records)).toThrow("RigLifecycleService: rigRecords must share the same db handle");
    expect(build(one.records)).not.toThrow();
  });

  it("lifecycle operations read the exact repository paired with the checked connection", async () => {
    const one = fresh();
    const otherOnSameDb = composeRigRepository(one.db);
    const rig = one.rigRepo.createRig("paired-lifecycle");
    const pairedRead = vi.spyOn(one.rigRepo, "getRig");
    const otherRead = vi.spyOn(otherOnSameDb.repository, "getRig");
    const bus = new EventBus(new SqliteRigEventLog(one.db));
    const lifecycle = composeRigLifecycleService(one.composedRigRepo, { sessionRecords: new SqliteSessionRecords(one.db),
      host: fixedHostEnvironment(), db: one.db, rigRecords: one.records, rigDirectory: new SqliteRigDirectory(one.db), eventBus: bus,
      discoveryRepo: new SqliteDiscoveryRepository(one.db), queueRepo: composeQueueRepository(one.db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock }),
    });
    const result = await lifecycle.releaseRig(rig.id);
    expect(result.ok).toBe(true);
    expect(pairedRead).toHaveBeenCalledWith(rig.id);
    expect(otherRead).not.toHaveBeenCalled();
  });
});

describe("the delete path where the port is not wired, and the services' own guards", () => {
  it("DELETE /api/rigs/:id answers 503 and deletes nothing", async () => {
    const db = createFullTestDb();
    opened.push(db);
    const setup = createTestApp(db, { appDeps: { rigRecords: undefined } });
    const rig = setup.rigRepo.createRig("m-rig");
    const res = await setup.app.request(`/api/rigs/${rig.id}`, { method: "DELETE" });
    expect(res.status).toBe(503);
    expect(setup.rigRepo.getRig(rig.id)).not.toBeNull();
  });
});

describe("RigRecords: the same-connection guards survive", () => {
  it("the adapter refuses a repository on another connection, naming the repository, not the bus", () => {
    const one = fresh();
    const other = fresh();
    expect(() => new SqliteRigRecords(one.db, other.composedRigRepo)).toThrow(ADAPTER_TEXT);
  });

  it("spec source reads the exact paired repository on a shared database", () => {
    const one = fresh();
    const rig = one.rigRepo.createRig("paired-repository");
    const getRig = vi.spyOn(one.rigRepo, "getRig");
    const source = composeRigSpecSourceService(one.composedRigRepo, {
      rigRecords: one.records,
      eventBus: new EventBus(new SqliteRigEventLog(one.db)),
      trust: { files: nodeSpecSourceFiles, roots: () => [], io: PERMISSIVE_JUDGE_IO },
    });
    expect(source.show(rig.id).ok).toBe(true);
    expect(getRig).toHaveBeenCalledWith(rig.id);
  });

  it("rig records writes through the exact paired repository on a shared database", () => {
    const one = fresh();
    const rig = one.rigRepo.createRig("paired-repository");
    const archiveRig = vi.spyOn(one.rigRepo, "archiveRig");
    one.records.archiveRig(rig.id);
    expect(archiveRig).toHaveBeenCalledWith(rig.id);
  });

  it("sharesConnectionWith is true for its own connection and false for any other", () => {
    const one = fresh();
    const other = fresh();
    expect(one.records.sharesConnectionWith(one.db)).toBe(true);
    expect(one.records.sharesConnectionWith(other.db)).toBe(false);
  });

  const service = (rig: ReturnType<typeof composeRigRepository>, rigRecords: SqliteRigRecords | undefined, db: Database.Database) => composeRigSpecSourceService(rig, {
    rigRecords, eventBus: new EventBus(new SqliteRigEventLog(db)),
    trust: { files: nodeSpecSourceFiles, roots: () => [], io: PERMISSIVE_JUDGE_IO },
  });

  it("the spec-source service refuses a rigRecords that writes on another connection than its repository, naming the records", () => {
    const one = fresh();
    const other = fresh();
    expect(() => service(one.composedRigRepo, other.records, one.db)).toThrow(RECORDS_TEXT);
    expect(() => service(one.composedRigRepo, one.records, one.db)).not.toThrow();
  });

  it("the spec-source service refuses an event bus on another connection than its repository, in the same words", () => {
    const one = fresh();
    const other = fresh();
    const onOther = (rig: ReturnType<typeof composeRigRepository>, rigRecords: SqliteRigRecords) => composeRigSpecSourceService(rig, {
      rigRecords, eventBus: new EventBus(new SqliteRigEventLog(other.db)),
      trust: { files: nodeSpecSourceFiles, roots: () => [], io: PERMISSIVE_JUDGE_IO },
    });
    expect(() => onOther(one.composedRigRepo, one.records)).toThrow(GUARD_TEXT);
  });

  it("sqliteConnectionForEventBus reports whether its bus reads on a given connection", () => {
    const one = fresh();
    const other = fresh();
    const conn = sqliteConnectionForEventBus(new EventBus(new SqliteRigEventLog(one.db)));
    expect(conn.sharesConnectionWith(one.db)).toBe(true);
    expect(conn.sharesConnectionWith(other.db)).toBe(false);
  });

  it("where the port is not wired, set answers rig_records_unavailable and records nothing", () => {
    const { db, rigRepo, composedRigRepo } = fresh();
    const rig = rigRepo.createRig("h-rig");
    const result = service(composedRigRepo, undefined, db).set({ rigId: rig.id, path: "/specs/one.yaml", operator: "op", operatorIdentity: "claimed:v1", authorizedBy: "trusted_spec_root" });
    expect(result).toMatchObject({ ok: false, code: "rig_records_unavailable" });
    expect(rigRepo.getRigSpecSource(rig.id)).toBeNull();
  });
});

describe("the archive routes where the port is not wired", () => {
  it.each(["archive", "unarchive"] as const)("POST /api/rigs/:id/%s answers 503 and changes nothing", async (verb) => {
    const db = createFullTestDb();
    opened.push(db);
    const setup = createTestApp(db, { appDeps: { rigRecords: undefined } });
    const rig = setup.rigRepo.createRig("i-rig");
    if (verb === "unarchive") setup.rigRepo.archiveRig(rig.id);
    const res = await setup.app.request(`/api/rigs/${rig.id}/${verb}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(res.status).toBe(503);
    expect(setup.rigRepo.getRigSummaries({ archivedOnly: true }).length).toBe(verb === "unarchive" ? 1 : 0);
  });
});

describe("spec source route composition", () => {
  it("the real app injects the service that reads its paired repository", async () => {
    const db = createFullTestDb();
    opened.push(db);
    const setup = createTestApp(db, { appDeps: { mcpTrust: { io: PERMISSIVE_JUDGE_IO, exactDepthRoot: () => "/specs" } } });
    const rig = setup.rigRepo.createRig("source-route");
    const getRig = vi.spyOn(setup.rigRepo, "getRig");
    const response = await setup.app.request(`/api/rigs/${rig.id}/spec-source`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, rigId: rig.id });
    expect(getRig).toHaveBeenCalledWith(rig.id);
  });

  it("the real app refuses source reads when path trust is unconfigured", async () => {
    const db = createFullTestDb();
    opened.push(db);
    const setup = createTestApp(db, { appDeps: { mcpTrust: undefined } });
    const rig = setup.rigRepo.createRig("source-route");
    const response = await setup.app.request(`/api/rigs/${rig.id}/spec-source`);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false, code: "path_trust_unconfigured" });
  });
});

describe("the composition root wires the port (the optional dep must not silently be absent in production)", () => {
  const startup = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
  it("startup builds the adapter over the repository's connection, and hands it to the app", () => {
    expect(startup).toMatch(/new SqliteRigRecords\(db, composedRigRepo\)/);
    expect(startup).toMatch(/deps\.rigRecords = rigRecords;/);
  });
  it("no domain file builds the adapter (positive control: startup and the test helper do)", () => {
    const domainSources = ["rig-records", "rig-record-lifecycle", "rig-spec-source-service", "rig-lifecycle-service", "rig-teardown"]
      .map((name) => readFileSync(new URL(`../src/domain/${name}.ts`, import.meta.url), "utf8"));
    expect(domainSources.filter((text) => /from "[^"]*sqlite-rig-records[^"]*"/.test(text))).toEqual([]);
    expect(readFileSync(new URL("./helpers/test-app.ts", import.meta.url), "utf8")).toMatch(/new SqliteRigRecords\(/);
  });
});

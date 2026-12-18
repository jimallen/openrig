import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { seatAttachCommand } from "../src/adapters/tmux-server.js";
import { composeNodeLauncher, composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { testContextUsageStore } from "./helpers/context-usage-store.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { timeTextOf, parseInstant } from "../src/domain/time-values.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
// workspaces-pocg.9 U12d-3a: the SeatInventory service over the SeatInventoryFacts port and its SQLite adapter, and SeatReader.identityOfAllRigs.
// Rows: the adapter's scopes and orders; one consistent read (a commit by another connection mid-read is not seen); the three reads of a rig agree;
// the identity read the inventory takes from SeatReader (per rig and for every rig); and the census that no database handle and no old function
// name survives in the inventory's source.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteSeatInventoryFacts, sqliteConnectionForSeatInventory } from "../src/adapters/sqlite-seat-inventory-facts.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SeatInventoryService } from "../src/domain/node-inventory.js";
import { podRigInstantiatorOverSqlite } from "./helpers/pod-instantiator.js";
import { composeWorkflowProjector, composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { SqliteWorkflowRigDirectory } from "../src/adapters/sqlite-workflow-rig-directory.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY } from "../src/domain/workspace-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { SqliteWorkflowStepTrails } from "../src/adapters/sqlite-workflow-step-trails.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { specSourceTrustOf } from "../src/domain/recorded-spec-source-judge.js";
import { nodeGuardedReadOps, nodeSpecSourceFiles } from "../src/adapters/node-guarded-file-reader.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { lexicalAgentFs } from "./helpers/lexical-agent-fs.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { fixedHostEnvironment, testSharedDocsRigsRoot } from "./helpers/host-environment.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SeededSeatIdentityStore } from "./helpers/seeded-seat-identity-store.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { createFullTestDb, migrationsForFullTestDb, mockTmuxAdapter } from "./helpers/test-app.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

const opened: Database.Database[] = [];
function fresh() {
  const db = createFullTestDb();
  opened.push(db);
  return { db, rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), registry: new SessionRegistry(new SqliteSessionRecords(db)), facts: new SqliteSeatInventoryFacts(db, new SqliteSeatReader(db)), inventory: inventoryOver(db) };
}
afterEach(() => { while (opened.length) must(opened.pop()).close(); vi.restoreAllMocks(); });

const seat = (rigRepo: RigRepository, rigId: ReturnType<RigRepository["createRig"]>["id"], logical: string) =>
  rigRepo.addNode(rigId, mintLogicalId(logical), { role: "worker", runtime: "codex", cwd: "/tmp" });

describe("seat inventory consumes binding values", () => {
  it("projects a value supplied by a facts fake without database-row translation", () => {
    const { rigRepo, facts } = fresh();
    const rig = rigRepo.createRig("binding-fake");
    const node = seat(rigRepo, rig.id, "dev.one");
    const binding = { id: "binding", nodeId: node.id, attachmentType: "hc" as const, tmuxSession: null, tmuxWindow: null, tmuxPane: null, terminalAddress: "t7", externalSessionName: null, updatedAt: timeTextOf("today") };
    vi.spyOn(facts, "binding").mockReturnValue(binding);
    const inventory = new SeatInventoryService({ attachCommand: seatAttachCommand, facts });
    expect(inventory.detail(rig.id, mintLogicalId("dev.one"))?.binding).toEqual(binding);
  });
});

describe("SeatInventoryFacts over SQLite: scopes and orders", () => {
  it("seatRows covers one rig, a set of rigs, or every rig, each seat once, grouped by rig in creation order", () => {
    const { rigRepo, facts } = fresh();
    const a = rigRepo.createRig("sf-a");
    const b = rigRepo.createRig("sf-b");
    const c = rigRepo.createRig("sf-c");
    seat(rigRepo, a.id, "dev.one"); seat(rigRepo, a.id, "dev.two"); seat(rigRepo, b.id, "dev.three"); seat(rigRepo, c.id, "dev.four");
    expect(facts.seatRows({ rig: a.id }).map((r) => r.logicalId)).toEqual(["dev.one", "dev.two"]);
    const chosen = facts.seatRows({ rigs: [a.id, c.id] });
    expect(chosen).toHaveLength(3);
    expect(chosen.filter((r) => r.rigId === a.id).map((r) => r.logicalId)).toEqual(["dev.one", "dev.two"]);
    expect(chosen.map((r) => r.rigId)).toEqual([...chosen.map((r) => r.rigId)].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));
    expect(chosen.some((r) => r.rigId === b.id)).toBe(false);
    const all = facts.seatRows("all");
    expect(all.map((r) => r.logicalId).sort()).toEqual(["dev.four", "dev.one", "dev.three", "dev.two"]);
    expect(all.map((r) => r.rigId)).toEqual([...all.map((r) => r.rigId)].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));
    expect(facts.seatRows({ rig: mintRigId("nobody") })).toEqual([]);
  });

  it("restoreEvents are only the restore receipts, reconciliations and attempt starts, oldest first; a rig scope narrows them", () => {
    const { db, rigRepo, facts } = fresh();
    const a = rigRepo.createRig("re-a");
    const b = rigRepo.createRig("re-b");
    const put = (rig: string, type: string, node: string | null) => db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, ?, '{}', datetime('now'))").run(rig, node, type);
    put(a.id, "restore.started", null); put(b.id, "restore.started", null); put(a.id, "restore.completed", null); put(a.id, "node.held", "n1"); put(b.id, "restore.completed", null);
    const fleet = facts.restoreEvents();
    expect(fleet.map((e) => e.type)).toEqual(["restore.started", "restore.started", "restore.completed", "restore.completed"]);
    expect(fleet.map((e) => e.seq)).toEqual([...fleet.map((e) => e.seq)].sort((x, y) => x - y));
    expect(facts.restoreEvents(a.id).map((e) => [e.rigId, e.type])).toEqual([[a.id, "restore.started"], [a.id, "restore.completed"]]);
  });

  // kox5 F1 re-review (CoS 04:13Z): rig ps --nodes shows a seat's last in-place restart, failed with its cause.
  it("restartResults are the in-place restart results, oldest first; a rig scope narrows them", () => {
    const { db, rigRepo, facts } = fresh();
    const a = rigRepo.createRig("rr-a");
    const b = rigRepo.createRig("rr-b");
    const na = seat(rigRepo, a.id, "dev.one"), nb = seat(rigRepo, b.id, "dev.two");
    const put = (rig: string, node: string, type: string, payload: string) => db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, ?, ?, datetime('now'))").run(rig, node, type, payload);
    put(a.id, na.id, "seat.restart_in_place_finished", '{"n":1}'); put(a.id, na.id, "seat.restart_in_place_started", '{"n":2}');
    put(b.id, nb.id, "seat.restart_in_place_finished", '{"n":3}'); put(a.id, na.id, "seat.restart_in_place_finished", '{"n":4}');
    put(a.id, na.id, "node.held", '{"n":5}');
    expect(facts.restartResults().map((e) => [e.nodeId, e.payload])).toEqual([[na.id, '{"n":1}'], [nb.id, '{"n":3}'], [na.id, '{"n":4}']]);
    expect(facts.restartResults(a.id).map((e) => e.payload)).toEqual(['{"n":1}', '{"n":4}']);
  });

  it("an inventory entry carries the seat's newest restart result with its cause, on the rig and the fleet paths", () => {
    const { db, rigRepo, inventory } = fresh();
    const rig = rigRepo.createRig("rr-inv");
    const failed = seat(rigRepo, rig.id, "dev.failed"), ok = seat(rigRepo, rig.id, "dev.ok"), damaged = seat(rigRepo, rig.id, "dev.damaged");
    seat(rigRepo, rig.id, "dev.never");
    const stale = seat(rigRepo, rig.id, "dev.stale");
    const put = (node: string, payload: string) => db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, 'seat.restart_in_place_finished', ?, datetime('now'))").run(rig.id, node, payload);
    put(failed.id, JSON.stringify({ outcome: "restarted_account_unverified", finishedAt: "2026-12-03T05:00:00Z", cause: null, causeDetail: null }));
    put(failed.id, JSON.stringify({ outcome: "incomplete", finishedAt: "2026-12-03T06:00:00Z", cause: "app_server_failed",
      causeDetail: "the seat's Codex app-server did not start (its log: /s/run/app-server.log)" }));
    put(ok.id, JSON.stringify({ outcome: "restarted_account_unverified", finishedAt: "2026-12-03T06:01:00Z" }));
    // a damaged newest result leaves the seat with none, never the older one shown as its last
    put(damaged.id, JSON.stringify({ outcome: "incomplete", finishedAt: "2026-12-03T04:00:00Z", cause: "cwd_failed", causeDetail: "older" }));
    put(damaged.id, "{not json");
    // kox5 F1 round 3: an earlier record this restart could not clear makes its cause unknown, carried with the reason.
    const unknown = "the cause is unknown: an earlier restart's record /s/run/restart-cause could not be cleared (EACCES)";
    put(stale.id, JSON.stringify({ outcome: "incomplete", finishedAt: "2026-12-03T06:02:00Z", cause: "unknown", causeDetail: unknown }));
    const expected = {
      "dev.stale": { outcome: "incomplete", finishedAt: "2026-12-03T06:02:00Z", cause: "unknown", causeDetail: unknown },
      "dev.failed": { outcome: "incomplete", finishedAt: "2026-12-03T06:00:00Z", cause: "app_server_failed",
        causeDetail: "the seat's Codex app-server did not start (its log: /s/run/app-server.log)" },
      "dev.ok": { outcome: "restarted_account_unverified", finishedAt: "2026-12-03T06:01:00Z", cause: null, causeDetail: null },
      "dev.damaged": null,
      "dev.never": null,
    };
    const byId = (entries: { logicalId: string; lastRestart?: unknown }[]) => Object.fromEntries(entries.map((e) => [e.logicalId, e.lastRestart ?? null]));
    expect(byId(inventory.ofRig(rig.id))).toEqual(expected);
    expect(byId(inventory.ofAllRigs().get(rig.id) ?? [])).toEqual(expected);
  });

  it("the held event, the later receipts and the startup failure are the newest of their kind for the seat", () => {
    const { db, rigRepo, facts } = fresh();
    const rig = rigRepo.createRig("he-rig");
    const n = seat(rigRepo, rig.id, "dev.held");
    const put = (type: string, payload: string) => db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, ?, ?, datetime('now'))").run(rig.id, type === "restore.completed" ? null : n.id, type, payload);
    put("node.held", '{"reason":"first"}'); put("node.held", '{"reason":"second"}'); put("node.startup_failed", '{"error":"boom-1"}'); put("node.startup_failed", '{"error":"boom-2"}');
    put("restore.completed", '{"after":1}');
    const held = must(facts.latestHeldEvent(n.id));
    expect(JSON.parse(held.payload)).toEqual({ reason: "second" });
    expect(facts.restoreReceiptsAfter(rig.id, held.seq).map((p): unknown => JSON.parse(p))).toEqual([{ after: 1 }]);
    expect(facts.restoreReceiptsAfter(rig.id, held.seq + 1000)).toEqual([]);
    expect(JSON.parse(must(facts.latestStartupFailure(rig.id, n.id)))).toEqual({ error: "boom-2" });
    expect(facts.latestHeldEvent(mintNodeId("nobody"))).toBeNull();
    expect(facts.latestStartupFailure(rig.id, mintNodeId("nobody"))).toBeNull();
  });

  it("nodeIdOf and nodeIdsOfRig name the rig's own seats only", () => {
    const { rigRepo, facts } = fresh();
    const a = rigRepo.createRig("ni-a");
    const b = rigRepo.createRig("ni-b");
    const one = seat(rigRepo, a.id, "dev.one");
    seat(rigRepo, b.id, "dev.one");
    expect(facts.nodeIdOf(a.id, mintLogicalId("dev.one"))).toBe(one.id);
    expect(facts.nodeIdOf(a.id, mintLogicalId("dev.nobody"))).toBeNull();
    expect([...facts.nodeIdsOfRig(a.id).entries()]).toEqual([["dev.one", one.id]]);
  });

  it("the stored workspace block comes back as text, per rig and for every rig; a rig without one is absent", () => {
    // The shared test database omits the workspace column (a declared exclusion); this row needs the production schema.
    const db = createDb();
    opened.push(db);
    migrate(db, ALL_MIGRATIONS);
    const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
    const facts = new SqliteSeatInventoryFacts(db, new SqliteSeatReader(db));
    const a = rigRepo.createRig("ws-a");
    const b = rigRepo.createRig("ws-b");
    db.prepare("UPDATE rigs SET workspace_json = ? WHERE id = ?").run('{"kind":"x"}', a.id);
    expect(facts.workspaceJson(a.id)).toBe('{"kind":"x"}');
    expect(facts.workspaceJson(b.id)).toBeNull();
    expect([...facts.workspaceJsonOfAllRigs().entries()]).toEqual([[a.id, '{"kind":"x"}']]);
  });
});

describe("SeatInventoryFacts over SQLite: the orders and scopes the first rows left unpinned", () => {
  it("one rig's seats come in creation order, not name order (mutation M2)", () => {
    const { db, rigRepo, facts } = fresh();
    const rig = rigRepo.createRig("ord-rig");
    const zeta = seat(rigRepo, rig.id, "dev.zeta"); const alpha = seat(rigRepo, rig.id, "dev.alpha");
    db.prepare("UPDATE nodes SET created_at = ? WHERE id = ?").run("2026-01-01 00:00:00", zeta.id);
    db.prepare("UPDATE nodes SET created_at = ? WHERE id = ?").run("2026-01-02 00:00:00", alpha.id);
    expect(facts.seatRows({ rig: rig.id }).map((r) => r.logicalId)).toEqual(["dev.zeta", "dev.alpha"]);
  });

  it("nodeIdOf answers the asked rig's seat even when another rig made a seat of the same logical id first (mutation M6)", () => {
    const { rigRepo, facts } = fresh();
    const first = rigRepo.createRig("same-first"); const second = rigRepo.createRig("same-second");
    const inFirst = seat(rigRepo, first.id, "dev.same"); const inSecond = seat(rigRepo, second.id, "dev.same");
    expect(facts.nodeIdOf(second.id, mintLogicalId("dev.same"))).toBe(inSecond.id);
    expect(facts.nodeIdOf(first.id, mintLogicalId("dev.same"))).toBe(inFirst.id);
  });

  it("assigned work counts only the open states, per session; a session with only closed work is absent (mutation M7)", () => {
    const { db, facts } = fresh();
    const put = (id: string, session: string, state: string) => db.prepare(
      "INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tier, body) VALUES (?, '2026-01-01 00:00:00', '2026-01-01 00:00:00', 'op@test', ?, ?, 'routine', 'routine', 'b')",
    ).run(id, session, state);
    put("q1", "w@rig", "pending"); put("q2", "w@rig", "in-progress"); put("q3", "w@rig", "blocked"); put("q4", "w@rig", "done"); put("q5", "closed@rig", "done");
    const counts = facts.assignedWorkBySession();
    expect(counts.get("w@rig")).toEqual({ assignedWorkCount: 3, pendingWorkCount: 1, inProgressWorkCount: 1, blockedWorkCount: 1 });
    expect(counts.has("closed@rig")).toBe(false);
  });
});

describe("SeatInventory: every read is one snapshot, and an empty set reads nothing", () => {
  class WatchedFacts extends SqliteSeatInventoryFacts {
    depth = 0; snapshots = 0; seatRowDepths: number[] = [];
    override inSnapshot<T>(read: () => T): T { this.snapshots++; this.depth++; try { return super.inSnapshot(read); } finally { this.depth--; } }
    override seatRows(scope: Parameters<SqliteSeatInventoryFacts["seatRows"]>[0]) { this.seatRowDepths.push(this.depth); return super.seatRows(scope); }
  }
  const watched = () => {
    const base = fresh();
    const facts = new WatchedFacts(base.db, new SqliteSeatReader(base.db));
    return { ...base, watched: facts, service: new SeatInventoryService({ attachCommand: seatAttachCommand, facts }) };
  };

  it("ofRig, ofRigs and ofAllRigs each read the seat rows inside the facts' snapshot (mutation S2)", () => {
    const { rigRepo, watched: facts, service } = watched();
    const rig = rigRepo.createRig("snap-rig");
    seat(rigRepo, rig.id, "dev.one");
    service.ofRig(rig.id); service.ofRigs(new Set([rig.id])); service.ofAllRigs();
    expect(facts.seatRowDepths).toHaveLength(3);
    expect(facts.seatRowDepths.every((depth) => depth >= 1)).toBe(true);
  });

  it("ofRigs of an empty set asks the facts for nothing: no seat rows, no snapshot (mutation S1)", () => {
    const { watched: facts, service } = watched();
    expect(service.ofRigs(new Set())).toEqual(new Map());
    expect(facts.seatRowDepths).toEqual([]);
    expect(facts.snapshots).toBe(0);
  });
});

describe("SeatInventory: the same-connection guards (F1, the review's missing check)", () => {
  it("the facts refuse a seat reader on another connection, with the guard's text unchanged (workspaces-apx4: the check moved from the service)", () => {
    const a = createFullTestDb(); const b = createFullTestDb(); opened.push(a, b);
    expect(() => new SqliteSeatInventoryFacts(a, new SqliteSeatReader(b))).toThrow(new Error("SeatInventoryService: the seat reader must read the same database connection as the facts (identity is read inside the facts' one snapshot)"));
    expect(() => new SqliteSeatInventoryFacts(a, new SqliteSeatReader(a))).not.toThrow();
  });

  it("the inventory answers only for its own connection", () => {
    const a = createFullTestDb(); const b = createFullTestDb(); opened.push(a, b);
    const inventory = inventoryOver(a);
    expect(sqliteConnectionForSeatInventory(inventory).sharesConnectionWith(a)).toBe(true);
    expect(sqliteConnectionForSeatInventory(inventory).sharesConnectionWith(b)).toBe(false);
  });

  const workflowParts = () => {
    const a = createFullTestDb(); const b = createFullTestDb(); opened.push(a, b);
    const bus = new EventBus(new SqliteRigEventLog(a));
    const queueRepo = composeQueueRepository(a, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true, transport: { send: () => Promise.resolve({ ok: true, verified: true }) } });
    const deps = { hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionNames: new SqliteSessionNameLookup(a), db: a, eventBus: bus, queueRepo, workflowSpecs: new SqliteWorkflowSpecs(a), workflowInstances: new SqliteWorkflowInstances(a), workflowStepTrails: new SqliteWorkflowStepTrails(a) };
    return { a, b, bus, queueRepo, deps };
  };

  it("WorkflowRuntime refuses an inventory on another connection than its db (role resolution runs inside its transaction)", () => {
    const { a, b, deps } = workflowParts();
    expect(() => composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...deps, inventory: inventoryOver(b) })).toThrow(/WorkflowRuntime: inventory must read the same database connection as db/);
    expect(() => composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...deps, inventory: inventoryOver(a) })).not.toThrow();
  });

  it("WorkflowProjector refuses an inventory on another connection than its db, where it is composed (workspaces-fs3h)", () => {
    const { a, b, bus, queueRepo, deps } = workflowParts();
    const runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...deps, inventory: inventoryOver(a) });
    const build = (inventory: ReturnType<typeof inventoryOver>) => composeWorkflowProjector(a, new SqliteWorkflowRigDirectory(a), new SqliteSessionNameLookup(a), inventory, bus, queueRepo, runtime.instanceStore, runtime.trailLog, runtime.specCache, clockFrom(() => new Date()), UNAVAILABLE_WORKSPACE_REPOSITORY);
    expect(() => build(inventoryOver(b))).toThrow(/WorkflowProjector: inventory must read the same database connection as db/);
    expect(() => build(inventoryOver(a))).not.toThrow();
  });

  it("PodRigInstantiator refuses an inventory on another connection than its db (the running-session count runs inside its create transaction)", () => {
    const a = createFullTestDb(); const b = createFullTestDb(); opened.push(a, b);
    const composedRigRepo = composeRigRepository(a);
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(a));
    const eventBus = new EventBus(new SqliteRigEventLog(a));
    const tmux = mockTmuxAdapter();
    const nodeLauncher = composeNodeLauncher(composeRigRepository(a), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(a, sessionRegistry), launchGenerations: testLaunchGenerations(a), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db: a });
    const startupOrchestrator = composeStartupOrchestrator(composeRigRepository(a), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db: a, launchObservations: new SqliteAppliedLaunchObservations(a), seatHistory: testSeatHistory(a), seatInventoryFacts: testSeatInventoryFacts(a), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(a)), seatWriter: new SqliteSeatWriter(a, sessionRegistry), outboxPorts: testOutboxPorts(a), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(a), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
    const build = (inventory: ReturnType<typeof inventoryOver>) => podRigInstantiatorOverSqlite(withSeatEffortReads({
      catalogPathJudgeIo: NODE_PATH_JUDGE_IO, env: process.env, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
      db: a, inventory, composedRigRepo, podRepo: new SqlitePodRepository(a), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher, startupOrchestrator,
      fsOps: lexicalAgentFs({ readFile: () => "", exists: () => false }), adapters: {}, tmuxAdapter: tmux,
    }));
    expect(() => build(inventoryOver(b))).toThrow(/PodRigInstantiator: inventory must read the same database connection as db/);
    expect(() => build(inventoryOver(a))).not.toThrow();
  });
});

describe("SeatInventory: detail, ofRigWithContext and detailWithContext are each one snapshot (N2)", () => {
  class WatchedFacts extends SqliteSeatInventoryFacts {
    depth = 0; readDepths: number[] = [];
    override inSnapshot<T>(read: () => T): T { this.depth++; try { return super.inSnapshot(read); } finally { this.depth--; } }
    override binding(...args: Parameters<SqliteSeatInventoryFacts["binding"]>) { this.readDepths.push(this.depth); return super.binding(...args); }
    override recentEvents(...args: Parameters<SqliteSeatInventoryFacts["recentEvents"]>) { this.readDepths.push(this.depth); return super.recentEvents(...args); }
    override nodeIdsOfRig(...args: Parameters<SqliteSeatInventoryFacts["nodeIdsOfRig"]>) { this.readDepths.push(this.depth); return super.nodeIdsOfRig(...args); }
    override edgesOf(...args: Parameters<SqliteSeatInventoryFacts["edgesOf"]>) { this.readDepths.push(this.depth); return super.edgesOf(...args); }
  }
  const watched = () => {
    const base = fresh();
    const facts = new WatchedFacts(base.db, new SqliteSeatReader(base.db));
    const rig = base.rigRepo.createRig("n2-rig");
    seat(base.rigRepo, rig.id, "dev.one");
    return { facts, rig, service: new SeatInventoryService({ attachCommand: seatAttachCommand, facts }) };
  };

  it("detail reads the binding, the events and the edges inside one snapshot (mutation M2)", () => {
    const { facts, rig, service } = watched();
    expect(service.detail(rig.id, mintLogicalId("dev.one"))).not.toBeNull();
    expect(facts.readDepths.length).toBeGreaterThan(0);
    expect(facts.readDepths.every((depth) => depth >= 1)).toBe(true);
  });

  it("ofRigWithContext and detailWithContext read their extra facts inside one snapshot too (mutations M2b, M2c)", () => {
    const { facts, rig, service } = watched();
    const store = testContextUsageStore(must(opened[opened.length - 1]), { host: fixedHostEnvironment(), stateDir: os.tmpdir() });
    facts.readDepths = [];
    service.ofRigWithContext(rig.id, store);
    const withContext = facts.readDepths.length;
    expect(withContext).toBeGreaterThan(0);
    service.detailWithContext(rig.id, mintLogicalId("dev.one"), store);
    expect(facts.readDepths.length).toBeGreaterThan(withContext);
    expect(facts.readDepths.every((depth) => depth >= 1)).toBe(true);
  });
});

describe("SeatInventory: the three reads of a rig agree", () => {
  it("ofAllRigs().get(rig) and ofRigs({rig}).get(rig) equal ofRig(rig), entry for entry", () => {
    const { rigRepo, registry, inventory } = fresh();
    const a = rigRepo.createRig("eq-a");
    const b = rigRepo.createRig("eq-b");
    const x = seat(rigRepo, a.id, "dev.x"); seat(rigRepo, a.id, "dev.y"); const z = seat(rigRepo, b.id, "dev.z");
    registry.registerSession(x.id, mintSessionName("x@eq-a")); registry.registerSession(z.id, mintSessionName("z@eq-b"));
    expect(inventory.ofRig(a.id).length).toBe(2);
    expect(inventory.ofAllRigs().get(a.id)).toEqual(inventory.ofRig(a.id));
    expect(inventory.ofAllRigs().get(b.id)).toEqual(inventory.ofRig(b.id));
    expect(inventory.ofRigs(new Set([a.id])).get(a.id)).toEqual(inventory.ofRig(a.id));
    expect(inventory.ofRigs(new Set())).toEqual(new Map());
  });
});

describe("SeatInventory reads a rig at one moment", () => {
  it("an event another connection commits after the rig's seat rows were read is not seen in any entry", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inventory-snapshot-"));
    const reading = createDb(path.join(dir, "inv.db"));
    const writing = createDb(path.join(dir, "inv.db"));
    try {
      migrate(reading, migrationsForFullTestDb);
      const rig = "R-SNAP";
      reading.prepare("INSERT INTO rigs (id, name) VALUES (?, 'snap')").run(rig);
      reading.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('N1', ?, 'dev.impl')").run(rig);
      reading.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status) VALUES ('S1', 'N1', 'impl@snap', 'exited', 'ready')").run();
      let fired = false;
      // After the seat rows are read, a second connection commits a node.held event: the per-seat held reason is read AFTER the rows, so a torn read shows it.
      const realPrepare = reading.prepare.bind(reading);
      vi.spyOn(reading, "prepare").mockImplementation((sql: string) => {
        const statement = realPrepare(sql);
        if (/FROM nodes n\s+JOIN rigs r ON r\.id = n\.rig_id/.test(sql)) {
          const realAll = statement.all.bind(statement);
          vi.spyOn(statement, "all").mockImplementation((...args: unknown[]) => {
            const rows = realAll(...args);
            if (!fired) { fired = true; writing.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, 'N1', 'node.held', '{\"reason\":\"late\"}', datetime('now'))").run(rig); }
            return rows;
          });
        }
        return statement;
      });
      const service = new SeatInventoryService({ attachCommand: seatAttachCommand, facts: new SqliteSeatInventoryFacts(reading, new SqliteSeatReader(reading)) });
      const first = service.ofRig(mintRigId(rig));
      expect(fired).toBe(true);
      expect(first.map((e) => e.heldReason)).toEqual([null]);
      expect(service.ofRig(mintRigId(rig)).map((e) => e.heldReason)).toEqual(["late"]);
    } finally { reading.close(); writing.close(); for (const name of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, name)); fs.rmdirSync(dir); }
  });
});

describe("SeatReader.identityOfAllRigs: the identity the inventory takes", () => {
  it("groups every rig's observations by rig and logical id; a rig with none is absent; it equals identityOfRig per rig", () => {
    const { db, rigRepo, registry } = fresh();
    const a = rigRepo.createRig("id-a");
    const b = rigRepo.createRig("id-b");
    rigRepo.createRig("id-none");
    const x = seat(rigRepo, a.id, "dev.x"); const y = seat(rigRepo, b.id, "dev.y");
    registry.registerSession(x.id, mintSessionName("x@id-a")); registry.registerSession(y.id, mintSessionName("y@id-b"));
    const store = new SeededSeatIdentityStore(db);
    const verdict = (nodeId: typeof x.id, sessionName: string) => ({
      nodeId, verdict: "verified" as const, evidenceSource: null, reason: null,
      evidence: { registeredPane: "%1", observedPid: 1, observedCommand: "codex", matchedLayer: 1 }, sessionName: mintSessionName(sessionName), observedAt: parseInstant("2026-11-24T00:00:00.000Z"),
    });
    store.upsert(verdict(x.id, "x@id-a")); store.upsert(verdict(y.id, "y@id-b"));
    const reader = new SqliteSeatReader(db);
    const all = reader.identityOfAllRigs();
    expect([...all.keys()].sort()).toEqual([a.id, b.id].sort());
    expect(all.get(a.id)?.get(mintLogicalId("dev.x"))).toMatchObject({ verdict: "verified", sessionName: "x@id-a" });
    expect(all.get(b.id)?.get(mintLogicalId("dev.y"))?.evidence).toEqual({ registeredPane: "%1", observedPid: 1, observedCommand: "codex", matchedLayer: 1 });
    expect(all.get(a.id)).toEqual(reader.identityOfRig(a.id));
    expect(all.get(b.id)).toEqual(reader.identityOfRig(b.id));
    // workspaces-apx4: the inventory now takes these from its facts, which answer them from the reader they were built with.
    const facts = new SqliteSeatInventoryFacts(db, reader);
    expect(facts.identityOfAllRigs()).toEqual(all);
    expect(facts.identityOfRig(a.id)).toEqual(reader.identityOfRig(a.id));
    expect(facts.identityOfRig(a.id).size).toBe(1);
  });
});

// -- census: nothing in the inventory's source holds a database handle or keeps an old function name --
const SRC = path.join(import.meta.dirname, "..", "src");
const TEST = import.meta.dirname;
const OLD_NAMES = /^(getNodeInventory|getNodeInventoryForAllRigs|getNodeInventoryForRigs|getNodeDetail|getNodeInventoryWithContext|getNodeDetailWithContext|readAssignedWorkBySession)$/;
// Lossless AST prefilter (workspaces-9bd48): every OLD_NAMES identifier contains one of these three stems or uses a \u escape.
const mightContainOldName = (source: string): boolean =>
  source.includes("getNodeInventory")
  || source.includes("getNodeDetail")
  || source.includes("readAssignedWorkBySession")
  || source.includes("\\u");
const tsFiles = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const full = path.join(dir, name);
  return name === "node_modules" ? [] : statSync(full).isDirectory() ? tsFiles(full) : name.endsWith(".ts") ? [full] : [];
});
/** Every identifier or property name in `source` that is one of the old names: code only (comments and strings never count). */
function oldNameSites(source: string, file = "x.ts"): string[] {
  if (!mightContainOldName(source)) return [];
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const visit = (n: ts.Node) => {
    if ((ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) && OLD_NAMES.test(n.text)) hits.push(`${file}:${String(sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1)} ${n.text}`);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return hits;
}

describe("the seat inventory census (U12d-3a)", () => {
  const sources = [...tsFiles(SRC), ...tsFiles(TEST)];
  it("the detector finds a call and a property of an old name and ignores a comment and a string (positive and negative control)", () => {
    expect(oldNameSites("const a = getNodeInventory(db, rig);\nconst b = { getNodeInventoryForRigs: 1 };")).toHaveLength(2);
    expect(oldNameSites("const c = getNode" + String.fromCharCode(92) + "u0049nventory(db, rig);")).toHaveLength(1);
    expect(oldNameSites("// getNodeInventory(db)\nconst s = 'getNodeDetail';\nconst t = `getNodeInventory`;")).toEqual([]);
  });
  it("no code in src or test names an old inventory function (population printed)", () => {
    const hits = sources.filter((f) => f !== import.meta.filename).flatMap((f) => oldNameSites(readFileSync(f, "utf8"), path.relative(path.join(SRC, ".."), f)));
    expect(sources.length, "the population scanned").toBeGreaterThan(1000);
    expect(hits).toEqual([]);
  });
  it("node-inventory.ts holds no database handle: no better-sqlite3 import, no prepare, no db parameter", () => {
    const source = readFileSync(path.join(SRC, "domain", "node-inventory.ts"), "utf8");
    expect(source).not.toMatch(/better-sqlite3/);
    expect(source).not.toMatch(/\.prepare\(/);
    expect(source).not.toMatch(/\bdb: Database/);
  });
  it("startup builds ONE SeatInventoryService and hands the same instance to the app deps", () => {
    const startup = readFileSync(path.join(SRC, "startup.ts"), "utf8");
    expect(startup.match(/new SeatInventoryService\(/g)).toHaveLength(1);
    expect(startup).toMatch(/const deps: AppDeps = \{\s*hostEnvironment,\s*listProcesses: nativeListProcesses, resolveHomeDirByPid: resolveHomeByPid, generationCensus, generationThreadIds,\s*seatInventory,/);
  });
});

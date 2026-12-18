import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
// workspaces-h54l (qygj follow-up): the four remaining active queue_items readers by
// destination_session must apply the ldf4 domain rule (classifyDestinationNode /
// classifyDestinationNodeViaDirectory / isPriorNodeDestination) so a replacement seat is
// never counted or shown with its predecessor's open queue rows:
//   (1) SqliteSeatInventoryFacts.assignedWorkBySession (rig ps, workflow role resolution)
//   (2) QueueRepository.countOpenFor -> SqliteQueueItems.countDestinationStates
//       (IdleSeatAlertNotifier, PendingRenewalRunner)
//   (3) SqliteQueueItems *ForView projector queries (pickup, pod-load, recently-active,
//       founder, escalations, held)
//   (4) SqliteCrashCartFacts.whereWorkStopped (readCrashCartDiscovery, incl. read-only DB)

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteArchivedRigFacts } from "../src/adapters/sqlite-archived-rig-facts.js";
import { openDaemonDbReadonly, SqliteCrashCartFacts } from "../src/adapters/sqlite-crash-cart-facts.js";
import { composeViewProjector } from "../src/adapters/sqlite-custom-views.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { composeQueueRepository, sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteRigTopologyFacts } from "../src/adapters/sqlite-rig-topology-facts.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { SqliteSeatInventoryFacts } from "../src/adapters/sqlite-seat-inventory-facts.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { readCrashCartDiscovery } from "../src/domain/crash/crash-cart-discovery.js";
import { EventBus } from "../src/domain/event-bus.js";
import { IDLE_SEAT_ALERT_TAG, parseIdleAlertSeats } from "../src/domain/idle-seat-alert.js";
import { IdleSeatAlertNotifier } from "../src/domain/idle-seat-alert-notice.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { countAssignedWorkForSession } from "../src/domain/ps-projection.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { inventoryOfLiveRigsWithActivity } from "../src/domain/seat-lost-health.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { must } from "./helpers/must.js";

const T0 = Date.parse("2026-12-08T10:00:00.000Z");
const iso = (minutes: number): string => new Date(T0 + minutes * 60_000).toISOString();

const openDbs: Database.Database[] = [];
const tempDirs: string[] = [];

function freshDb(path?: string): Database.Database {
  const db = createDb(path);
  migrate(db, ALL_MIGRATIONS);
  openDbs.push(db);
  return db;
}

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function insertQueueRow(
  db: Database.Database,
  opts: {
    id: string;
    source?: string;
    destination: string;
    state?: string;
    priority?: string;
    tier?: string | null;
    tags?: string;
    body?: string;
    at?: string;
    updatedAt?: string;
    claimedAt?: string | null;
    blockedOn?: string | null;
    closureReason?: string | null;
    destinationNodeId?: string | null;
    destinationNodeRecorded?: number;
  },
): void {
  const created = opts.at ?? iso(0);
  const updated = opts.updatedAt ?? created;
  db.prepare(
    `INSERT INTO queue_items(
      qitem_id, ts_created, ts_updated, source_session, destination_session,
      state, priority, tier, tags, body, claimed_at, blocked_on, closure_reason,
      destination_node_id, destination_node_recorded
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    opts.id,
    created,
    updated,
    opts.source ?? "exec-cos@openrig",
    opts.destination,
    opts.state ?? "pending",
    opts.priority ?? "routine",
    opts.tier ?? null,
    opts.tags ?? "[]",
    opts.body ?? "work",
    opts.claimedAt ?? null,
    opts.blockedOn ?? null,
    opts.closureReason ?? null,
    opts.destinationNodeId ?? null,
    opts.destinationNodeRecorded ?? 0,
  );
}

function seedReplacedSeat(db: Database.Database) {
  const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
  const sessionRecords = new SqliteSessionRecords(db);
  const sessions = new SessionRegistry(sessionRecords);
  const directory = new DbSeatDirectory(db, sessionRecords);

  const rig = rigs.createRig("openrig");
  const cos = rigs.addNode(rig.id, mintLogicalId("exec.cos"), { runtime: "claude-code" });
  const cosSession = sessions.registerSession(cos.id, mintSessionName("exec-cos@openrig"));
  forceSessionStatus(sessions, cosSession.id, "running");
  forceStartupStatus(sessions, cosSession.id, "ready", iso(-600));

  const oldNode = rigs.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "pi" });
  const oldSession = sessions.registerSession(oldNode.id, mintSessionName("build-impl@openrig"));
  forceSessionStatus(sessions, oldSession.id, "running");
  forceStartupStatus(sessions, oldSession.id, "ready", iso(-600));
  rigs.addEdge(rig.id, cos.id, oldNode.id, "delegates_to");

  const goneNode = rigs.addNode(rig.id, mintLogicalId("build.gone"), { runtime: "pi" });
  const goneSession = sessions.registerSession(goneNode.id, mintSessionName("build-gone@openrig"));
  forceSessionStatus(sessions, goneSession.id, "running");
  forceStartupStatus(sessions, goneSession.id, "ready", iso(-600));
  rigs.addEdge(rig.id, cos.id, goneNode.id, "delegates_to");

  return { rigs, sessions, directory, rig, cos, oldNode, goneNode };
}

describe("workspaces-h54l: the four remaining active queue_items readers exclude prior-node rows", () => {
  it("RED 1 (assignedWorkBySession / PsProjection): excludes prior-node, absent-target, and removed-node rows while keeping current and legacy rows", () => {
    const db = freshDb();
    const { rigs, sessions, rig, cos, oldNode, goneNode } = seedReplacedSeat(db);

    rigs.deleteNode(oldNode.id);
    rigs.deleteNode(goneNode.id);
    const newNode = rigs.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "pi" });
    const newSession = sessions.registerSession(newNode.id, mintSessionName("build-impl@openrig"));
    forceSessionStatus(sessions, newSession.id, "running");
    forceStartupStatus(sessions, newSession.id, "ready", iso(-600));
    rigs.addEdge(rig.id, cos.id, newNode.id, "delegates_to");

    insertQueueRow(db, { id: "q-prior", destination: "build-impl@openrig", state: "pending", destinationNodeId: oldNode.id, destinationNodeRecorded: 1 });
    insertQueueRow(db, { id: "q-absent", destination: "build-impl@openrig", state: "in-progress", destinationNodeId: null, destinationNodeRecorded: 1 });
    insertQueueRow(db, { id: "q-gone", destination: "build-gone@openrig", state: "blocked", destinationNodeId: goneNode.id, destinationNodeRecorded: 1 });

    const facts = new SqliteSeatInventoryFacts(db, new SqliteSeatReader(db));
    const before = facts.assignedWorkBySession();
    expect(before.get("build-impl@openrig")).toBeUndefined();
    expect(before.get("build-gone@openrig")).toBeUndefined();

    const implCounts = countAssignedWorkForSession(inventoryOver(db), mintSessionName("build-impl@openrig"));
    expect(implCounts).toEqual({
      assignedWorkCount: 0,
      pendingWorkCount: 0,
      inProgressWorkCount: 0,
      blockedWorkCount: 0,
    });

    // Adding a legacy unrecorded row and a current-node row counts ONLY those two.
    insertQueueRow(db, { id: "q-legacy", destination: "build-impl@openrig", state: "blocked", destinationNodeId: null, destinationNodeRecorded: 0 });
    insertQueueRow(db, { id: "q-current", destination: "build-impl@openrig", state: "pending", destinationNodeId: newNode.id, destinationNodeRecorded: 1 });
    expect(facts.assignedWorkBySession().get("build-impl@openrig")).toEqual({
      assignedWorkCount: 2,
      pendingWorkCount: 1,
      inProgressWorkCount: 0,
      blockedWorkCount: 1,
    });
  });

  it("RED 2 (countOpenFor / countDestinationStates / IdleSeatAlertNotifier): replacement seat ignores predecessor open rows so idle alerts fire", async () => {
    const db = freshDb();
    const { rigs, sessions, directory, rig, cos, oldNode } = seedReplacedSeat(db);
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const queue = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    queue.attachOutbox(new OutboxHandler(db), directory);

    // Predecessor receives an active queue row (recorded with destination_node_id = oldNode.id) and a closed row.
    await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "build-impl@openrig",
      body: "predecessor work",
    });
    insertQueueRow(db, { id: "q-old-done", destination: "build-impl@openrig", state: "done", destinationNodeId: oldNode.id, destinationNodeRecorded: 1 });

    // Replace build.impl with a new node; also add a pre-replacement absent-target row.
    rigs.deleteNode(oldNode.id);
    insertQueueRow(db, { id: "q-absent", destination: "build-impl@openrig", state: "pending", destinationNodeId: null, destinationNodeRecorded: 1 });
    const newNode = rigs.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "pi" });
    const newSession = sessions.registerSession(newNode.id, mintSessionName("build-impl@openrig"));
    forceSessionStatus(sessions, newSession.id, "running");
    forceStartupStatus(sessions, newSession.id, "ready", iso(-600));
    rigs.addEdge(rig.id, cos.id, newNode.id, "delegates_to");

    // countOpenFor & countDestinationStates must exclude prior-node active rows, while closed counts stay historical.
    expect(queue.countOpenFor("build-impl@openrig")).toBe(0);
    expect(queue.countOpenFor("build-impl@openrig", newNode.id)).toBe(0);
    expect(sqliteQueuePorts(db).items.countDestinationStates("build-impl@openrig", ["pending", "in-progress", "blocked"])).toBe(0);
    expect(sqliteQueuePorts(db).items.countDestinationStates("build-impl@openrig", ["done"])).toBe(1);

    // End-to-end IdleSeatAlertNotifier (pi seat idle for 25 min with only predecessor open rows -> MUST alert CoS).
    const clock = T0;
    const activityStore = new AgentActivityStore({
      sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)),
      eventBus,
      clock: c5ClockFromDate(() => new Date(clock)),
      resolveOccupantGeneration: (nodeId) => sessions.currentOccupantTenure(nodeId)?.generationUuid ?? null,
      isRegisteredOccupantGeneration: (nodeId, gen) => sessions.isOccupantGenerationRegistered(nodeId, gen),
    });
    const gen = must(sessions.currentOccupantTenure(newNode.id)).generationUuid;
    expect(
      activityStore.recordHookEvent({
        runtime: "pi",
        sessionName: "build-impl@openrig",
        hookEvent: "Stop",
        subtype: "agent_end",
        occurredAt: iso(-25),
        generation: gen,
      }).ok,
    ).toBe(true);

    const notifier = new IdleSeatAlertNotifier({
      topology: new SqliteRigTopologyFacts(db),
      queue: {
        create: (input) => queue.create(input),
        getById: (id) => queue.getById(mintQitemId(id)),
      },
      inventory: () =>
        inventoryOfLiveRigsWithActivity(new SqliteArchivedRigFacts(db), inventoryOver(db), {
          tmuxAdapter: new TmuxAdapter(() => Promise.reject(new Error("tmux must not be reached by the capture-free enrichment"))),
          host: fixedHostEnvironment(),
          activityStore,
        }, { now: () => c1InstantOf(new Date(clock)) }),
      recentActivity: (nodeId) => activityStore.recentRecorded(nodeId),
      ownedWork: (session, nodeId) => queue.countOpenFor(session, nodeId),
      tmux: { getPanePid: () => Promise.resolve(null) },
      listProcesses: () => [],
      config: () => ({ minutes: 20, seatPrefixes: parseIdleAlertSeats("build.impl") }),
      clock: { now: () => c1InstantOf((() => new Date(clock))()) },
      log: () => undefined,
    });
    await notifier.tick();
    const alerts = db
      .prepare("SELECT qitem_id, destination_session, body FROM queue_items WHERE tags LIKE ?")
      .all(`%"${IDLE_SEAT_ALERT_TAG}"%`) as { qitem_id: string; destination_session: string; body: string }[];
    expect(alerts).toHaveLength(1);
    expect(must(alerts[0]).destination_session).toBe("exec-cos@openrig");

    // Once legacy + current-node rows arrive, both count.
    insertQueueRow(db, { id: "q-legacy", destination: "build-impl@openrig", state: "blocked", destinationNodeId: null, destinationNodeRecorded: 0 });
    await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "build-impl@openrig",
      body: "replacement work",
    });
    expect(queue.countOpenFor("build-impl@openrig", newNode.id)).toBe(2);
  });

  it("RED 3 (*ForView / ViewProjector): excludes prior-node active rows across all 6 built-in queue views, applies limit after filtering, and keeps closed escalations", () => {
    const db = freshDb();
    const { rigs, sessions, rig, cos, oldNode } = seedReplacedSeat(db);
    rigs.deleteNode(oldNode.id);
    const newNode = rigs.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "pi" });
    const newSession = sessions.registerSession(newNode.id, mintSessionName("build-impl@openrig"));
    forceSessionStatus(sessions, newSession.id, "running");
    forceStartupStatus(sessions, newSession.id, "ready", iso(-600));
    rigs.addEdge(rig.id, cos.id, newNode.id, "delegates_to");

    // Newer/earlier prior-node active rows that match EVERY view (and would win limit=1 if unfiltered).
    insertQueueRow(db, {
      id: "q-prior-active",
      destination: "build-impl@openrig",
      state: "blocked",
      priority: "critical",
      tier: "fast",
      tags: '["wake-escalation"]',
      at: iso(1),
      updatedAt: iso(50),
      claimedAt: iso(1),
      blockedOn: "dep-prior",
      destinationNodeId: oldNode.id,
      destinationNodeRecorded: 1,
    });
    insertQueueRow(db, {
      id: "q-absent-active",
      destination: "build-impl@openrig",
      state: "in-progress",
      priority: "critical",
      tier: "fast",
      tags: '["wake-escalation"]',
      at: iso(2),
      updatedAt: iso(49),
      claimedAt: iso(2),
      blockedOn: "dep-absent",
      destinationNodeId: null,
      destinationNodeRecorded: 1,
    });
    // Closed historical escalation on oldNode: MUST remain visible in `escalations` view.
    insertQueueRow(db, {
      id: "q-prior-closed-esc",
      destination: "build-impl@openrig",
      state: "done",
      at: iso(3),
      updatedAt: iso(5),
      closureReason: "escalation",
      destinationNodeId: oldNode.id,
      destinationNodeRecorded: 1,
    });
    // Current-node active row (older updatedAt / later claimedAt so limit=1 proves post-filter limit!).
    insertQueueRow(db, {
      id: "q-current-active",
      destination: "build-impl@openrig",
      state: "blocked",
      priority: "critical",
      tier: "fast",
      tags: '["wake-escalation"]',
      at: iso(10),
      updatedAt: iso(20),
      claimedAt: iso(10),
      blockedOn: "dep-current",
      destinationNodeId: newNode.id,
      destinationNodeRecorded: 1,
    });
    // Legacy unrecorded active row (must still be kept).
    insertQueueRow(db, {
      id: "q-legacy-active",
      destination: "build-impl@openrig",
      state: "pending",
      at: iso(11),
      updatedAt: iso(15),
      destinationNodeId: null,
      destinationNodeRecorded: 0,
    });

    const ports = sqliteQueuePorts(db);
    const projector = composeViewProjector(db, ports.transitions, ports.items, { clock: systemClock });

    expect(projector.show("pickup", { rig: "openrig", limit: 1 }).rows.map((r) => r["qitem_id"])).toEqual(["q-current-active"]);
    expect(projector.show("pod-load", { rig: "openrig", limit: 10 }).rows).toEqual([
      { pod: "build-impl@openrig", active_count: 2 },
    ]);
    expect(projector.show("recently-active", { rig: "openrig", limit: 1 }).rows.map((r) => r["qitem_id"])).toEqual(["q-current-active"]);
    expect(projector.show("recently-active", { rig: "openrig", limit: 10 }).rows.map((r) => r["qitem_id"])).toEqual([
      "q-current-active",
      "q-legacy-active",
    ]);
    expect(projector.show("founder", { rig: "openrig", limit: 1 }).rows.map((r) => r["qitem_id"])).toEqual(["q-current-active"]);
    expect(projector.show("escalations", { rig: "openrig", limit: 10 }).rows.map((r) => r["qitem_id"])).toEqual([
      "q-current-active",
      "q-prior-closed-esc",
    ]);
    expect(projector.show("escalations", { rig: "openrig", limit: 1 }).rows.map((r) => r["qitem_id"])).toEqual(["q-current-active"]);
    expect(projector.show("held", { rig: "openrig", limit: 1 }).rows.map((r) => r["qitem_id"])).toEqual(["q-current-active"]);
  });

  it("RED 4 (SqliteCrashCartFacts.whereWorkStopped / readCrashCartDiscovery): excludes prior-node and removed-node in-progress rows on a real read-only DB", () => {
    const dir = mkdtempSync(join(tmpdir(), "h54l-crash-cart-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "openrig.sqlite");
    const db = freshDb(dbPath);
    const { rigs, sessions, rig, cos, oldNode, goneNode } = seedReplacedSeat(db);

    rigs.deleteNode(oldNode.id);
    rigs.deleteNode(goneNode.id);
    const newNode = rigs.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "pi" });
    const newSession = sessions.registerSession(newNode.id, mintSessionName("build-impl@openrig"));
    forceSessionStatus(sessions, newSession.id, "running");
    forceStartupStatus(sessions, newSession.id, "ready", iso(-600));
    rigs.addEdge(rig.id, cos.id, newNode.id, "delegates_to");

    insertQueueRow(db, { id: "q-prior", destination: "build-impl@openrig", state: "in-progress", updatedAt: iso(50), claimedAt: iso(1), destinationNodeId: oldNode.id, destinationNodeRecorded: 1 });
    insertQueueRow(db, { id: "q-absent", destination: "build-impl@openrig", state: "in-progress", updatedAt: iso(49), claimedAt: iso(2), destinationNodeId: null, destinationNodeRecorded: 1 });
    insertQueueRow(db, { id: "q-gone", destination: "build-gone@openrig", state: "in-progress", updatedAt: iso(48), claimedAt: iso(3), destinationNodeId: goneNode.id, destinationNodeRecorded: 1 });
    insertQueueRow(db, { id: "q-legacy", destination: "build-impl@openrig", state: "in-progress", updatedAt: iso(10), claimedAt: iso(4), destinationNodeId: null, destinationNodeRecorded: 0 });
    insertQueueRow(db, { id: "q-current", destination: "build-impl@openrig", state: "in-progress", updatedAt: iso(20), claimedAt: iso(5), destinationNodeId: newNode.id, destinationNodeRecorded: 1 });

    // Close writable handle and open through the production read-only crash-cart opener.
    db.close();
    openDbs.pop();
    const readonlyDb = openDaemonDbReadonly(dbPath);
    openDbs.push(readonlyDb);

    const { whereWorkStopped } = readCrashCartDiscovery(new SqliteCrashCartFacts(readonlyDb));
    expect(whereWorkStopped.map((w) => w.qitemId)).toEqual(["q-current", "q-legacy"]);
  });
});

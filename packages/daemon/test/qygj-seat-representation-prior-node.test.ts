import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-qygj (ldf4 follow-up): sqliteOpenQueueRows / queueSeatTasks must apply the
// ldf4 destination-node domain rule (classifyDestinationNode / isPriorNodeDestination) so
// GET /api/seat/representation and UnrepresentedSeatPromptNotifier never treat a replaced
// predecessor's open queue rows as representing the replacement seat.

import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteRigTopologyFacts } from "../src/adapters/sqlite-rig-topology-facts.js";
import { SqliteArchivedRigFacts } from "../src/adapters/sqlite-archived-rig-facts.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { queueSeatTasks, sqliteOpenQueueRows } from "../src/adapters/queue-seat-tasks.js";
import { UnrepresentedSeatPromptNotifier } from "../src/adapters/unrepresented-seat-prompt-notice.js";
import { instantOf } from "../src/domain/time-values.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { inventoryOfLiveRigs } from "../src/domain/seat-lost-health.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { seatRepresentationReader } from "../src/domain/seat-tasks/seat-tasks.js";
import { UNREPRESENTED_SEAT_PROMPT_TAG } from "../src/domain/seat-tasks/unrepresented-seat-prompt.js";
import { createApp } from "../src/server.js";
import { createTestApp } from "./helpers/test-app.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { must } from "./helpers/must.js";

const T0 = Date.parse("2026-12-08T10:00:00.000Z");
const iso = (minutes: number): string => new Date(T0 + minutes * 60_000).toISOString();

const openDbs: Database.Database[] = [];
function freshDb(): Database.Database {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  openDbs.push(db);
  return db;
}

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
});

function insertQueueRow(
  db: Database.Database,
  opts: {
    id: string;
    destination: string;
    state?: string;
    at?: string;
    destinationNodeId?: string | null;
    destinationNodeRecorded?: number;
  },
): void {
  const at = opts.at ?? iso(0);
  db.prepare(
    `INSERT INTO queue_items(
      qitem_id, ts_created, ts_updated, source_session, destination_session,
      state, tags, body, priority, destination_node_id, destination_node_recorded
    ) VALUES (?, ?, ?, 'exec-cos@openrig', ?, ?, '[]', 'work', 'routine', ?, ?)`,
  ).run(
    opts.id,
    at,
    at,
    opts.destination,
    opts.state ?? "pending",
    opts.destinationNodeId ?? null,
    opts.destinationNodeRecorded ?? 0,
  );
}

describe("workspaces-qygj: seat representation excludes prior-node open queue rows", () => {
  it("RED 1: excludes prior-node and pre-replacement absent-target rows, while keeping current-node and legacy unrecorded rows (and GET /api/seat/representation reports unrepresented)", async () => {
    const db = freshDb();
    const oldNode = mintNodeId("node-old");
    const newNode = mintNodeId("node-new");
    const seatName = "build-impl@openrig";

    insertQueueRow(db, { id: "q-prior", destination: seatName, at: iso(1), destinationNodeId: oldNode, destinationNodeRecorded: 1 });
    insertQueueRow(db, { id: "q-absent", destination: seatName, at: iso(2), destinationNodeId: null, destinationNodeRecorded: 1 });

    const rows = sqliteOpenQueueRows(db);
    const reader = seatRepresentationReader({
      seats: () => [{ rigName: "openrig", logicalId: mintLogicalId("build.impl"), sessionName: seatName, nodeId: newNode }],
      // a tracker that answers clean and empty: the queue alone never proves a seat unrepresented (workspaces-pr1x)
      sources: () => [queueSeatTasks(rows), { source: "command", tasksRepresenting: () => Promise.resolve({ kind: "known", tasks: [] }) }],
    });

    // Replacement seat has ONLY prior-node / absent-target rows -> must read unrepresented on HTTP route too.
    const app = createApp({ ...createTestApp(db).appDependencies, seatRepresentation: reader });
    const res = await app.request("/api/seat/representation?rig=openrig");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      seats: [{ rigName: "openrig", logicalId: "build.impl", sessionName: seatName, state: "unrepresented" }],
    });

    // Adding a legacy unrecorded row and a current-node row represents the replacement seat with ONLY those two.
    insertQueueRow(db, { id: "q-legacy", destination: seatName, at: iso(3), destinationNodeId: null, destinationNodeRecorded: 0 });
    insertQueueRow(db, { id: "q-current", destination: seatName, at: iso(4), destinationNodeId: newNode, destinationNodeRecorded: 1 });
    expect(rows.openIdsFor(seatName, 20, newNode)).toEqual(["q-legacy", "q-current"]);
    expect(await reader.read("openrig")).toEqual([
      {
        seat: { rigName: "openrig", logicalId: "build.impl", sessionName: seatName, nodeId: newNode },
        representation: {
          state: "represented",
          tasks: [
            { source: "queue", ref: "q-legacy" },
            { source: "queue", ref: "q-current" },
          ],
        },
      },
    ]);
  });

  it("RED 2: applies limit AFTER filtering prior-node rows so 25 older prior-node rows never crowd out a current-node row", async () => {
    const db = freshDb();
    const oldNode = mintNodeId("node-old");
    const newNode = mintNodeId("node-new");
    const seatName = "build-impl@openrig";

    for (let i = 0; i < 25; i++) {
      insertQueueRow(db, {
        id: `q-prior-${String(i).padStart(2, "0")}`,
        destination: seatName,
        at: iso(i),
        destinationNodeId: oldNode,
        destinationNodeRecorded: 1,
      });
    }
    insertQueueRow(db, {
      id: "q-current-after-25",
      destination: seatName,
      at: iso(30),
      destinationNodeId: newNode,
      destinationNodeRecorded: 1,
    });

    const rows = sqliteOpenQueueRows(db);
    expect(rows.openIdsFor(seatName, 0, newNode)).toEqual([]);
    expect(rows.openIdsFor(seatName, 1, newNode)).toEqual(["q-current-after-25"]);
    const queue = queueSeatTasks(rows);
    expect(await queue.tasksRepresenting({ rigName: "openrig", logicalId: mintLogicalId("build.impl"), sessionName: seatName, nodeId: newNode })).toEqual({
      kind: "known",
      tasks: ["q-current-after-25"],
    });
  });

  it("RED 3: sqliteOpenQueueRows(db, seatDirectory) excludes prior-node rows via SeatDirectory even when liveNodeId is omitted", () => {
    const db = freshDb();
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRecords = new SqliteSessionRecords(db);
    const sessions = new SessionRegistry(sessionRecords);
    const directory = new DbSeatDirectory(db, sessionRecords);

    const rig = rigs.createRig("openrig");
    const oldNode = rigs.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "claude-code" });
    sessions.registerSession(oldNode.id, mintSessionName("build-impl@openrig"));
    // Remove predecessor and replace with a new node carrying the same logical id / session name.
    rigs.deleteNode(oldNode.id);
    const newNode = rigs.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "claude-code" });
    const newSession = sessions.registerSession(newNode.id, mintSessionName("build-impl@openrig"));
    forceSessionStatus(sessions, newSession.id, "running");

    insertQueueRow(db, { id: "q-prior", destination: "build-impl@openrig", at: iso(1), destinationNodeId: oldNode.id, destinationNodeRecorded: 1 });
    insertQueueRow(db, { id: "q-absent", destination: "build-impl@openrig", at: iso(2), destinationNodeId: null, destinationNodeRecorded: 1 });
    insertQueueRow(db, { id: "q-legacy", destination: "build-impl@openrig", at: iso(3), destinationNodeId: null, destinationNodeRecorded: 0 });
    insertQueueRow(db, { id: "q-current", destination: "build-impl@openrig", at: iso(4), destinationNodeId: newNode.id, destinationNodeRecorded: 1 });

    const rows = sqliteOpenQueueRows(db, directory);
    expect(rows.openIdsFor("build-impl@openrig", 20)).toEqual(["q-legacy", "q-current"]);
  });

  it("RED 4: UnrepresentedSeatPromptNotifier prompts the CoS when a replacement seat has only its predecessor's open queue row, and stops once it gets its own row", async () => {
    const db = freshDb();
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRecords = new SqliteSessionRecords(db);
    const sessions = new SessionRegistry(sessionRecords);
    const directory = new DbSeatDirectory(db, sessionRecords);
    const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock,
      validateRig: () => true,
    });
    queue.attachOutbox(new OutboxHandler(db), directory);

    const rig = rigs.createRig("openrig");
    const cos = rigs.addNode(rig.id, mintLogicalId("exec.cos"), { runtime: "claude-code" });
    const cosSession = sessions.registerSession(cos.id, mintSessionName("exec-cos@openrig"));
    forceSessionStatus(sessions, cosSession.id, "running");
    forceStartupStatus(sessions, cosSession.id, "ready", iso(-600));

    // Original build.impl node receives an open queue row, then is removed and replaced.
    const oldNode = rigs.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "claude-code" });
    const oldSession = sessions.registerSession(oldNode.id, mintSessionName("build-impl@openrig"));
    forceSessionStatus(sessions, oldSession.id, "running");
    forceStartupStatus(sessions, oldSession.id, "ready", iso(-600));
    rigs.addEdge(rig.id, cos.id, oldNode.id, "delegates_to");

    await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "build-impl@openrig",
      body: "predecessor work",
    });

    // Replace build.impl with a new node that has NO open work of its own.
    rigs.deleteNode(oldNode.id);
    const newNode = rigs.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "claude-code" });
    const newSession = sessions.registerSession(newNode.id, mintSessionName("build-impl@openrig"));
    forceSessionStatus(sessions, newSession.id, "running");
    forceStartupStatus(sessions, newSession.id, "ready", iso(-600));
    rigs.addEdge(rig.id, cos.id, newNode.id, "delegates_to");

    // Pass sqliteOpenQueueRows(db) WITHOUT seatDirectory so this also pins UnrepresentedSeatSweep forwarding seat.nodeId.
    const queueSource = queueSeatTasks(sqliteOpenQueueRows(db));
    let clock = T0;
    const notifier = new UnrepresentedSeatPromptNotifier({
      topology: new SqliteRigTopologyFacts(db),
      queue,
      inventory: () => inventoryOfLiveRigs(new SqliteArchivedRigFacts(db), inventoryOver(db)),
      sources: () => [queueSource, { source: "command", tasksRepresenting: () => Promise.resolve({ kind: "known", tasks: [] }) }],
      config: () => ({ minutes: 30 }),
      clock: { now: () => instantOf(new Date(clock)) },
      log: () => undefined,
    });

    await notifier.tick();
    clock = T0 + 31 * 60_000;
    await notifier.tick();

    const prompts = db
      .prepare("SELECT qitem_id, destination_session, body FROM queue_items WHERE tags LIKE ? ORDER BY ts_created, qitem_id")
      .all(`%"${UNREPRESENTED_SEAT_PROMPT_TAG}"%`) as { qitem_id: string; destination_session: string; body: string }[];
    expect(prompts).toHaveLength(1);
    expect(must(prompts[0]).destination_session).toBe("exec-cos@openrig");
    expect(must(prompts[0]).body).toContain("Seat: build-impl@openrig");

    // Once the replacement seat receives its own open queue row, it is represented (no second prompt even after settling the first).
    await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "build-impl@openrig",
      body: "replacement work",
    });
    expect(await queueSource.tasksRepresenting({ rigName: "openrig", logicalId: mintLogicalId("build.impl"), sessionName: "build-impl@openrig", nodeId: newNode.id })).toMatchObject({
      kind: "known",
      tasks: [expect.any(String)],
    });
  });
});

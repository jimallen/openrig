import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-gw1w: a full queue listing (GET /api/queue/list?limit=10000) slowed after ldf4.4 because each row's destination label read
// the seat directory twice. Rows that share a destination seat and a recorded target node share one verdict, so one listing reads the
// directory once per distinct (seat, target), however many rows it returns. The labels themselves are unchanged (ldf4-queue-route-labels).
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteInboxEntries } from "../src/adapters/sqlite-inbox-entries.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { EventBus } from "../src/domain/event-bus.js";
import { InboxHandler } from "../src/domain/inbox-handler.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import type { NodeId } from "../src/domain/node-id.js";
import type { RigRepository } from "../src/domain/rig-repository.js";
import type { SeatDirectory } from "../src/domain/seat-messaging/pump-ports.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { queueRoutes } from "../src/routes/queue.js";
import { setContextValue } from "./helpers/context.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";

const RIG = "demo";
const ORCH_SEAT = mintSessionName(`exec-cos@${RIG}`);
const WORKER_SEAT = mintSessionName(`worker@${RIG}`);
const OTHER_SEAT = mintSessionName(`other@${RIG}`);
const GHOST_SEAT = mintSessionName(`ghost@${RIG}`);

interface LabelledRow {
  qitemId: string;
  destinationSession: string;
  destinationNodeId: string | null;
  destinationNodeStatus: string;
}

describe("workspaces-gw1w — one queue listing reads the seat directory once per distinct (seat, target), not per row", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let queueRepo: ComposedQueueRepository;
  let app: Hono;
  let fateCalls: number;

  function createRunningSeat(rigId: ReturnType<RigRepository["createRig"]>["id"], logical: string, name: string): NodeId {
    const node = rigRepo.addNode(rigId, mintLogicalId(logical), { role: "engineer", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(name));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name });
    sessionRegistry.mintOccupantTenure(node.id, "initial", `gen-${node.id}-1`);
    return node.id;
  }

  function deleteNodeDirectly(nodeId: NodeId): void {
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(nodeId);
    db.prepare("DELETE FROM sessions WHERE node_id = ?").run(nodeId);
    db.prepare("DELETE FROM nodes WHERE id = ?").run(nodeId);
  }

  async function seed(destination: string, count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const human = destination === "human@kernel" ? { summary: `decision ${String(i)}`, evidenceRef: `handoffs/gw1w-${String(i)}.md` } : {};
      const item = await queueRepo.create({ sourceSession: ORCH_SEAT, destinationSession: mintSessionName(destination), body: `${destination} ${String(i)}`, nudge: false, ...human });
      ids.push(item.qitemId);
    }
    return ids;
  }

  /** Let work a create started (the wake-ladder backstop reads the directory too) finish, so a count covers only the request. */
  async function settled(): Promise<void> {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  }

  async function listAll(): Promise<{ rows: LabelledRow[]; calls: number }> {
    await settled();
    fateCalls = 0;
    const rows = (await (await app.request("/api/queue/list?limit=10000")).json()) as LabelledRow[];
    return { rows, calls: fateCalls };
  }

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    rigRepo = composeRigRepository(db).repository;
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    queueRepo = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const outboxPorts = testOutboxPorts(db);
    fateCalls = 0;
    const counting: SeatDirectory = {
      fate: (seat, target) => {
        fateCalls++;
        return outboxPorts.seatDirectory.fate(seat, target);
      },
    };
    queueRepo.attachOutbox(outboxPorts.outbox, counting);
    const inboxHandler = new InboxHandler(new SqliteInboxEntries(db, eventBus, queueRepo), systemClock);
    app = new Hono();
    app.use("*", async (c, next) => {
      setContextValue(c, "eventBus", eventBus);
      setContextValue(c, "queueRepo", queueRepo);
      setContextValue(c, "rigRepo", rigRepo);
      setContextValue(c, "inboxHandler", inboxHandler);
      setContextValue(c, "outboxHandler", outboxPorts.outbox);
      await next();
    });
    app.route("/api/queue", queueRoutes());
  });

  afterEach(() => db.close());

  it("C1: the directory reads for a listing do not grow with its row count", async () => {
    const rig = rigRepo.createRig(RIG);
    createRunningSeat(rig.id, "exec.cos", ORCH_SEAT);
    createRunningSeat(rig.id, "worker", WORKER_SEAT);
    createRunningSeat(rig.id, "other", OTHER_SEAT);
    await seed(WORKER_SEAT, 3);
    await seed(OTHER_SEAT, 3);
    await seed(GHOST_SEAT, 3);
    const small = await listAll();
    expect(small.rows).toHaveLength(9);

    await seed(WORKER_SEAT, 37);
    await seed(OTHER_SEAT, 37);
    await seed(GHOST_SEAT, 37);
    const large = await listAll();
    expect(large.rows).toHaveLength(120);

    // Three distinct (seat, target) pairs, each classified once by the rows' wake-ladder view (QueueRepository.list) and once by the
    // route's label: 2 x 3 reads, whether the listing has 9 rows or 120.
    expect(small.calls).toBe(6);
    expect(large.calls).toBe(small.calls);
  });

  it("C2: rows of one seat with different recorded targets keep their own labels within one listing", async () => {
    const rig = rigRepo.createRig(RIG);
    createRunningSeat(rig.id, "exec.cos", ORCH_SEAT);
    const oldNode = createRunningSeat(rig.id, "worker", WORKER_SEAT);
    const oldRows = await seed(WORKER_SEAT, 4);
    const ghostRows = await seed(GHOST_SEAT, 2);
    deleteNodeDirectly(oldNode);
    const newNode = createRunningSeat(rig.id, "worker", WORKER_SEAT);
    const newRows = await seed(WORKER_SEAT, 4);
    // ghost@demo now gets a node: its rows recorded with no local node are replaced.
    createRunningSeat(rig.id, "ghost", GHOST_SEAT);
    const lateGhostRows = await seed(GHOST_SEAT, 2);

    const first = await listAll();
    const label = new Map(first.rows.map((row) => [row.qitemId, [row.destinationNodeId, row.destinationNodeStatus]]));
    for (const id of oldRows) expect(label.get(id)).toEqual([oldNode, "replaced"]);
    for (const id of newRows) expect(label.get(id)).toEqual([newNode, "current"]);
    for (const id of ghostRows) expect(label.get(id)).toEqual([null, "replaced"]);
    for (const id of lateGhostRows) expect(label.get(id)?.[1]).toBe("current");

    // More rows for the two live (seat, target) pairs add no reads. (A replaced target can cost two reads per classification,
    // so the count is per pair, not one per pair.)
    await seed(WORKER_SEAT, 20);
    await seed(GHOST_SEAT, 20);
    const second = await listAll();
    expect(second.rows).toHaveLength(first.rows.length + 40);
    expect(second.calls).toBe(first.calls);
  });

  it("C3: the attention listing and whoami read the directory per distinct (seat, target), not per row", async () => {
    const rig = rigRepo.createRig(RIG);
    createRunningSeat(rig.id, "exec.cos", ORCH_SEAT);
    createRunningSeat(rig.id, "worker", WORKER_SEAT);

    async function measure(): Promise<{ attention: number; whoami: number; attentionRows: LabelledRow[] }> {
      await settled();
      fateCalls = 0;
      const attentionRows = (await (await app.request("/api/queue/list?attention=1&limit=10000")).json()) as LabelledRow[];
      const attention = fateCalls;
      await settled();
      fateCalls = 0;
      const whoami = await app.request(`/api/queue/whoami?session=${encodeURIComponent(WORKER_SEAT)}&candidates=1`);
      expect(whoami.status).toBe(200);
      return { attention, whoami: fateCalls, attentionRows };
    }

    await seed(WORKER_SEAT, 3);
    await seed("human@kernel", 3);
    const small = await measure();
    await seed(WORKER_SEAT, 27);
    await seed("human@kernel", 27);
    const large = await measure();

    expect(large.attentionRows).toHaveLength(30);
    expect(large.attentionRows.every((row) => row.destinationSession === "human@kernel" && row.destinationNodeStatus === "no_local_node")).toBe(true);
    // One pair (human@kernel, no local node): once by the rows' wake-ladder view, once by the route's label.
    expect(small.attention).toBe(2);
    expect(large.attention).toBe(small.attention);
    expect(small.whoami).toBeGreaterThan(0);
    expect(large.whoami).toBe(small.whoami);
  });
});

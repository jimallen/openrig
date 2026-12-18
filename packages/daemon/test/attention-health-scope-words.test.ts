import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { requirePresent } from "./helpers/require-present.js";
// workspaces-9cx (1) — the Feed's health update scope is daemon prose the TUI prints as served. It named a seat by its rig and node
// ULIDs ("instance health · seat / 01M7WME0… / 01M7WME0…"); an operator reads names. Each scope kind is worded from the records the
// daemon already holds: the seat's session, the rig's name, the project and mission ids (already names). An id that no record names
// any more is shown with that said, never silently, so a removed seat is still findable.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { HealthProjectionService, type HealthDetectorObservation } from "../src/domain/health/health-detectors.js";
import type { HealthScope } from "../src/domain/health/health-projection.js";
import { attentionRoutes } from "../src/routes/attention.js";
import { SqliteAttentionBoard } from "../src/adapters/sqlite-attention-board.js";
import type { AttentionRead } from "../src/attention-surface.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { countingOfRigs, inventoryOver } from "./helpers/seat-inventory.js";
import { systemClock } from "../src/adapters/system-clock.js";

// verify-sec (9cx review): count the seat-inventory builds the route makes. The wrapper passes every call through unchanged.
const inventoryBuilds = vi.hoisted(() => ({ count: 0 }));

// ULID-shaped ids, as the live daemon writes them: the defect was these reaching the screen.
const RIG = "01M7WME022TAH1G2FZXAQXVZ6B";
const WORKER = "01M7WME026WGXK55FC6HH26SPQ";
const NEVER_LAUNCHED = "01M7WME02AQ3V9X1M5RZJ0K7TE";
const REMOVED_SEAT = "01M7WME02FZ8D4N6B2HC1Y3W9X";
const REMOVED_RIG = "01M7WME02KT5P7Q2R9S3V6W8YA";

let db: Database.Database;
beforeEach(() => {
  db = createDb();
  migrate(db, ALL_MIGRATIONS);
  db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(RIG, "refused-rig");
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)").run(WORKER, RIG, "work.worker", "stub");
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status, created_at) VALUES (?, ?, ?, 'running', 'ready', datetime('now'))")
    .run(`s-${WORKER}`, WORKER, "work-worker@refused-rig");
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)").run(NEVER_LAUNCHED, RIG, "work.spare", "stub");
});
afterEach(() => db.close());

function observation(scope: HealthScope, key: string): HealthDetectorObservation {
  const at = new Date().toISOString();
  return { kind: "context-pressure", scope, episodeKey: key, episodeStartedAt: at, lastObservedAt: at, sourceName: "labelled fixture", continuity: null,
    source: { query: { source: "context-usage", startedAt: at, endedAt: at, limit: 100, retentionSeconds: 600 },
      freshness: { state: "fresh", evaluatedAt: at, newestSourceAt: at, maxAgeSeconds: 600, ageSeconds: 0 },
      evidence: [{ type: "context-usage", sourceOrder: 1, observedAt: at, nodeId: mintNodeId("fixture"), sessionId: "fixture", usedPercentage: 99, available: true, fresh: true }],
      omitted: { outOfWindow: 0, missingTimestamp: 0, sourceMismatch: 0, truncated: 0, retentionClipped: false } } };
}

async function scopes(...scoped: HealthScope[]): Promise<string[]> {
  const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
  const service = new HealthProjectionService([{ read: () => scoped.map((s, i) => observation(s, `episode-${String(i)}`)) }], undefined, undefined, systemClock);
  const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
  app.use("*", async (c, next) => {
    c.set("queueRepo", queue);
    c.set("attentionBoard", new SqliteAttentionBoard(db));
    c.set("seatInventory", countingOfRigs(inventoryOver(db), () => { inventoryBuilds.count++; }));
    c.set("healthProjection", service);
    c.set("settingsStore", { resolveOne: () => ({ value: "/nonexistent-9cx-workspace/workspace.yaml" }) });
    await next();
  });
  app.route("/api/attention", attentionRoutes());
  const read = (await (await app.request("/api/attention")).json()) as AttentionRead;
  expect(read.sources.find((s) => s.source === "health")?.state, JSON.stringify(read.sources)).not.toBe("unavailable");
  const health = read.items.filter((i) => i.id.startsWith("health:"));
  expect(health, "one health item per scope").toHaveLength(scoped.length);
  return health.map((i) => i.scope).sort();
}

it("a seat's health scope names the seat by its session, not by its rig and node ids", async () => {
  expect(await scopes({ type: "seat", rigId: mintRigId(RIG), seatId: WORKER })).toEqual(["instance health · seat work-worker@refused-rig"]);
});

it("names health scopes through the injected board read model", async () => {
  const name = vi.spyOn(SqliteAttentionBoard.prototype, "rigName").mockReturnValue("from-board-port");
  try {
    expect(await scopes({ type: "rig", rigId: mintRigId(RIG) })).toEqual(["instance health · rig from-board-port"]);
    expect(name).toHaveBeenCalledWith(RIG);
  } finally { name.mockRestore(); }
});

it("a rig's health scope names the rig", async () => {
  expect(await scopes({ type: "rig", rigId: mintRigId(RIG) })).toEqual(["instance health · rig refused-rig"]);
});

it("keeps informational health records out of the attention feed", async () => {
  const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
  const service = new HealthProjectionService([{ read: () => [observation({ type: "rig", rigId: mintRigId(RIG) }, "material")] }], undefined, undefined, systemClock);
  const material = requirePresent(service.records()[0]);
  vi.spyOn(service, "records").mockReturnValue([material, { ...material, id: "informational", severity: "info" }]);
  const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
  app.use("*", async (c, next) => {
    c.set("queueRepo", queue);
    c.set("attentionBoard", new SqliteAttentionBoard(db));
    c.set("seatInventory", inventoryOver(db));
    c.set("healthProjection", service);
    c.set("settingsStore", { resolveOne: () => ({ value: "/nonexistent-9cx-workspace/workspace.yaml" }) });
    await next();
  });
  app.route("/api/attention", attentionRoutes());
  const read = (await (await app.request("/api/attention")).json()) as AttentionRead;
  expect(read.sources.find((source) => source.source === "health")?.state).toBe("available");
  expect(read.items.filter((item) => item.id.startsWith("health:")).map((item) => item.id)).toEqual([`health:${material.id}`]);
});

it("a seat with no session yet is named by its member id in its rig", async () => {
  expect(await scopes({ type: "seat", rigId: mintRigId(RIG), seatId: NEVER_LAUNCHED })).toEqual(["instance health · seat work.spare in rig refused-rig"]);
});

it("an id no record names any more is shown, and says so", async () => {
  expect(await scopes({ type: "seat", rigId: mintRigId(RIG), seatId: REMOVED_SEAT }, { type: "rig", rigId: mintRigId(REMOVED_RIG) })).toEqual([
    `instance health · rig ${REMOVED_RIG} (not in the rig records)`,
    `instance health · seat ${REMOVED_SEAT} (not in the seat records) in rig refused-rig`,
  ]);
});

it("instance, mission and slice scopes are labelled by kind", async () => {
  expect(await scopes(
    { type: "instance", instanceId: "/home/op/.openrig" },
    { type: "mission", projectId: "acme", missionId: "release" },
    { type: "slice", projectId: "acme", missionId: "release", sliceId: "story" },
  )).toEqual([
    "instance health · instance /home/op/.openrig",
    "instance health · project acme · mission release",
    "instance health · project acme · mission release · slice story",
  ]);
});

it("verify-sec: the seat names for every rig the scopes name come from one inventory build, however many rigs there are", async () => {
  const rigs = Array.from({ length: 6 }, (_, i) => `01M7WME03${String(i)}RIGXXXXXXXXXXXXXX`);
  rigs.forEach((rigId, i) => {
    db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(rigId, `rig-${String(i)}`);
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)").run(`${rigId}-seat`, rigId, "work.worker", "stub");
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status, created_at) VALUES (?, ?, ?, 'running', 'ready', datetime('now'))")
      .run(`s-${rigId}`, `${rigId}-seat`, `work-worker@rig-${String(i)}`);
  });
  inventoryBuilds.count = 0;
  expect(await scopes({ type: "seat", rigId: mintRigId(RIG), seatId: WORKER })).toEqual(["instance health · seat work-worker@refused-rig"]);
  const oneRig = inventoryBuilds.count;
  inventoryBuilds.count = 0;
  expect(await scopes(...rigs.map((rigId): HealthScope => ({ type: "seat", rigId: mintRigId(rigId), seatId: `${rigId}-seat` }))))
    .toEqual(rigs.map((_, i) => `instance health · seat work-worker@rig-${String(i)}`).sort());
  const sixRigs = inventoryBuilds.count;
  expect([oneRig, sixRigs], "inventory builds for a request naming 1 rig, then 6").toEqual([oneRig, oneRig]);
  expect(oneRig).toBeGreaterThanOrEqual(1);
  expect(oneRig).toBeLessThanOrEqual(2);
});

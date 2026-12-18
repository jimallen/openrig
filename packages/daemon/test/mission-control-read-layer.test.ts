import { clockReading } from "./helpers/clock-reading.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { composeMissionControlFleetCliCapability } from "../src/adapters/sqlite-mission-control-fleet-composition.js";
import { composeViewProjector } from "../src/adapters/sqlite-custom-views.js";
import { SqliteStreamItems } from "../src/adapters/sqlite-stream-items.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { streamItemsSchema } from "../src/db/migrations/023_stream_items.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { viewsCustomSchema } from "../src/db/migrations/030_views_custom.js";
import { rigArchiveSchema } from "../src/db/migrations/042_rig_archive.js";
import { EventBus } from "../src/domain/event-bus.js";
import { sqliteQueuePorts, composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { StreamStore } from "../src/domain/stream-store.js";
import type { ViewProjector } from "../src/domain/view-projector.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import {
  MissionControlReadLayer,
  MISSION_CONTROL_VIEWS,
  type CompactStatusRow,
} from "../src/domain/mission-control/mission-control-read-layer.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

describe("MissionControlReadLayer (PL-005 Phase A; 7 views)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let queueRepo: ComposedQueueRepository;
  let viewProjector: ViewProjector;
  let streamStore: StreamStore;
  let readLayer: MissionControlReadLayer;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      coreSchema, eventsSchema, streamItemsSchema,
      queueItemsSchema, queueTransitionsSchema, viewsCustomSchema, rigArchiveSchema,
    ]);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    bus = new EventBus(new SqliteRigEventLog(db));
    queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    viewProjector = composeViewProjector(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, { clock: systemClock });
    streamStore = new StreamStore(new SqliteStreamItems(db, bus, nodeMonotonicClock), bus);
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const fleetCli = composeMissionControlFleetCliCapability({ clock: clockReading(() => new Date()), queueItems: new SqliteQueueItems(db), db, eventBus: bus, rigRepo });
    readLayer = new MissionControlReadLayer({ clock: clockReading(() => new Date()),
      queueRepo,
      viewProjector,
      streamStore,
      fleetCliCapability: fleetCli,
      // V0.3.1 slice 05 kernel-rig-as-default — the ReadLayer's
      // defaultOperatorSession is now injected from the resolved
      // workspace.operator_seat_name setting (rather than a hardcoded
      // constant). Existing fixtures use "human-operator@kernel" as the
      // destinationSession; preserve that here so the fixture data
      // and the my-queue routing align. Production startup.ts injects
      // the SettingsStore-resolved value.
      defaultOperatorSession: "human-operator@kernel",
    });
  });

  afterEach(() => db.close());

  it("readView returns a result for all 7 views (no throw, structurally valid)", async () => {
    for (const viewName of MISSION_CONTROL_VIEWS) {
      const result = await readLayer.readView(viewName);
      expect(result.viewName).toBe(viewName);
      expect(Array.isArray(result.rows)).toBe(true);
      expect(typeof result.meta.rowCount).toBe("number");
    }
  });

  it("9-FIELD CONTENT MODEL: every row across every view exposes all 9 fields", async () => {
    // Seed varied content so every view has at least one row.
    await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "human-operator@kernel",
      body: "needs human approval",
      tier: "human-gate",
      summary: "test summary (FR-4 human-routed fixture)",
      evidenceRef: "proof/test-evidence.md",
    });
    await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "agent@rig",
      body: "agent task",
      priority: "urgent",
    });
    streamStore.emit({
      streamItemId: "stream-1",
      sourceSession: "discovery@rig",
      body: "observation",
    });

    const fields: (keyof CompactStatusRow)[] = [
      "rigOrMissionName",
      "currentPhase",
      "state",
      "nextAction",
      "pendingHumanDecision",
      "readCost",
      "lastUpdate",
      "confidenceFreshness",
      "evidenceLink",
    ];

    for (const viewName of MISSION_CONTROL_VIEWS) {
      const result = await readLayer.readView(viewName);
      for (const row of result.rows) {
        for (const field of fields) {
          expect(field in row).toBe(true);
        }
      }
    }
  });

  it("my-queue filters to operator's human-gate items only", async () => {
    await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "human-operator@kernel",
      body: "for the operator",
      tier: "human-gate",
      summary: "test summary (FR-4 human-routed fixture)",
      evidenceRef: "proof/test-evidence.md",
    });
    await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "agent@rig",
      body: "not human-gate",
    });
    await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "human-operator@kernel",
      summary: "test summary (FR-4 human-routed fixture)",
      evidenceRef: "proof/test-evidence.md",
      body: "non-human-gate from operator",
    });
    const result = await readLayer.readView("my-queue");
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.rigOrMissionName).toBe("human-operator@kernel");
  });

  it("qitem-backed rows preserve the queue body for phone human-gate decisions", async () => {
    await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "human-operator@kernel",
      body: "Approve the release candidate after checking the phone notification path.",
      tier: "human-gate",
      summary: "test summary (FR-4 human-routed fixture)",
      evidenceRef: "proof/test-evidence.md",
    });

    const result = await readLayer.readView("my-queue");
    const row = must(result.rows[0]);
    expect(row.qitemBody).toBe("Approve the release candidate after checking the phone notification path.");
    expect(row.qitemSummary).toContain("Approve the release candidate");
  });

  it("OF-146: a qitem whose saved tags cannot be read keeps its `unreadable` marker on the row; a readable row carries none", async () => {
    const damaged = await queueRepo.create({
      sourceSession: "src@rig", destinationSession: "human-operator@kernel", body: "Choose the cover", tier: "human-gate",
      summary: "damaged fixture", evidenceRef: "proof/damaged.md", tags: ["project:alpha"],
    });
    const healthy = await queueRepo.create({
      sourceSession: "src@rig", destinationSession: "human-operator@kernel", body: "Pick the font", tier: "human-gate",
      summary: "healthy fixture", evidenceRef: "proof/healthy.md", tags: ["project:alpha"],
    });
    db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run("{not json", damaged.qitemId);

    for (const view of ["my-queue", "human-gate", "active-work"] as const) {
      const rows: CompactStatusRow[] = (await readLayer.readView(view)).rows;
      expect(rows.map((r) => r.qitemId).sort(), view).toEqual([damaged.qitemId, healthy.qitemId].sort());
      expect(rows.find((r) => r.qitemId === damaged.qitemId)?.unreadable, view).toEqual(["tags"]);
      expect("unreadable" in must(rows.find((r) => r.qitemId === healthy.qitemId)), view).toBe(false);
    }
  });

  it("OF-146: recent-ships keeps the `unreadable` marker on a finished qitem whose saved tags cannot be read", async () => {
    const damaged = await queueRepo.create({ sourceSession: "src@rig", destinationSession: "dev@rig", body: "Shipped work", summary: "damaged fixture", tags: ["project:alpha"] });
    const healthy = await queueRepo.create({ sourceSession: "src@rig", destinationSession: "dev@rig", body: "Shipped fine", summary: "healthy fixture", tags: ["project:alpha"] });
    db.prepare("UPDATE queue_items SET state = 'done', tags = CASE qitem_id WHEN ? THEN ? ELSE tags END").run(damaged.qitemId, "{not json");
    const rows: CompactStatusRow[] = (await readLayer.readView("recent-ships")).rows;
    expect(rows.map((r) => r.qitemId).sort()).toEqual([damaged.qitemId, healthy.qitemId].sort());
    expect(rows.find((r) => r.qitemId === damaged.qitemId)?.unreadable).toEqual(["tags"]);
    expect("unreadable" in must(rows.find((r) => r.qitemId === healthy.qitemId))).toBe(false);
  });

  it("recent-ships caps at 10", async () => {
    for (let i = 0; i < 15; i++) {
      const created = await queueRepo.create({
        sourceSession: "src@rig",
        destinationSession: "agent@rig",
        body: `ship ${String(i)}`,
      });
      queueRepo.update({
        qitemId: created.qitemId,
        actorSession: "agent@rig",
        state: "done",
        closureReason: "no-follow-on",
      });
    }
    const result = await readLayer.readView("recent-ships");
    expect(result.rows).toHaveLength(10);
  });

  it("active-work sorts priority-first (critical > high > routine > background)", async () => {
    await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x", priority: "routine" });
    await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x", priority: "critical" });
    const high = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x", priority: "routine" });
    db.prepare("UPDATE queue_items SET priority = 'high' WHERE qitem_id = ?").run(high.qitemId);
    const result = await readLayer.readView("active-work");
    expect(result.rows[0]?.confidenceFreshness).toBe("critical");
    expect(result.rows[1]?.confidenceFreshness).toBe("high");
    expect(result.rows[2]?.confidenceFreshness).toBe("routine");
  });

  it.each(["active-work", "recent-ships"] as const)("%s orders queue timestamps by instant", async (view) => {
    const earlier = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "earlier" });
    const later = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "later" });
    const state = view === "recent-ships" ? "done" : "pending";
    const set = db.prepare("UPDATE queue_items SET state = ?, ts_updated = ? WHERE qitem_id = ?");
    set.run(state, "2026-11-24T11:00:00.000Z", earlier.qitemId);
    set.run(state, "2026-11-24 12:00:00", later.qitemId);
    const rows = (await readLayer.readView(view)).rows;
    expect(rows.map((row) => row.qitemId)).toEqual(view === "active-work" ? [earlier.qitemId, later.qitemId] : [later.qitemId, earlier.qitemId]);
  });

  it("recent-observations reads from stream_items (PL-004 Phase A daemon-backed source)", async () => {
    streamStore.emit({
      streamItemId: "stream-1",
      sourceSession: "discovery@rig",
      body: "observation 1",
      hintType: "feature-request",
    });
    streamStore.emit({
      streamItemId: "stream-2",
      sourceSession: "discovery@rig",
      body: "observation 2",
    });
    const result = await readLayer.readView("recent-observations");
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]?.rigOrMissionName).toBe("discovery@rig");
  });

  it("recent-observations returns the newest bounded page when item count exceeds limit (#489)", async () => {
    // RECENT_OBSERVATIONS_LIMIT is 50. Emit 60 items.
    for (let i = 1; i <= 60; i++) {
      streamStore.emit({
        streamItemId: `stream-${String(i).padStart(3, "0")}`,
        sourceSession: `discovery-${String(i)}@rig`,
        body: `observation ${String(i)}`,
      });
    }
    const result = await readLayer.readView("recent-observations");
    expect(result.rows).toHaveLength(50);
    // The items returned should be the latest 50 (items 11 to 60)
    // Preserving chronological order (direction: "latest" reverses the DESC query)
    expect(result.rows[0]?.rawSourceRef).toBe("stream-011");
    expect(result.rows[0]?.rigOrMissionName).toBe("discovery-11@rig");
    expect(result.rows[49]?.rawSourceRef).toBe("stream-060");
    expect(result.rows[49]?.rigOrMissionName).toBe("discovery-60@rig");
  });

  it("fleet view reports unobserved CLI capabilities without claiming stale versions", async () => {
    const result = await readLayer.readView("fleet");
    expect(result.viewName).toBe("fleet");
    expect(typeof result.meta.rowCount).toBe("number");
    expect(result.rows[0]?.confidenceFreshness).toBe("unknown");
    expect(result.meta.rigsRunningStaleCli).toBe(0);
    expect(result.meta.rigsWithUnknownCliCapabilities).toBe(1);
    expect(result.meta.degradedFields).toBeUndefined();
  });
});

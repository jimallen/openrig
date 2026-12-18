import { clockReading } from "./helpers/clock-reading.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { missionControlActionsSchema } from "../src/db/migrations/037_mission_control_actions.js";
import { EventBus } from "../src/domain/event-bus.js";
import { sqliteQueuePorts, composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlNotificationDispatcher } from "../src/domain/mission-control/notification-dispatcher.js";
import type {
  NotificationAdapter,
  NotificationDeliveryResult,
  NotificationPayload,
} from "../src/domain/mission-control/notification-adapter-types.js";
import { SqliteMissionControlActionStore } from "../src/adapters/sqlite-mission-control-action-store.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteMissionControlWriteStore } from "../src/adapters/sqlite-mission-control-write-store.js";
import { must } from "./helpers/must.js";

class FakeAdapter implements NotificationAdapter {
  readonly mechanism = "fake";
  readonly target = "fake://test";
  calls: NotificationPayload[] = [];
  nextResult: NotificationDeliveryResult = { ok: true, ack: "fake-ok" };
  send(payload: NotificationPayload): Promise<NotificationDeliveryResult> {
    this.calls.push(payload);
    return Promise.resolve(this.nextResult);
  }
}

describe("MissionControlNotificationDispatcher (PL-005 Phase B)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let queueRepo: ComposedQueueRepository;
  let adapter: FakeAdapter;
  let dispatcher: MissionControlNotificationDispatcher;

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, missionControlActionsSchema]);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    bus = new EventBus(new SqliteRigEventLog(db));
    queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    adapter = new FakeAdapter();
    dispatcher = new MissionControlNotificationDispatcher({ clock: clockReading(() => new Date()), queueItems: sqliteQueuePorts(db).items, eventBus: bus, adapter });
    dispatcher.start();
  });

  afterEach(() => {
    dispatcher.stop();
    db.close();
  });

  it("dispatches on human-gate qitem arrival (mandatory trigger)", async () => {
    await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "human-operator@kernel",
      body: "needs human approval",
      tier: "human-gate",
      summary: "test summary (FR-4 human-routed fixture)",
      evidenceRef: "proof/test-evidence.md",
    });
    // Yield event loop so dispatcher's async handler completes.
    await new Promise((r) => setTimeout(r, 10));
    expect(adapter.calls).toHaveLength(1);
    expect(must(adapter.calls[0]).title).toContain("human-gate");
    expect(must(adapter.calls[0]).tags).toContain("human-gate");
  });

  it("uses injected Queue message facts for human gates, missing rows and other tiers", async () => {
    dispatcher.stop();
    let mode: "gate" | "missing" | "routine" = "gate";
    dispatcher = new MissionControlNotificationDispatcher({ clock: clockReading(() => new Date()),
      queueItems: { messageOf: id => mode === "missing" ? null : {
        qitemId: id, sourceSession: "fake-sender@rig", destinationSession: "fake-owner@rig",
        tier: mode === "gate" ? "human-gate" : null, body: "fake port body",
      } },
      eventBus: bus,
      adapter,
    });
    dispatcher.start();
    const created = await queueRepo.create({ sourceSession: "src@rig", destinationSession: "agent@rig", body: "actual row", nudge: false });
    await new Promise((r) => setTimeout(r, 10));
    expect(adapter.calls).toHaveLength(1);
    expect(must(adapter.calls[0]).body).toContain(`New human-gate qitem ${created.qitemId} from fake-sender@rig → fake-owner@rig`);
    expect(must(adapter.calls[0]).body).toContain("fake port body");
    for (const next of ["missing", "routine"] as const) {
      mode = next;
      await queueRepo.create({ sourceSession: "src@rig", destinationSession: "agent@rig", body: next, nudge: false });
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(adapter.calls).toHaveLength(1);
  });

  it("includes a Mission Control deep link for human-gate qitem notifications", async () => {
    dispatcher.stop();
    dispatcher = new MissionControlNotificationDispatcher({ clock: clockReading(() => new Date()),
      queueItems: sqliteQueuePorts(db).items,
      eventBus: bus,
      adapter,
      missionControlBaseUrl: "http://100.95.124.51:18437",
    });
    dispatcher.start();

    const created = await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "human-operator@kernel",
      body: "needs human approval",
      tier: "human-gate",
      summary: "test summary (FR-4 human-routed fixture)",
      evidenceRef: "proof/test-evidence.md",
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(must(adapter.calls[0]).qitemRef).toBe(
      `http://100.95.124.51:18437/mission-control?view=human-gate&qitem=${encodeURIComponent(created.qitemId)}`,
    );
  });

  it("does NOT dispatch on non-human-gate qitem arrival", async () => {
    await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "agent@rig",
      body: "agent task",
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(adapter.calls).toHaveLength(0);
  });

  it("does NOT dispatch on action_executed by default (verb-completion opt-in)", async () => {
    const created = await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "human@rig",
      body: "x",
      tier: "human-gate",
      summary: "test summary (FR-4 human-routed fixture)",
      evidenceRef: "proof/test-evidence.md",
    });
    await new Promise((r) => setTimeout(r, 10));
    adapter.calls.length = 0;
    const actionLog = new MissionControlActionLog(new SqliteMissionControlActionStore(db));
    const writeContract = new MissionControlWriteContract({ clock: clockReading(() => new Date()), store: new SqliteMissionControlWriteStore({ db, eventBus: bus, queueRepo, actionLog }), queueRepo: queueRepo });
    await writeContract.act({ verb: "approve", qitemId: created.qitemId, actorSession: "human@rig" });
    await new Promise((r) => setTimeout(r, 10));
    expect(adapter.calls).toHaveLength(0);
  });

  it("DOES dispatch on action_executed when includeVerbCompletion=true", async () => {
    dispatcher.stop();
    const dispatcher2 = new MissionControlNotificationDispatcher({ clock: clockReading(() => new Date()),
      queueItems: sqliteQueuePorts(db).items,
      eventBus: bus,
      adapter,
      includeVerbCompletion: true,
    });
    dispatcher2.start();
    const created = await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "human@rig",
      body: "x",
      tier: "human-gate",
      summary: "test summary (FR-4 human-routed fixture)",
      evidenceRef: "proof/test-evidence.md",
    });
    await new Promise((r) => setTimeout(r, 10));
    adapter.calls.length = 0;
    const actionLog = new MissionControlActionLog(new SqliteMissionControlActionStore(db));
    const writeContract = new MissionControlWriteContract({ clock: clockReading(() => new Date()), store: new SqliteMissionControlWriteStore({ db, eventBus: bus, queueRepo, actionLog }), queueRepo: queueRepo });
    await writeContract.act({ verb: "approve", qitemId: created.qitemId, actorSession: "human@rig" });
    await new Promise((r) => setTimeout(r, 10));
    const verbCalls = adapter.calls.filter((c) => c.title.includes("verb completed"));
    expect(verbCalls).toHaveLength(1);
    dispatcher2.stop();
  });

  it("emits mission_control.notification_sent on success", async () => {
    const events: { type: string }[] = [];
    bus.subscribe((e) => events.push(e));
    await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "human@rig",
      body: "x",
      tier: "human-gate",
      summary: "test summary (FR-4 human-routed fixture)",
      evidenceRef: "proof/test-evidence.md",
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(events.find((e) => e.type === "mission_control.notification_sent")).toBeDefined();
  });

  it("emits mission_control.notification_failed when adapter returns ok=false (best-effort; underlying action proceeds)", async () => {
    adapter.nextResult = { ok: false, error: "ntfy POST 503" };
    const events: { type: string }[] = [];
    bus.subscribe((e) => events.push(e));
    const created = await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "human@rig",
      body: "x",
      tier: "human-gate",
      summary: "test summary (FR-4 human-routed fixture)",
      evidenceRef: "proof/test-evidence.md",
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(events.find((e) => e.type === "mission_control.notification_failed")).toBeDefined();
    // Underlying queue item is still present (notification failure doesn't undo durable mutations).
    expect(queueRepo.getById(created.qitemId)).not.toBeNull();
  });

  it("dedups same qitem (no duplicate notification on re-emit)", async () => {
    const created = await queueRepo.create({
      sourceSession: "src@rig",
      destinationSession: "human@rig",
      body: "x",
      tier: "human-gate",
      summary: "test summary (FR-4 human-routed fixture)",
      evidenceRef: "proof/test-evidence.md",
    });
    await new Promise((r) => setTimeout(r, 10));
    // Re-emit a synthetic queue.created event for same qitem (defensive dedup).
    bus.emit({
      type: "queue.created",
      qitemId: created.qitemId,
      sourceSession: "src@rig",
      destinationSession: "human@rig",
      priority: "routine",
      tier: "human-gate",
      summary: null,
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(adapter.calls).toHaveLength(1);
  });

  it("sendTest dispatches synthetic notification through adapter", async () => {
    const result = await dispatcher.sendTest();
    expect(result.ok).toBe(true);
    expect(result.mechanism).toBe("fake");
    expect(adapter.calls).toHaveLength(1);
    expect(must(adapter.calls[0]).title).toContain("test");
  });
});

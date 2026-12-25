import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { clockReading } from "./helpers/clock-reading.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { composeMissionControlFleetCliCapability } from "../src/adapters/sqlite-mission-control-fleet-composition.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { sqliteQueuePorts, composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { storedInstantOf } from "../src/domain/time-values.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { createStuckSweepStatus, runStuckSweep } from "../src/domain/queue/queue-stuck-sweep.js";
import { composeIdleGateQitemPolicy } from "../src/adapters/sqlite-policy-composition.js";
import type { PolicyJob } from "../src/domain/policies/types.js";
import type { ArbitratedSeatState } from "../src/domain/activity-taxonomy.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

// Same day, but the SQLite spelling is one hour later: lexicographic order is reversed.
const older = "2026-01-01T10:00:00.000Z";
const newer = "2026-01-01 11:00:00";
const seat = "worker@rig";

describe("workspaces-3gvk: mixed queue time representations", () => {
  let db: Database.Database;
  let repo: ComposedQueueRepository;
  beforeEach(() => {
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  });
  afterEach(() => db.close());
  function row(id: string, at: string, tags: string = "[]", destination = seat): void {
    db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body,priority)
      VALUES (?, ?, ?, 'sender@rig', ?, 'pending', ?, 'body', 'routine')`).run(id, at, at, destination, tags);
  }
  it("requires the connection adapter to register the stored-time SQL function", () => {
    const bare = new Database(":memory:");
    try {
      expect(() => bare.prepare("SELECT stored_instant_ms(?)")).toThrow(/no such function/);
      expect((db.prepare("SELECT stored_instant_ms(?) AS at").get(newer) as { at: number }).at).toBe(Date.parse(newer + "Z"));
    } finally { bare.close(); }
  });
  it("positive control: the two spellings have the claimed chronological order", () => {
    expect(Date.parse(older)).toBeLessThan(Date.parse(newer + "Z"));
  });
  it("ISO Z without milliseconds is read by the stored-time mint", () => {
    expect(storedInstantOf("2026-01-01T10:30:00Z")).toBe("2026-01-01T10:30:00.000Z");
  });
  it("bounded queue list orders ISO seconds by instant", () => {
    row("qitem-old", older); row("qitem-middle", "2026-01-01T10:30:00Z"); row("qitem-new", newer);
    expect(repo.list({ limit: 2 }).map((r) => r.qitemId)).toEqual(["qitem-new", "qitem-middle"]);
  });
  it("stuck-sweep dedup compares against the newest closed finding", async () => {
    row("qitem-stuck", "2026-01-01T10:30:00.000Z");
    const tags = JSON.stringify(["stuck-sweep:unclaimed-obligation:qitem-stuck"]);
    row("qitem-old", older, tags); row("qitem-new", newer, tags);
    db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id IN ('qitem-old', 'qitem-new')").run();
    const result = await runStuckSweep({ hostRegistryPath: testHostRegistryPath, loopYield: nodeLoopYield, credentialFiles: NO_CREDENTIAL_FILES, queueRepo: repo, status: createStuckSweepStatus(queueClock(() => new Date())), resolveOrchestrator: () => null,
      isRegisteredHost: () => false, unclaimedAgeMinutes: 60, log: () => { return; }, clock: queueClock(new Date("2026-01-01T13:00:00.000Z")) });
    expect(result.outcome).not.toBe("failed");
    expect(result.findings.filter((f) => f.qitemId === "qitem-stuck" && f.action === "created")).toEqual([]);
  });
  it("stuck-sweep dedup reads an unreadable closed finding as possibly the newest: no duplicate is created", async () => {
    // Fail safe (CoS 08:31Z): a closed finding whose time no reading parses might be newer than the evidence, so it is chosen
    // first and the sweep does not create a second finding over it; an older readable closed finding beside it would allow one.
    row("qitem-stuck", "2026-01-01T10:30:00.000Z");
    const tags = JSON.stringify(["stuck-sweep:unclaimed-obligation:qitem-stuck"]);
    row("qitem-old", older, tags); row("qitem-damaged", "not a time", tags);
    db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id IN ('qitem-old', 'qitem-damaged')").run();
    const result = await runStuckSweep({ hostRegistryPath: testHostRegistryPath, loopYield: nodeLoopYield, credentialFiles: NO_CREDENTIAL_FILES, queueRepo: repo, status: createStuckSweepStatus(queueClock(() => new Date())), resolveOrchestrator: () => null,
      isRegisteredHost: () => false, unclaimedAgeMinutes: 60, log: () => { return; }, clock: queueClock(new Date("2026-01-01T13:00:00.000Z")) });
    expect(result.outcome).not.toBe("failed");
    expect(result.findings.filter((f) => f.qitemId === "qitem-stuck" && f.action === "created")).toEqual([]);
  });
  it.each([false, true])("bounded queue list selects the latest instant (activeFirst=%s)", (activeFirst) => {
    row("qitem-old", older); row("qitem-new", newer);
    const opts = activeFirst ? { activeOnly: true, limit: 1 } : { limit: 1 };
    expect(repo.list(opts)[0]?.qitemId).toBe("qitem-new");
  });
  it("attention cap includes the most recently created request by instant", () => {
    row("qitem-old", older, "[]", "human@kernel"); row("qitem-new", newer, "[]", "human@kernel");
    expect(repo.listAttention({ limit: 1 })[0]?.qitemId).toBe("qitem-new");
  });
  it("bounded undelivered listing selects the oldest failed item by instant", () => {
    row("qitem-old", older); row("qitem-new", newer);
    db.prepare("UPDATE queue_items SET last_nudge_result = 'failed:fixture'").run();
    expect(repo.findUndelivered({ limit: 1 })[0]?.qitemId).toBe("qitem-old");
  });
  it("fleet rollup takes lifecycle and lastUpdate from the newest instant", async () => {
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'rig')").run();
    row("qitem-old", older); row("qitem-new", newer);
    db.prepare("UPDATE queue_items SET state = 'blocked' WHERE qitem_id = 'qitem-new'").run();
    const service = composeMissionControlFleetCliCapability({ clock: clockReading(() => new Date()), queueItems: new SqliteQueueItems(db), db, eventBus: new EventBus(new SqliteRigEventLog(db)), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)) });
    const result = await service.rollupFleet();
    expect(result.rows.find((r) => r.rigName === "rig")).toMatchObject({ lifecycleState: "blocked", lastUpdate: newer });
  });
  it("damaged-tag lookup selects oldest matching row by instant", () => {
    row("qitem-old", older, '["workflow-exception",'); row("qitem-new", newer, '["workflow-exception",');
    expect(sqliteQueuePorts(db).items.damagedTaggedItems({ tags: ["workflow-exception"] })[0]?.qitemId).toBe("qitem-old");
  });
  it("idle-gate wake identifies the oldest pending gate by instant", async () => {
    row("qitem-old", older, JSON.stringify(["gate:guard"])); row("qitem-new", newer, JSON.stringify(["gate:guard"]));
    const activity = { activity: "idle-at-prompt", needsInput: { count: 0, reason: null }, decidedBy: "lifecycle-hooks", changedAt: older } as ArbitratedSeatState;
    const policy = composeIdleGateQitemPolicy({ db, queueItems: sqliteQueuePorts(db).items, queueTransitions: sqliteQueuePorts(db).transitions, watchdogJobs: new SqliteWatchdogJobs(db, systemClock), seatActivity: { getSeatStateBySession: () => activity } });
    const job = { jobId: "job-1", policy: "idle-gate-qitem", target: { session: seat }, intervalSeconds: 30,
      activeWakeIntervalSeconds: 300, scanIntervalSeconds: null, context: {}, lastEvaluationAt: null,
      lastFireAt: null, registeredBySession: "ops@rig", registeredAt: older } as PolicyJob;
    const result = await policy.evaluate(job);
    expect(result.action).toBe("send");
    if (result.action === "send") expect(result.notes?.["qitemId"]).toBe("qitem-old");
  });

  // Placement of a time no reading parses (CoS 08:31Z: chosen per site so each decision fails safe). In a newest-first or
  // oldest-first selection an unreadable time never outranks a readable one; the two oldest-first lookups that name an
  // item for a person to act on (damaged-tag disposition, idle-gate primary) name the unreadable one first, since it may be the oldest.
  const damaged = "not a time";
  it.each([false, true])("unreadable last: bounded queue list keeps the readable item first (activeFirst=%s)", (activeFirst) => {
    row("qitem-readable", older); row("qitem-damaged", damaged);
    expect(repo.list(activeFirst ? { activeOnly: true, limit: 1 } : { limit: 1 })[0]?.qitemId).toBe("qitem-readable");
  });
  it("unreadable last: the attention cap keeps the readable request", () => {
    row("qitem-readable", older, "[]", "human@kernel"); row("qitem-damaged", damaged, "[]", "human@kernel");
    expect(repo.listAttention({ limit: 1 })[0]?.qitemId).toBe("qitem-readable");
  });
  it("unreadable last: the bounded undelivered listing keeps the readable failure", () => {
    row("qitem-readable", older); row("qitem-damaged", damaged);
    db.prepare("UPDATE queue_items SET last_nudge_result = 'failed:fixture'").run();
    expect(repo.findUndelivered({ limit: 1 })[0]?.qitemId).toBe("qitem-readable");
  });
  it("unreadable first: the damaged-tag lookup names the row whose time is unreadable", () => {
    row("qitem-readable", older, '["workflow-exception",'); row("qitem-damaged", damaged, '["workflow-exception",');
    expect(sqliteQueuePorts(db).items.damagedTaggedItems({ tags: ["workflow-exception"] })[0]?.qitemId).toBe("qitem-damaged");
  });
  it("unreadable first: the idle-gate wake names the gate whose time is unreadable", async () => {
    row("qitem-readable", older, JSON.stringify(["gate:guard"])); row("qitem-damaged", damaged, JSON.stringify(["gate:guard"]));
    const activity = { activity: "idle-at-prompt", needsInput: { count: 0, reason: null }, decidedBy: "lifecycle-hooks", changedAt: older } as ArbitratedSeatState;
    const policy = composeIdleGateQitemPolicy({ db, queueItems: sqliteQueuePorts(db).items, queueTransitions: sqliteQueuePorts(db).transitions, watchdogJobs: new SqliteWatchdogJobs(db, systemClock), seatActivity: { getSeatStateBySession: () => activity } });
    const job = { jobId: "job-1", policy: "idle-gate-qitem", target: { session: seat }, intervalSeconds: 30,
      activeWakeIntervalSeconds: 300, scanIntervalSeconds: null, context: {}, lastEvaluationAt: null,
      lastFireAt: null, registeredBySession: "ops@rig", registeredAt: older } as PolicyJob;
    const result = await policy.evaluate(job);
    expect(result.action).toBe("send");
    if (result.action === "send") expect(result.notes?.["qitemId"]).toBe("qitem-damaged");
  });
});

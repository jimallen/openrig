import { clockReading } from "./helpers/clock-reading.js";
import { composeMissionControlFleetCliCapability } from "../src/adapters/sqlite-mission-control-fleet-composition.js";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() { const db = createDb(); opened.push(db); return { db, items: new SqliteQueueItems(db) }; }
function schema(db: ReturnType<typeof createDb>) { db.exec("CREATE TABLE queue_items (qitem_id TEXT, source_session TEXT, destination_session TEXT, state TEXT, ts_updated TEXT, blocked_on TEXT)"); }
function insert(db: ReturnType<typeof createDb>, id: string, time: string | null, state: string, dest = "seat@rig", source = "sender@other") {
  db.prepare("INSERT INTO queue_items VALUES (?, ?, ?, ?, ?, ?)").run(id, source, dest, state, time, state === "blocked" ? "human@host" : null);
}
describe("fleet Queue rollup port", () => {
  it("returns rig rows in instant and descending-ID order while the bounded path excludes null times", () => {
    const { db, items } = fixture(); schema(db);
    insert(db, "a", "2026-01-01T10:00:00Z", "pending"); insert(db, "b", "2026-01-01 10:00:00", "blocked");
    insert(db, "c", "bad", "done"); insert(db, "d", null, "denied"); insert(db, "x", "2027-01-01T00:00:00Z", "failed", "seat@other");
    const facts = items.fleetRigQueueRows("rig", 100);
    expect(facts.map(r => [r.state, r.updatedAt?.text ?? null])).toEqual([["blocked", "2026-01-01 10:00:00"], ["pending", "2026-01-01T10:00:00Z"], ["done", "bad"]]);
    expect(facts[0]).toMatchObject({ destinationSession: "seat@rig", blockedOn: "human@host", updatedAt: storedTimeOf("2026-01-01 10:00:00") });
    expect(items.fleetRigQueueRows("rig", 1)).toHaveLength(1);
    expect(items.fleetRigQueueRows("r_g", 100)).toHaveLength(3);
  });
  it("falls back when a full text window is damaged so older readable work remains visible", () => {
    const { db, items } = fixture(); schema(db);
    for (let i = 0; i < 100; i++) insert(db, `bad-${String(i)}`, `zz-damaged-${String(i)}`, "pending");
    insert(db, "live", "2026-01-01T10:00:00Z", "in-progress");
    insert(db, "zz-null", null, "denied");
    expect(items.fleetRigQueueRows("rig", 100)).toHaveLength(100);
    expect(items.fleetRigQueueRows("rig", 100)[0]).toMatchObject({ state: "in-progress", updatedAt: storedTimeOf("2026-01-01T10:00:00Z") });
    expect(items.fleetRigQueueRows("rig", 100)).toContainEqual({ destinationSession: "seat@rig", state: "denied", updatedAt: null, blockedOn: null });
  });
  it("propagates missing and malformed Queue stores", () => {
    const { db, items } = fixture(); expect(() => items.fleetRigQueueRows("rig", 100)).toThrow();
    db.exec("CREATE TABLE queue_items (broken TEXT)"); expect(() => items.fleetRigQueueRows("rig", 100)).toThrow();
  });
  it("uses injected Queue facts for empty, active, blocked and degraded rollups and propagates errors", () => {
    const { db, items } = fixture(); migrate(db, ALL_MIGRATIONS); const bus = new EventBus(new SqliteRigEventLog(db));
    const read = vi.spyOn(items, "fleetRigQueueRows");
    const service = composeMissionControlFleetCliCapability({ db, eventBus: bus, rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), queueItems: items, clock: clockReading(() => new Date("2026-01-01T12:00:00Z")) });
    const fact = { destinationSession: "seat@rig", state: "pending", updatedAt: storedTimeOf("2026-01-01T10:00:00Z"), blockedOn: null };
    read.mockReturnValue([]); expect(service["summarizeRigQueue"]("rig")).toMatchObject({ activityState: "idle", lastUpdate: "2026-01-01T12:00:00.000Z" });
    read.mockReturnValue([{ ...fact, state: "in-progress" }]); expect(service["summarizeRigQueue"]("rig")).toMatchObject({ activityState: "active", lastUpdate: "2026-01-01T10:00:00Z" });
    read.mockReturnValue([{ ...fact, state: "blocked", blockedOn: "human@host" }]); expect(service["summarizeRigQueue"]("rig")).toMatchObject({ activityState: "blocked", attentionReason: "blocked-on: human@host" });
    read.mockReturnValue([{ ...fact, state: "failed" }]); expect(service["summarizeRigQueue"]("rig")).toMatchObject({ activityState: "degraded" });
    expect(read).toHaveBeenCalledWith("rig", 100); read.mockImplementation(() => { throw new Error("fleet Queue failure"); });
    expect(() => service["summarizeRigQueue"]("rig")).toThrow("fleet Queue failure");
  });
  it("rejects a Queue port from a different connection", () => {
    const { db } = fixture(); const { items } = fixture(); migrate(db, ALL_MIGRATIONS);
    expect(() => composeMissionControlFleetCliCapability({ clock: clockReading(() => new Date()), db, eventBus: new EventBus(new SqliteRigEventLog(db)), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), queueItems: items }))
      .toThrow("MissionControlFleetCliCapability: Queue items must share the same db handle");
  });
  it("removes both raw Queue rollup queries from the fleet consumer", () => {
    const source = readFileSync(new URL("../src/domain/mission-control/mission-control-fleet-cli-capability.ts", import.meta.url), "utf8");
    expect(source).not.toContain("FROM queue_items");
  });
});

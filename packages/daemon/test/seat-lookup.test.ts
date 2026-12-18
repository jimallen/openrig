import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-pocg.9.3 (R1): the contract of the seat lookup port (domain/seat-lookup.ts) over real SQLite (adapters/sqlite-seat-lookup.ts). The four
// statements are the activity routes' own, moved unchanged; each row pins one thing a route used to read off a raw handle.
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { SqliteSeatLookup } from "../src/adapters/sqlite-seat-lookup.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { resolveRigReference } from "../src/domain/rig-ref.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

const closers: (() => void)[] = [];
afterEach(() => { for (const close of closers.splice(0)) close(); });

function world(): { db: Database.Database; rigs: RigRepository; sessions: SessionRegistry; lookup: SqliteSeatLookup } {
  const db = createFullTestDb();
  closers.push(() => db.close());
  return { db, rigs: new RigRepository(new SqliteRigRepositoryRecords(db)), sessions: new SessionRegistry(new SqliteSessionRecords(db)), lookup: new SqliteSeatLookup(db) };
}

describe("workspaces-pocg.9.3: SeatLookup over SQLite", () => {
  it("latestSessionOfSeat answers the newest session by id whatever its status, and undefined for a seat with none", () => {
    const { rigs, sessions, lookup } = world();
    const rig = rigs.createRig("lookup-latest");
    const node = rigs.addNode(rig.id, mintLogicalId("dev.a"), { runtime: "claude-code" });
    expect(lookup.latestSessionOfSeat(node.id)).toBeUndefined();
    const first = sessions.registerSession(node.id, mintSessionName("dev-a@lookup-latest"));
    forceSessionStatus(sessions, first.id, "running");
    const second = sessions.registerSession(node.id, mintSessionName("dev-a2@lookup-latest"));
    forceSessionStatus(sessions, second.id, "exited");
    expect(lookup.latestSessionOfSeat(node.id)).toEqual({ id: second.id, sessionName: "dev-a2@lookup-latest", status: "exited" });
    expect(lookup.latestSessionOfSeat(mintNodeId("no-such-node"))).toBeUndefined();
  });

  it("rigRefs resolves exact id first and unarchived names only; rigNames lists distinct unarchived names ascending", () => {
    const { rigs, lookup } = world();
    rigs.createRig("zeta");
    const alpha = rigs.createRig("alpha");
    const archived = rigs.createRig("archived-only");
    rigs.archiveRig(archived.id);
    rigs.createRig("Mid");
    expect(resolveRigReference(lookup.rigRefs, "alpha")).toMatchObject({ kind: "found", rig: { id: alpha.id, name: "alpha" } });
    expect(resolveRigReference(lookup.rigRefs, alpha.id)).toMatchObject({ kind: "found", rig: { id: alpha.id, name: "alpha" } });
    expect(resolveRigReference(lookup.rigRefs, "ALPHA")).toEqual({ kind: "not_found" });
    expect(resolveRigReference(lookup.rigRefs, "archived-only")).toEqual({ kind: "not_found" });
    expect(resolveRigReference(lookup.rigRefs, "nope")).toEqual({ kind: "not_found" });
    expect(lookup.rigNames()).toEqual(["Mid", "alpha", "zeta"]);
  });

  it("runningSeatsOfRigId lists only that exact rig id's seats whose NEWEST session is running", () => {
    const { rigs, sessions, lookup } = world();
    const rig = rigs.createRig("lookup-seats");
    const other = rigs.createRig("lookup-other");
    const live = rigs.addNode(rig.id, mintLogicalId("dev.live"), { runtime: "claude-code" });
    const ended = rigs.addNode(rig.id, mintLogicalId("dev.ended"), { runtime: "claude-code" });
    const foreign = rigs.addNode(other.id, mintLogicalId("dev.foreign"), { runtime: "claude-code" });
    const liveSession = sessions.registerSession(live.id, mintSessionName("dev-live@lookup-seats"));
    forceSessionStatus(sessions, liveSession.id, "running");
    const endedOld = sessions.registerSession(ended.id, mintSessionName("dev-ended@lookup-seats"));
    forceSessionStatus(sessions, endedOld.id, "running");
    const endedNew = sessions.registerSession(ended.id, mintSessionName("dev-ended2@lookup-seats"));
    forceSessionStatus(sessions, endedNew.id, "exited");
    const foreignSession = sessions.registerSession(foreign.id, mintSessionName("dev-foreign@lookup-other"));
    forceSessionStatus(sessions, foreignSession.id, "running");
    expect(lookup.runningSeatsOfRigId(rig.id)).toEqual([{ nodeId: live.id, logicalId: mintLogicalId("dev.live"), sessionName: "dev-live@lookup-seats" }]);
    expect(lookup.runningSeatsOfRigId(other.id)).toEqual([{ nodeId: foreign.id, logicalId: mintLogicalId("dev.foreign"), sessionName: "dev-foreign@lookup-other" }]);
    expect(lookup.runningSeatsOfRigId(mintRigId("no-such-rig"))).toEqual([]);
  });
});

describe("workspaces-pocg.9.3: createApp hands the activity routes their ports (a route that finds a key missing answers 503, so each key has its own row)", () => {
  const post = (app: { request: (path: string, init?: RequestInit) => Response | Promise<Response> }, path: string) =>
    Promise.resolve(app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));

  it("seatLookup: the parked diagnosis asks it for the rig, and answers rig_not_found with the known names rather than parked_query_unconfigured", async () => {
    const db = createFullTestDb();
    closers.push(() => db.close());
    new RigRepository(new SqliteRigRepositoryRecords(db)).createRig("wired-rig");
    const oracle = new SeatActivityService({ clock: c1SystemClock, tmux: { readPaneLastActivity: () => Promise.resolve(null) }, defaultWindowSeconds: 3 });
    const { app } = createTestApp(db, { activityHookToken: "tok", appDeps: { seatActivityService: oracle, queueRepo: composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock }) } });
    const res = await Promise.resolve(app.request("/api/activity/parked?rig=missing-rig"));
    const body = await res.json() as { code?: string; error?: string };
    expect({ status: res.status, code: body.code }).toEqual({ status: 404, code: "rig_not_found" });
    expect(body.error).toContain("wired-rig");
  });

  // workspaces-06u5 (D3): there is no hook token check now; an empty post reaches body validation (400), not pi_usage_unconfigured (503).
  it("piUsage: a Pi usage post reaches body validation (400) instead of pi_usage_unconfigured (503)", async () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    closers.push(() => db.close());
    const { app } = createTestApp(db);
    const res = await post(app, "/api/activity/pi-usage");
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).not.toContain("pi_usage_unconfigured");
  });


});

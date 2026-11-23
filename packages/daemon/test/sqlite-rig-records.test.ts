// workspaces-pocg.9 U12a-1a: the RigRecords port and its SQLite adapter. One contract table of rows over the real adapter (the port has no fake
// yet: its only consumers, the lifecycle and the spec-source service, are tested over this adapter), the atomicity rows, the same-connection
// guard rows (the adapter's own, the spec-source service's, and the honest "unavailable" shape where the port is not wired).
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { RigLifecycleService } from "../src/domain/rig-lifecycle-service.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { RigSpecSourceService } from "../src/domain/rig-spec-source-service.js";
import { broadcastOver } from "../src/domain/rig-record-lifecycle.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { nodeSpecSourceFiles } from "../src/adapters/node-guarded-file-reader.js";
import { PERMISSIVE_JUDGE_IO } from "./helpers/spec-source-trust.js";

const AUDIT = { operator: "op", operatorIdentity: "claimed:v1", authorizedBy: "trusted_spec_root" } as const;
const GUARD_TEXT = "RigSpecSourceService: eventBus must share the rig repository's db handle";
const ADAPTER_TEXT = "SqliteRigRecords: the rig repository must share the adapter's db handle";
const RECORDS_TEXT = "RigSpecSourceService: rigRecords must share the rig repository's db handle";

const opened: Database.Database[] = [];
function fresh() {
  const db = createFullTestDb();
  opened.push(db);
  const rigRepo = new RigRepository(db);
  return { db, rigRepo, records: new SqliteRigRecords(db, rigRepo) };
}
afterEach(() => { while (opened.length) opened.pop()!.close(); });

const eventsOf = (db: Database.Database, type: string) => db.prepare("SELECT payload FROM events WHERE type = ? ORDER BY seq").all(type) as Array<{ payload: string }>;
/** Replace the events table by one that refuses every row: the write after the record's change fails, so the change must be rolled back. */
const breakEvents = (db: Database.Database) => {
  db.exec("DROP TABLE events");
  db.exec("CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, rig_id TEXT, node_id TEXT, type TEXT NOT NULL CHECK (type = 'never'), payload TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
};

describe("RigRecords over SQLite: what each method commits", () => {
  it("archiveRig writes the flag and its event together; a second archive writes neither", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("a-rig");
    const first = records.archiveRig(rig.id);
    expect(first.changed).toBe(true);
    expect(first.event).toMatchObject({ type: "rig.archived", rigId: rig.id });
    expect(rigRepo.getRigSummaries({ archivedOnly: true }).map((r) => r.id)).toContain(rig.id);
    expect(records.archiveRig(rig.id)).toEqual({ changed: false, event: null });
    expect(eventsOf(db, "rig.archived")).toHaveLength(1);
  });

  it("unarchiveRig writes the event only when the flag changed", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("b-rig");
    records.archiveRig(rig.id);
    expect(records.unarchiveRig(rig.id)).toMatchObject({ ok: true, changed: true, event: { type: "rig.unarchived", rigId: rig.id } });
    expect(records.unarchiveRig(rig.id)).toEqual({ ok: true, changed: false, event: null });
    expect(eventsOf(db, "rig.unarchived")).toHaveLength(1);
    expect(rigRepo.getRigSummaries({ archivedOnly: true })).toEqual([]);
  });

  it("setSpecSource records the path and an event that carries the audit, and reports what was recorded before", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("c-rig");
    const first = records.setSpecSource(rig.id, "/specs/one.yaml", AUDIT);
    expect(first.from).toBeNull();
    expect(first.event).toMatchObject({ type: "rig.spec_source_changed", rigId: rig.id, from: null, to: "/specs/one.yaml", ...AUDIT });
    expect(rigRepo.getRigSpecSource(rig.id)).toBe("/specs/one.yaml");
    const second = records.setSpecSource(rig.id, "/specs/two.yaml", { ...AUDIT, operator: "other" });
    expect(second.from).toBe("/specs/one.yaml");
    expect(JSON.parse(eventsOf(db, "rig.spec_source_changed")[1]!.payload)).toMatchObject({ from: "/specs/one.yaml", to: "/specs/two.yaml", operator: "other" });
  });

  it("setSpecSource over the value already recorded changes nothing and writes no event", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("d-rig");
    records.setSpecSource(rig.id, "/specs/one.yaml", AUDIT);
    expect(records.setSpecSource(rig.id, "/specs/one.yaml", AUDIT)).toEqual({ from: "/specs/one.yaml", event: null });
    expect(eventsOf(db, "rig.spec_source_changed")).toHaveLength(1);
  });
});

describe("RigRecords over SQLite: the change and its event are one commit", () => {
  it("archiveRig: an event that cannot be written leaves the rig unarchived", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("e-rig");
    breakEvents(db);
    expect(() => records.archiveRig(rig.id)).toThrow();
    expect(rigRepo.getRigSummaries({ archivedOnly: true })).toEqual([]);
  });

  it("unarchiveRig: an event that cannot be written leaves the rig archived", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("f-rig");
    records.archiveRig(rig.id);
    breakEvents(db);
    expect(() => records.unarchiveRig(rig.id)).toThrow();
    expect(rigRepo.getRigSummaries({ archivedOnly: true }).map((r) => r.id)).toEqual([rig.id]);
  });

  it("setSpecSource: an event that cannot be written leaves the recorded source as it was", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("g-rig");
    breakEvents(db);
    expect(() => records.setSpecSource(rig.id, "/specs/one.yaml", AUDIT)).toThrow();
    expect(rigRepo.getRigSpecSource(rig.id)).toBeNull();
  });
});

describe("RigRecords over SQLite: deleteRig", () => {
  it("stores rig.deleted FIRST, then removes the rig, and returns the stored event", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("j-rig");
    const event = records.deleteRig(rig.id);
    expect(event).toMatchObject({ type: "rig.deleted", rigId: rig.id });
    expect(rigRepo.getRig(rig.id)).toBeNull();
    const stored = db.prepare("SELECT seq, type FROM events WHERE type = 'rig.deleted'").all() as Array<{ seq: number; type: string }>;
    expect(stored.map((row) => row.seq)).toEqual([event.seq]);
  });

  it("an event that cannot be written leaves the rig in place", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("k-rig");
    breakEvents(db);
    expect(() => records.deleteRig(rig.id)).toThrow();
    expect(rigRepo.getRig(rig.id)).not.toBeNull();
  });

  it("a delete that fails after the event was stored takes the event back with it", () => {
    const { db, rigRepo, records } = fresh();
    const rig = rigRepo.createRig("l-rig");
    db.exec("CREATE TRIGGER refuse_rig_delete BEFORE DELETE ON rigs BEGIN SELECT RAISE(ABORT, 'refused'); END");
    expect(() => records.deleteRig(rig.id)).toThrow(/refused/);
    expect(rigRepo.getRig(rig.id)).not.toBeNull();
    expect(eventsOf(db, "rig.deleted")).toEqual([]);
  });
});

describe("RigLifecycleService: the same-connection guard on rigRecords", () => {
  it("refuses a rigRecords that writes on another connection, and accepts its own", () => {
    const one = fresh();
    const other = fresh();
    const bus = new EventBus(one.db, new SqliteRigEventLog(one.db));
    const build = (rigRecords: SqliteRigRecords) => () => new RigLifecycleService({
      host: fixedHostEnvironment(), db: one.db, rigRepo: one.rigRepo, rigRecords, sessionRegistry: new SessionRegistry(one.db), eventBus: bus,
      discoveryRepo: new SqliteDiscoveryRepository(one.db), queueRepo: new QueueRepository(one.db, bus),
    });
    expect(build(other.records)).toThrow("RigLifecycleService: rigRecords must share the same db handle");
    expect(build(one.records)).not.toThrow();
  });
});

describe("the delete path where the port is not wired, and the services' own guards", () => {
  it("DELETE /api/rigs/:id answers 503 and deletes nothing", async () => {
    const db = createFullTestDb();
    opened.push(db);
    const setup = createTestApp(db, { appDeps: { rigRecords: undefined } });
    const rig = setup.rigRepo.createRig("m-rig");
    const res = await setup.app.request(`/api/rigs/${rig.id}`, { method: "DELETE" });
    expect(res.status).toBe(503);
    expect(setup.rigRepo.getRig(rig.id)).not.toBeNull();
  });
});

describe("RigRecords: the same-connection guards survive", () => {
  it("the adapter refuses a repository on another connection, naming the repository, not the bus", () => {
    const one = fresh();
    const other = fresh();
    expect(() => new SqliteRigRecords(one.db, other.rigRepo)).toThrow(ADAPTER_TEXT);
  });

  it("sharesConnectionWith is true for its own connection and false for any other", () => {
    const one = fresh();
    const other = fresh();
    expect(one.records.sharesConnectionWith(one.db)).toBe(true);
    expect(one.records.sharesConnectionWith(other.db)).toBe(false);
  });

  const service = (rigRepo: RigRepository, rigRecords: SqliteRigRecords | undefined, db: Database.Database) => new RigSpecSourceService({
    rigRepo, rigRecords, broadcast: broadcastOver(new EventBus(db, new SqliteRigEventLog(db))),
    trust: { files: nodeSpecSourceFiles, roots: () => [], io: PERMISSIVE_JUDGE_IO },
  });

  it("the spec-source service refuses a rigRecords that writes on another connection than its repository, naming the records", () => {
    const one = fresh();
    const other = fresh();
    expect(() => service(one.rigRepo, other.records, one.db)).toThrow(RECORDS_TEXT);
    expect(() => service(one.rigRepo, one.records, one.db)).not.toThrow();
  });

  it("the spec-source service refuses an event bus on another connection than its repository, in the same words", () => {
    const one = fresh();
    const other = fresh();
    const onOther = (rigRepo: RigRepository, rigRecords: SqliteRigRecords) => new RigSpecSourceService({
      rigRepo, rigRecords, broadcast: broadcastOver(new EventBus(other.db, new SqliteRigEventLog(other.db))),
      trust: { files: nodeSpecSourceFiles, roots: () => [], io: PERMISSIVE_JUDGE_IO },
    });
    expect(() => onOther(one.rigRepo, one.records)).toThrow(GUARD_TEXT);
  });

  it("broadcastOver reports whether its bus reads on a given connection", () => {
    const one = fresh();
    const other = fresh();
    const broadcast = broadcastOver(new EventBus(one.db, new SqliteRigEventLog(one.db)));
    expect(broadcast.sharesConnectionWith(one.db)).toBe(true);
    expect(broadcast.sharesConnectionWith(other.db)).toBe(false);
  });

  it("where the port is not wired, set answers rig_records_unavailable and records nothing", () => {
    const { db, rigRepo } = fresh();
    const rig = rigRepo.createRig("h-rig");
    const result = service(rigRepo, undefined, db).set({ rigId: rig.id, path: "/specs/one.yaml", operator: "op", operatorIdentity: "claimed:v1", authorizedBy: "trusted_spec_root" });
    expect(result).toMatchObject({ ok: false, code: "rig_records_unavailable" });
    expect(rigRepo.getRigSpecSource(rig.id)).toBeNull();
  });
});

describe("the archive routes where the port is not wired", () => {
  it.each(["archive", "unarchive"] as const)("POST /api/rigs/:id/%s answers 503 and changes nothing", async (verb) => {
    const db = createFullTestDb();
    opened.push(db);
    const setup = createTestApp(db, { appDeps: { rigRecords: undefined } });
    const rig = setup.rigRepo.createRig("i-rig");
    if (verb === "unarchive") setup.rigRepo.archiveRig(rig.id);
    const res = await setup.app.request(`/api/rigs/${rig.id}/${verb}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(res.status).toBe(503);
    expect(setup.rigRepo.getRigSummaries({ archivedOnly: true }).length).toBe(verb === "unarchive" ? 1 : 0);
  });
});

describe("the composition root wires the port (the optional dep must not silently be absent in production)", () => {
  const startup = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
  it("startup builds the adapter over the repository's connection, and hands it to the app", () => {
    expect(startup).toMatch(/new SqliteRigRecords\(db, rigRepo\)/);
    expect(startup).toMatch(/deps\.rigRecords = rigRecords;/);
  });
  it("no domain file builds the adapter (positive control: startup and the test helper do)", () => {
    const domainSources = ["rig-records", "rig-record-lifecycle", "rig-spec-source-service", "rig-lifecycle-service", "rig-teardown"]
      .map((name) => readFileSync(new URL(`../src/domain/${name}.ts`, import.meta.url), "utf8"));
    expect(domainSources.filter((text) => /from "[^"]*sqlite-rig-records[^"]*"/.test(text))).toEqual([]);
    expect(readFileSync(new URL("./helpers/test-app.ts", import.meta.url), "utf8")).toMatch(/new SqliteRigRecords\(/);
  });
});

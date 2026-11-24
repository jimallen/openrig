// workspaces-pocg.9 U12d-3a: the SeatInventory service over the SeatInventoryFacts port and its SQLite adapter, and SeatReader.identityOfAllRigs.
// Rows: the adapter's scopes and orders; one consistent read (a commit by another connection mid-read is not seen); the three reads of a rig agree;
// the identity read the inventory takes from SeatReader (per rig and for every rig); and the census that no database handle and no old function
// name survives in the inventory's source.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteSeatInventoryFacts } from "../src/adapters/sqlite-seat-inventory-facts.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SeatInventoryService } from "../src/domain/node-inventory.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { createFullTestDb, migrationsForFullTestDb } from "./helpers/test-app.js";
import { inventoryOver } from "./helpers/seat-inventory.js";

const opened: Database.Database[] = [];
function fresh() {
  const db = createFullTestDb();
  opened.push(db);
  return { db, rigRepo: new RigRepository(db), registry: new SessionRegistry(db), facts: new SqliteSeatInventoryFacts(db), inventory: inventoryOver(db) };
}
afterEach(() => { while (opened.length) opened.pop()!.close(); vi.restoreAllMocks(); });

const seat = (rigRepo: RigRepository, rigId: ReturnType<RigRepository["createRig"]>["id"], logical: string) =>
  rigRepo.addNode(rigId, mintLogicalId(logical), { role: "worker", runtime: "codex", cwd: "/tmp" });

describe("SeatInventoryFacts over SQLite: scopes and orders", () => {
  it("seatRows covers one rig, a set of rigs, or every rig, each seat once, grouped by rig in creation order", () => {
    const { rigRepo, facts } = fresh();
    const a = rigRepo.createRig("sf-a");
    const b = rigRepo.createRig("sf-b");
    const c = rigRepo.createRig("sf-c");
    seat(rigRepo, a.id, "dev.one"); seat(rigRepo, a.id, "dev.two"); seat(rigRepo, b.id, "dev.three"); seat(rigRepo, c.id, "dev.four");
    expect(facts.seatRows({ rig: a.id }).map((r) => r.logical_id)).toEqual(["dev.one", "dev.two"]);
    const chosen = facts.seatRows({ rigs: [a.id, c.id] });
    expect(chosen).toHaveLength(3);
    expect(chosen.filter((r) => r.rig_id === a.id).map((r) => r.logical_id)).toEqual(["dev.one", "dev.two"]);
    expect(chosen.map((r) => r.rig_id)).toEqual([...chosen.map((r) => r.rig_id)].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));
    expect(chosen.some((r) => r.rig_id === b.id)).toBe(false);
    const all = facts.seatRows("all");
    expect(all.map((r) => r.logical_id).sort()).toEqual(["dev.four", "dev.one", "dev.three", "dev.two"]);
    expect(all.map((r) => r.rig_id)).toEqual([...all.map((r) => r.rig_id)].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));
    expect(facts.seatRows({ rig: mintRigId("nobody") })).toEqual([]);
  });

  it("restoreEvents are only the restore receipts, reconciliations and attempt starts, oldest first; a rig scope narrows them", () => {
    const { db, rigRepo, facts } = fresh();
    const a = rigRepo.createRig("re-a");
    const b = rigRepo.createRig("re-b");
    const put = (rig: string, type: string, node: string | null) => db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, ?, '{}', datetime('now'))").run(rig, node, type);
    put(a.id, "restore.started", null); put(b.id, "restore.started", null); put(a.id, "restore.completed", null); put(a.id, "node.held", "n1"); put(b.id, "restore.completed", null);
    const fleet = facts.restoreEvents();
    expect(fleet.map((e) => e.type)).toEqual(["restore.started", "restore.started", "restore.completed", "restore.completed"]);
    expect(fleet.map((e) => e.seq)).toEqual([...fleet.map((e) => e.seq)].sort((x, y) => x - y));
    expect(facts.restoreEvents(a.id).map((e) => [e.rig_id, e.type])).toEqual([[a.id, "restore.started"], [a.id, "restore.completed"]]);
  });

  it("the held event, the later receipts and the startup failure are the newest of their kind for the seat", () => {
    const { db, rigRepo, facts } = fresh();
    const rig = rigRepo.createRig("he-rig");
    const n = seat(rigRepo, rig.id, "dev.held");
    const put = (type: string, payload: string) => db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, ?, ?, datetime('now'))").run(rig.id, type === "restore.completed" ? null : n.id, type, payload);
    put("node.held", '{"reason":"first"}'); put("node.held", '{"reason":"second"}'); put("node.startup_failed", '{"error":"boom-1"}'); put("node.startup_failed", '{"error":"boom-2"}');
    put("restore.completed", '{"after":1}');
    const held = facts.latestHeldEvent(n.id)!;
    expect(JSON.parse(held.payload)).toEqual({ reason: "second" });
    expect(facts.restoreReceiptsAfter(rig.id, held.seq).map((p): unknown => JSON.parse(p))).toEqual([{ after: 1 }]);
    expect(facts.restoreReceiptsAfter(rig.id, held.seq + 1000)).toEqual([]);
    expect(JSON.parse(facts.latestStartupFailure(rig.id, n.id)!)).toEqual({ error: "boom-2" });
    expect(facts.latestHeldEvent(mintNodeId("nobody"))).toBeNull();
    expect(facts.latestStartupFailure(rig.id, mintNodeId("nobody"))).toBeNull();
  });

  it("nodeIdOf and nodeIdsOfRig name the rig's own seats only", () => {
    const { rigRepo, facts } = fresh();
    const a = rigRepo.createRig("ni-a");
    const b = rigRepo.createRig("ni-b");
    const one = seat(rigRepo, a.id, "dev.one");
    seat(rigRepo, b.id, "dev.one");
    expect(facts.nodeIdOf(a.id, mintLogicalId("dev.one"))).toBe(one.id);
    expect(facts.nodeIdOf(a.id, mintLogicalId("dev.nobody"))).toBeNull();
    expect([...facts.nodeIdsOfRig(a.id).entries()]).toEqual([["dev.one", one.id]]);
  });

  it("the stored workspace block comes back as text, per rig and for every rig; a rig without one is absent", () => {
    // The shared test database omits the workspace column (a declared exclusion); this row needs the production schema.
    const db = createDb();
    opened.push(db);
    migrate(db, ALL_MIGRATIONS);
    const rigRepo = new RigRepository(db);
    const facts = new SqliteSeatInventoryFacts(db);
    const a = rigRepo.createRig("ws-a");
    const b = rigRepo.createRig("ws-b");
    db.prepare("UPDATE rigs SET workspace_json = ? WHERE id = ?").run('{"kind":"x"}', a.id);
    expect(facts.workspaceJson(a.id)).toBe('{"kind":"x"}');
    expect(facts.workspaceJson(b.id)).toBeNull();
    expect([...facts.workspaceJsonOfAllRigs().entries()]).toEqual([[a.id, '{"kind":"x"}']]);
  });
});

describe("SeatInventory: the three reads of a rig agree", () => {
  it("ofAllRigs().get(rig) and ofRigs({rig}).get(rig) equal ofRig(rig), entry for entry", () => {
    const { rigRepo, registry, inventory } = fresh();
    const a = rigRepo.createRig("eq-a");
    const b = rigRepo.createRig("eq-b");
    const x = seat(rigRepo, a.id, "dev.x"); seat(rigRepo, a.id, "dev.y"); const z = seat(rigRepo, b.id, "dev.z");
    registry.registerSession(x.id, mintSessionName("x@eq-a")); registry.registerSession(z.id, mintSessionName("z@eq-b"));
    expect(inventory.ofRig(a.id).length).toBe(2);
    expect(inventory.ofAllRigs().get(a.id)).toEqual(inventory.ofRig(a.id));
    expect(inventory.ofAllRigs().get(b.id)).toEqual(inventory.ofRig(b.id));
    expect(inventory.ofRigs(new Set([a.id])).get(a.id)).toEqual(inventory.ofRig(a.id));
    expect(inventory.ofRigs(new Set())).toEqual(new Map());
  });
});

describe("SeatInventory reads a rig at one moment", () => {
  it("an event another connection commits after the rig's seat rows were read is not seen in any entry", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inventory-snapshot-"));
    const reading = createDb(path.join(dir, "inv.db"));
    const writing = createDb(path.join(dir, "inv.db"));
    try {
      migrate(reading, migrationsForFullTestDb);
      const rig = "R-SNAP";
      reading.prepare("INSERT INTO rigs (id, name) VALUES (?, 'snap')").run(rig);
      reading.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('N1', ?, 'dev.impl')").run(rig);
      reading.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status) VALUES ('S1', 'N1', 'impl@snap', 'exited', 'ready')").run();
      let fired = false;
      // After the seat rows are read, a second connection commits a node.held event: the per-seat held reason is read AFTER the rows, so a torn read shows it.
      const realPrepare = reading.prepare.bind(reading);
      vi.spyOn(reading, "prepare").mockImplementation((sql: string) => {
        const statement = realPrepare(sql);
        if (/FROM nodes n\s+JOIN rigs r ON r\.id = n\.rig_id/.test(sql)) {
          const realAll = statement.all.bind(statement);
          vi.spyOn(statement, "all").mockImplementation((...args: unknown[]) => {
            const rows = realAll(...args);
            if (!fired) { fired = true; writing.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, 'N1', 'node.held', '{\"reason\":\"late\"}', datetime('now'))").run(rig); }
            return rows;
          });
        }
        return statement;
      });
      const service = new SeatInventoryService({ facts: new SqliteSeatInventoryFacts(reading), seats: new SqliteSeatReader(reading) });
      const first = service.ofRig(mintRigId(rig));
      expect(fired).toBe(true);
      expect(first.map((e) => e.heldReason)).toEqual([null]);
      expect(service.ofRig(mintRigId(rig)).map((e) => e.heldReason)).toEqual(["late"]);
    } finally { reading.close(); writing.close(); for (const name of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, name)); fs.rmdirSync(dir); }
  });
});

describe("SeatReader.identityOfAllRigs: the identity the inventory takes", () => {
  it("groups every rig's observations by rig and logical id; a rig with none is absent; it equals identityOfRig per rig", () => {
    const { db, rigRepo, registry } = fresh();
    const a = rigRepo.createRig("id-a");
    const b = rigRepo.createRig("id-b");
    rigRepo.createRig("id-none");
    const x = seat(rigRepo, a.id, "dev.x"); const y = seat(rigRepo, b.id, "dev.y");
    registry.registerSession(x.id, mintSessionName("x@id-a")); registry.registerSession(y.id, mintSessionName("y@id-b"));
    const store = new SeatIdentityStore(db);
    const verdict = (nodeId: typeof x.id, sessionName: string) => ({
      nodeId, verdict: "verified" as const, evidenceSource: null, reason: null,
      evidence: { registeredPane: "%1", observedPid: 1, observedCommand: "codex", matchedLayer: 1 }, sessionName: mintSessionName(sessionName), observedAt: "2026-11-24T00:00:00.000Z",
    });
    store.upsert(verdict(x.id, "x@id-a")); store.upsert(verdict(y.id, "y@id-b"));
    const reader = new SqliteSeatReader(db);
    const all = reader.identityOfAllRigs();
    expect([...all.keys()].sort()).toEqual([a.id, b.id].sort());
    expect(all.get(a.id)?.get(mintLogicalId("dev.x"))).toMatchObject({ verdict: "verified", sessionName: "x@id-a" });
    expect(all.get(b.id)?.get(mintLogicalId("dev.y"))?.evidence).toEqual({ registeredPane: "%1", observedPid: 1, observedCommand: "codex", matchedLayer: 1 });
    expect(all.get(a.id)).toEqual(reader.identityOfRig(a.id));
    expect(all.get(b.id)).toEqual(reader.identityOfRig(b.id));
  });
});

// -- census: nothing in the inventory's source holds a database handle or keeps an old function name --
const SRC = path.join(import.meta.dirname, "..", "src");
const TEST = import.meta.dirname;
const OLD_NAMES = /^(getNodeInventory|getNodeInventoryForAllRigs|getNodeInventoryForRigs|getNodeDetail|getNodeInventoryWithContext|getNodeDetailWithContext|readAssignedWorkBySession)$/;
const tsFiles = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const full = path.join(dir, name);
  return name === "node_modules" ? [] : statSync(full).isDirectory() ? tsFiles(full) : name.endsWith(".ts") ? [full] : [];
});
/** Every identifier or property name in `source` that is one of the old names: code only (comments and strings never count). */
function oldNameSites(source: string, file = "x.ts"): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const visit = (n: ts.Node) => {
    if ((ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) && OLD_NAMES.test(n.text)) hits.push(`${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1} ${n.text}`);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return hits;
}

describe("the seat inventory census (U12d-3a)", () => {
  const sources = [...tsFiles(SRC), ...tsFiles(TEST)];
  it("the detector finds a call and a property of an old name and ignores a comment and a string (positive and negative control)", () => {
    expect(oldNameSites("const a = getNodeInventory(db, rig);\nconst b = { getNodeInventoryForRigs: 1 };")).toHaveLength(2);
    expect(oldNameSites("// getNodeInventory(db)\nconst s = 'getNodeDetail';\nconst t = `getNodeInventory`;")).toEqual([]);
  });
  it("no code in src or test names an old inventory function (population printed)", () => {
    const hits = sources.filter((f) => f !== import.meta.filename).flatMap((f) => oldNameSites(readFileSync(f, "utf8"), path.relative(path.join(SRC, ".."), f)));
    expect(sources.length, "the population scanned").toBeGreaterThan(1000);
    expect(hits).toEqual([]);
  });
  it("node-inventory.ts holds no database handle: no better-sqlite3 import, no prepare, no db parameter", () => {
    const source = readFileSync(path.join(SRC, "domain", "node-inventory.ts"), "utf8");
    expect(source).not.toMatch(/better-sqlite3/);
    expect(source).not.toMatch(/\.prepare\(/);
    expect(source).not.toMatch(/\bdb: Database/);
  });
  it("startup builds ONE SeatInventoryService and hands the same instance to the app deps", () => {
    const startup = readFileSync(path.join(SRC, "startup.ts"), "utf8");
    expect(startup.match(/new SeatInventoryService\(/g)).toHaveLength(1);
    expect(startup).toMatch(/const deps: AppDeps = \{\s*hostEnvironment,\s*listProcesses: nativeListProcesses, resolveHomeDirByPid: resolveHomeByPid, generationCensus, generationThreadIds,\s*seatInventory,/);
  });
});

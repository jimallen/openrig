import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
// workspaces-pocg.9 U9b: SqliteWorkflowSpecs answers the WorkflowSpecs port against real SQLite: the full schema (migrations 033, 040, 050) and the legacy schema
// older fixtures build (033 only: no status, error_message or spec_json). Also: the runtime refuses a spec store on another connection, and the two domain
// files that used to hold the SQL hold none.
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { workflowSpecsSchema } from "../src/db/migrations/033_workflow_specs.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { instantOf } from "../src/domain/time-values.js";
import { pinOfSpecVersion, type WorkflowSpecWrite } from "../src/domain/workflow/workflow-specs.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { refusingSeatInventory } from "./helpers/seat-inventory.js";
import { must } from "./helpers/must.js";

const T1 = instantOf(new Date("2026-11-23T10:00:00.000Z"));
const T2 = instantOf(new Date("2026-11-23T11:00:00.000Z"));
const write = (over: Partial<WorkflowSpecWrite> = {}): WorkflowSpecWrite => ({
  name: "s", version: "1", purpose: null, targetRig: null, rolesJson: "{}", stepsJson: "[]", coordinationTerminalTurnRule: "hot_potato",
  sourcePath: "/w/a/s.yaml", sourceHash: "h1", cachedAt: T1, specJson: '{"id":"s"}', ...over,
});

describe("SqliteWorkflowSpecs, full schema (workspaces-pocg.9 U9b)", () => {
  let db: Database.Database; let store: SqliteWorkflowSpecs;
  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); store = new SqliteWorkflowSpecs(db); });
  afterEach(() => { db.close(); });

  it("add then find by name+version and by id round-trips every column in camelCase", () => {
    store.add("id1", write());
    expect(store.findByNameVersion("s", "1")).toEqual(store.findById("id1"));
    expect(store.findById("id1")).toMatchObject({ specId: "id1", name: "s", version: "1", sourcePath: "/w/a/s.yaml", sourceHash: "h1", cachedAt: T1, status: "valid", errorMessage: null, specJson: '{"id":"s"}' });
    expect(store.findByNameVersion("s", "2")).toBeUndefined();
  });

  it("replace rewrites the row in place and makes an error row valid again", () => {
    store.recordDiagnostic({ sourcePath: "/w/a/s.yaml", sourceHash: "bad", errorMessage: "boom", cachedAt: T1 });
    const diag = must(store.findDiagnosticOnlyBySourcePath("/w/a/s.yaml"));
    expect(diag).toMatchObject({ status: "error", errorMessage: "boom", version: "", name: "s.yaml" });
    store.replace(diag.specId, write({ cachedAt: T2 }));
    expect(store.findById(diag.specId)).toMatchObject({ status: "valid", errorMessage: null, name: "s", cachedAt: T2 });
    expect(store.findDiagnosticOnlyBySourcePath("/w/a/s.yaml")).toBeUndefined();
  });

  it("a diagnostic-only row is an error row with no stored spec; an error row that holds one is a blanked version and is never cleared", () => {
    store.add("keep", write());
    db.prepare("UPDATE workflow_specs SET status = 'error' WHERE spec_id = 'keep'").run();
    expect(store.findDiagnosticOnlyBySourcePath("/w/a/s.yaml")).toBeUndefined();
    expect(store.clearDiagnosticOnly("/w/a/s.yaml", "")).toBe(0);
    store.recordDiagnostic({ sourcePath: "/w/b/t.yaml", sourceHash: "x", errorMessage: "e", cachedAt: T1 });
    expect(store.clearDiagnosticOnly("/w/b/t.yaml", "")).toBe(1);
    expect(store.findById("keep")).toBeDefined();
  });

  it("one diagnostic row per path: a second failure updates it; a taken basename falls back to the path (#511)", () => {
    store.recordDiagnostic({ sourcePath: "/w/a/t.yaml", sourceHash: "1", errorMessage: "first", cachedAt: T1 });
    store.recordDiagnostic({ sourcePath: "/w/a/t.yaml", sourceHash: "2", errorMessage: "second", cachedAt: T2 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM workflow_specs WHERE source_path = '/w/a/t.yaml'").get()).toEqual({ n: 1 });
    expect(store.findDiagnosticOnlyBySourcePath("/w/a/t.yaml")).toMatchObject({ errorMessage: "second", sourceHash: "2", cachedAt: T2 });
    store.recordDiagnostic({ sourcePath: "/w/b/t.yaml", sourceHash: "3", errorMessage: "other", cachedAt: T1 });
    expect(store.findDiagnosticOnlyBySourcePath("/w/b/t.yaml")?.name).toBe("/w/b/t.yaml");
  });

  it("retained rows are readable by name and version but hidden from discovery, the scan mark and name resolution", () => {
    store.add("r1", write());
    store.retain("r1");
    expect(store.findByNameVersion("s", "1")?.status).toBe("retained");
    expect(store.listDiscoverable()).toEqual([]);
    expect(store.resolveSourcePathByName("s")).toBeNull();
    expect(store.newestScanMark("/w/a/s.yaml")).toBeUndefined();
    expect(store.listForLibrary().map((r) => r.specId)).toEqual(["r1"]);
  });

  it("resolveSourcePathByName picks the latest version; listDiscoverable orders by name then version", () => {
    store.add("a1", write({ version: "1", sourcePath: "/w/v1.yaml" })); store.add("a2", write({ version: "2", sourcePath: "/w/v2.yaml" })); store.add("b1", write({ name: "b", sourcePath: "/w/b.yaml" }));
    expect(store.resolveSourcePathByName("s")).toBe("/w/v2.yaml");
    expect(store.listDiscoverable().map((r) => `${r.name}@${r.version}`)).toEqual(["b@1", "s@1", "s@2"]);
  });

  it("listDiscoverable orders by name FIRST, then version, where the two orders conflict (a name that sorts first holds the higher version; versions inserted high to low)", () => {
    store.add("z2", write({ name: "a", version: "2", sourcePath: "/w/a2.yaml" }));
    store.add("z1", write({ name: "b", version: "1", sourcePath: "/w/b1.yaml" }));
    store.add("y2", write({ name: "c", version: "2", sourcePath: "/w/c2.yaml" }));
    store.add("y1", write({ name: "c", version: "1", sourcePath: "/w/c1.yaml" }));
    expect(store.listDiscoverable().map((r) => `${r.name}@${r.version}`)).toEqual(["a@2", "b@1", "c@1", "c@2"]);
  });

  it("newestScanMark is the most recently written row of the path; listUnderFolder lists the rows under a folder", () => {
    store.add("o", write({ cachedAt: T1, sourceHash: "old" })); store.add("n", write({ version: "2", cachedAt: T2, sourceHash: "new" }));
    expect(store.newestScanMark("/w/a/s.yaml")).toEqual({ cachedAt: T2, sourceHash: "new" });
    expect(store.listUnderFolder("/w/a/").map((r) => r.specId).sort()).toEqual(["n", "o"]);
    expect(store.listUnderFolder("/w/b/")).toEqual([]);
  });

  it("reads a cached_at that is not a canonical instant as null (with the stored text for display) and still lists the row; the scan mark carries the same null", () => {
    store.add("id1", write());
    for (const damaged of ["2026-11-24 01:15:00", "", "not a time", "2026-11-24T01:15:00Z"]) {
      db.prepare("UPDATE workflow_specs SET cached_at = ? WHERE spec_id = 'id1'").run(damaged);
      expect(store.findById("id1")).toMatchObject({ cachedAt: null, cachedAtText: damaged });
      expect(store.listDiscoverable().map((r) => r.specId)).toEqual(["id1"]);
      expect(store.newestScanMark("/w/a/s.yaml")).toEqual({ cachedAt: null, sourceHash: "h1" });
    }
    db.prepare("UPDATE workflow_specs SET cached_at = ? WHERE spec_id = 'id1'").run(T2);
    expect(store.findById("id1")).toMatchObject({ cachedAt: T2, cachedAtText: T2 });
  });

  it("recordRepair and backfillSpecJson touch only their column; removal reports how many rows went", () => {
    store.add("x", write()); db.prepare("UPDATE workflow_specs SET spec_json = NULL WHERE spec_id = 'x'").run();
    store.recordRepair("x", T2); store.backfillSpecJson("x", '{"back":1}');
    expect(store.findById("x")).toMatchObject({ cachedAt: T2, specJson: '{"back":1}', sourceHash: "h1" });
    expect(store.removeBySpecId("x")).toBe(1); expect(store.removeBySpecId("x")).toBe(0);
    store.add("y", write()); expect(store.removeBySourcePath("/w/a/s.yaml")).toBe(1);
  });

  it("pruneNoiseDirRows removes rows in noise directories and keeps rows under the install root", () => {
    store.add("n1", write({ sourcePath: "/w/node_modules/p/s.yaml" })); store.add("n2", write({ version: "2", sourcePath: "/inst/node_modules/p/s.yaml" })); store.add("ok", write({ version: "3", sourcePath: "/w/s.yaml" }));
    expect(store.pruneNoiseDirRows("/inst")).toBe(1);
    expect(store.listForLibrary().map((r) => r.specId).sort()).toEqual(["n2", "ok"]);
  });

  it("instanceStatusesOf reads the stored statuses on exactly that name and version; the domain decides which pin it", () => {
    const insert = (id: string, version: string, status: string) => db.prepare("INSERT INTO workflow_instances (instance_id, workflow_name, workflow_version, created_by_session, created_at, status, hop_count, last_continuation_decision_json) VALUES (?,'s',?,'a@r','2026-11-23T10:00:00.000Z',?,0,NULL)").run(id, version, status);
    insert("i1", "1", "completed"); insert("i2", "1", "failed"); insert("i3", "1", "failed"); insert("i4", "2", "active");
    expect([...(store.instanceStatusesOf("s", "1") as readonly string[])].sort()).toEqual(["completed", "failed"]);
    expect(store.instanceStatusesOf("s", "2")).toEqual(["active"]);
    expect(store.instanceStatusesOf("s", "3")).toEqual([]);
    expect(store.instanceStatusesOf("t", "1")).toEqual([]);
  });

  it("instanceStatusesOf answers unreadable on a read error and on a status that is not text, never an empty list", () => {
    db.prepare("INSERT INTO workflow_instances (instance_id, workflow_name, workflow_version, created_by_session, created_at, status, hop_count, last_continuation_decision_json) VALUES ('i1','s','1','a@r','2026-11-23T10:00:00.000Z',X'00',0,NULL)").run();
    expect(store.instanceStatusesOf("s", "1")).toBe("unreadable");
    db.prepare("UPDATE workflow_instances SET status = 'active' WHERE instance_id = 'i1'").run();
    const prepareOf = db.prepare.bind(db);
    const busy = vi.spyOn(db, "prepare").mockImplementation((source: string) => {
      if (source.includes("workflow_instances")) throw new Database.SqliteError("database is locked", "SQLITE_BUSY");
      return prepareOf(source);
    });
    try {
      expect(store.instanceStatusesOf("s", "1")).toBe("unreadable");
    } finally {
      busy.mockRestore();
    }
    expect(store.instanceStatusesOf("s", "1")).toEqual(["active"]);
  });

  it("sqliteConnectionOf sharesConnectionWith is true only for the handle the store was built on", () => {
    expect(sqliteConnectionOf(store).sharesConnectionWith(db)).toBe(true);
    const other = createDb();
    expect(sqliteConnectionOf(store).sharesConnectionWith(other)).toBe(false); other.close();
    expect(sqliteConnectionOf(store).sharesConnectionWith(undefined)).toBe(false);
  });
});

describe("SqliteWorkflowSpecs, legacy schema with no diagnostic or spec_json columns", () => {
  let db: Database.Database; let store: SqliteWorkflowSpecs;
  beforeEach(() => { db = createDb(); migrate(db, [coreSchema, workflowSpecsSchema]); store = new SqliteWorkflowSpecs(db); });
  afterEach(() => { db.close(); });

  it("stores and finds without the later columns; the optional fields are absent, not null", () => {
    store.add("l1", write());
    const row = must(store.findById("l1"));
    expect(row).toMatchObject({ specId: "l1", name: "s" });
    expect("status" in row).toBe(false); expect("specJson" in row).toBe(false); expect("errorMessage" in row).toBe(false);
  });

  it("the diagnostic and spec-json operations are no-ops: nothing is diagnostic-only, nothing is cleared, no spec is backfilled", () => {
    store.add("l1", write());
    expect(store.findDiagnosticOnlyBySourcePath("/w/a/s.yaml")).toBeUndefined();
    expect(store.clearDiagnosticOnly("/w/a/s.yaml", "")).toBe(0);
    store.backfillSpecJson("l1", "{}");
    store.replace("l1", write({ sourceHash: "h2" }));
    expect(store.findById("l1")?.sourceHash).toBe("h2");
    expect(store.listDiscoverable().length).toBe(1);
    expect(store.resolveSourcePathByName("s")).toBe("/w/a/s.yaml");
  });

  it("no workflow_instances table: there are no instances, so nothing is pinned. No workflow_specs table: the library lists nothing and finds nothing", () => {
    expect(store.instanceStatusesOf("s", "1")).toEqual([]);
    expect(pinOfSpecVersion(store.instanceStatusesOf("s", "1"))).toBe("free");
    const bare = createDb(); const none = new SqliteWorkflowSpecs(bare);
    expect(none.listForLibrary()).toEqual([]); expect(none.findForLibrary("s", "1")).toBeUndefined();
    bare.close();
  });
});

describe("the runtime and the domain files (workspaces-pocg.9 U9b)", () => {
  it("WorkflowRuntime refuses a spec store built on another connection (the cache reads workflow_instances inside the runtime's own transaction)", () => {
    const a = createDb(); const b = createDb(); migrate(a, ALL_MIGRATIONS); migrate(b, ALL_MIGRATIONS);
    const bus = new EventBus(new SqliteRigEventLog(a));
    const queueRepo = composeQueueRepository(a, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true, transport: { send: () => Promise.resolve({ ok: true, verified: true }) } });
    const deps = { ...workflowStores(a), hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, inventory: refusingSeatInventory(a), db: a, eventBus: bus, queueRepo };
    expect(() => composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...deps, workflowSpecs: new SqliteWorkflowSpecs(b) })).toThrow(/workflowSpecs must read the same database connection/);
    expect(() => composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...deps, workflowSpecs: new SqliteWorkflowSpecs(a) })).not.toThrow();
    a.close(); b.close();
  });

  it("the spec cache and the library scanner hold no SQL and no database import: every query goes through the port", () => {
    const files = ["src/domain/workflow/workflow-spec-cache.ts", "src/domain/spec-library-workflow-scanner.ts", "src/domain/workflow/workflow-specs.ts"];
    for (const f of files) {
      const text = readFileSync(join(__dirname, "..", f), "utf-8");
      expect(text.length, f).toBeGreaterThan(1000); // positive control: the file was read
      expect(/\.prepare\(|better-sqlite3|\.exec\(\s*[`"']/.test(text), f).toBe(false);
    }
    // negative control: the adapter does hold the SQL
    expect(readFileSync(join(__dirname, "..", "src/adapters/sqlite-workflow-specs.ts"), "utf-8")).toMatch(/\.prepare\(/);
  });
});

// 43k2.4.1: the pin rule is the domain's. Unfinished work (active, waiting, or failed and resumable) pins a version; finished work
// (completed, aborted) or none frees it; instances that cannot be read, or a status the domain does not know, leave it unknown.
describe("pinOfSpecVersion", () => {
  it.each([
    [["active"], "pinned"],
    [["waiting"], "pinned"],
    [["failed"], "pinned"],
    [["completed", "failed"], "pinned"],
    [["completed"], "free"],
    [["aborted"], "free"],
    [["completed", "aborted"], "free"],
    [[], "free"],
    [["cancelled"], "unknown"],
    [["completed", "Active"], "unknown"],
    [["active", "cancelled"], "pinned"],
    ["unreadable", "unknown"],
  ] as const)("%j is %s", (statuses, pin) => {
    expect(pinOfSpecVersion(statuses)).toBe(pin);
  });
});

import { clockReading } from "./helpers/clock-reading.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-pocg.9 U2: the mission-control action log, its audit browse and the rig-mode store behind ports.
// The domain rules (the verbs and their required fields, the page-size clamp, the binding validation and the most-specific-scope
// resolution) run over in-memory fakes of the outbound ports; one contract table runs the SAME rows over the fake and over the SQLite
// adapter; a placement census pins that no SQL, driver or table name is left in the three domain files and that the composition root
// wires the adapters.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { migrate } from "../src/db/migrate.js";
import { missionControlActionsSchema } from "../src/db/migrations/037_mission_control_actions.js";
import { identityProvenanceSchema } from "../src/db/migrations/065_identity_provenance.js";
import { SqliteMissionControlActionStore } from "../src/adapters/sqlite-mission-control-action-store.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import { SqliteMissionControlWriteStore } from "../src/adapters/sqlite-mission-control-write-store.js";
import { SqliteMissionControlAuditSearch } from "../src/adapters/sqlite-mission-control-audit-search.js";
import { SqliteRigModeBindingStore } from "../src/adapters/sqlite-rig-mode-binding-store.js";
import {
  type AuditSearch,
  MissionControlAuditBrowse,
  type MissionControlAuditSearch,
  MissionControlAuditQueryError,
} from "../src/domain/mission-control/audit-browse.js";
import {
  type MissionControlActionEntry,
  MissionControlActionLog,
  MissionControlActionLogError,
  type MissionControlActionStore,
  type MissionControlVerb,
  type StoredMissionControlAction,
} from "../src/domain/mission-control/mission-control-action-log.js";
import { parseInstant, storedTimeOf, timeTextOf } from "../src/domain/time-values.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { MissionControlWriteContract, MissionControlWriteContractError } from "../src/domain/mission-control/mission-control-write-contract.js";
import { type RigModeBindingStore, RigModeStore, bindingId } from "../src/domain/rig-mode/rig-mode-store.js";
import type {
  OperatorContextMode,
  OperatorContextModeBinding,
  OperatorContextModeRecord,
  OperatorContextScope,
} from "../src/domain/rig-mode/rig-mode-types.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { must } from "./helpers/must.js";

const here = dirname(fileURLToPath(import.meta.url));
const src = (...parts: string[]): string => readFileSync(join(here, "..", "src", ...parts), "utf-8");

// ---- fakes of the outbound ports, in the domain's words -------------------------------------------------------------------------

class FakeActionStore implements MissionControlActionStore {
  readonly entries: MissionControlActionEntry[] = [];
  appends = 0;
  append(entry: MissionControlActionEntry): void { this.appends += 1; this.entries.push(entry); }
  /** Read back as the adapter reads a row: the acted-at minted as the stored text. */
  private newestFirst(): StoredMissionControlAction[] { return [...this.entries].reverse().map((e) => ({ ...e, actedAt: storedTimeOf(e.actedAt) })); }
  listRecent(limit: number): StoredMissionControlAction[] { return this.newestFirst().slice(0, limit); }
  listForQitem(id: string, limit: number): StoredMissionControlAction[] { return this.newestFirst().filter((e) => e.qitemId === id).slice(0, limit); }
  listForActor(actor: string, limit: number): StoredMissionControlAction[] { return this.newestFirst().filter((e) => e.actorSession === actor).slice(0, limit); }
  countAll(): number { return this.entries.length; }
}

class FakeBindingStore implements RigModeBindingStore {
  readonly rows: Map<string, OperatorContextModeBinding> = new Map();
  upserts = 0;
  upsert(b: { id: string; scope: OperatorContextScope; qualifier: string | null; mode: OperatorContextMode; record: OperatorContextModeRecord; setAt: string }): void {
    this.upserts += 1;
    this.rows.set(b.id, { id: b.id, mode: b.mode, record: b.record, qualifier: b.qualifier, setAt: storedTimeOf(b.setAt), setBy: "operator" });
  }
  get(id: string): OperatorContextModeBinding | null { return this.rows.get(id) ?? null; }
  list(): OperatorContextModeBinding[] { return [...this.rows.values()].sort((a, b) => a.id.localeCompare(b.id)); }
  delete(id: string): boolean { return this.rows.delete(id); }
}

const record = (scope: OperatorContextScope, overrides?: Partial<OperatorContextModeRecord>): OperatorContextModeRecord => ({
  autonomy_scope: "bounded_continuation", heartbeat_cadence: "fast", inspection_depth: "forensic", update_detail: "verbose",
  escalation_threshold: "low", concurrency_limit: "serial", permission_prompt_posture: "normal", scope,
  expiry_or_stale_rule: "re_confirm_on_long_gap", evidence_citation: "operator confirmed", ...overrides,
});
const input = (verb: Parameters<MissionControlActionLog["record"]>[0]["actionVerb"], extra: object = {}) =>
  ({ actionVerb: verb, qitemId: mintQitemId("q-1"), actorSession: "human-operator@kernel", actedAt: parseInstant("2026-05-04T01:00:00.000Z"), ...extra });

describe("the mission-control action log over a fake store (domain rules, no SQL)", () => {
  it("refuses an unknown verb, an annotate with no annotation and a hold or drop with no reason, before anything is appended", () => {
    const store = new FakeActionStore();
    const log = new MissionControlActionLog(store);
    const codeOf = (fn: () => unknown): string | undefined => { try { fn(); return undefined; } catch (error) { return error instanceof MissionControlActionLogError ? error.code : "other"; } };
    // a verb outside the closed union can only arrive off the wire: JSON.parse hands back an untyped value, as the route's body does
    const offTheWire = JSON.parse('{"actionVerb":"bogus","qitemId":"q-1","actorSession":"a@r","actedAt":"2026-05-04T01:00:00.000Z"}') as Parameters<MissionControlActionLog["record"]>[0];
    expect(codeOf(() => log.record(offTheWire))).toBe("verb_unknown");
    expect(codeOf(() => log.record(input("annotate")))).toBe("annotation_required");
    expect(codeOf(() => log.record(input("hold")))).toBe("reason_required");
    expect(codeOf(() => log.record(input("drop", { reason: "" })))).toBe("reason_required");
    expect(codeOf(() => log.record(input("annotate", { annotation: "ok" })))).toBeUndefined();
    expect(store.appends, "only the one valid record reached the store").toBe(1);
  });
  it("builds a normalised entry (absent fields are null, notifyAttempted a boolean) and appends exactly that entry", () => {
    const store = new FakeActionStore();
    const entry = new MissionControlActionLog(store).record(input("approve", { notifyAttempted: undefined }));
    expect(entry).toMatchObject({ actionVerb: "approve", qitemId: "q-1", beforeState: null, afterState: null, reason: null, annotation: null, notifyAttempted: false, notifyResult: null, auditNotes: null, identityProvenance: null });
    expect(entry.actionId).toMatch(/^[0-9A-Z]{26}$/);
    expect(store.entries).toEqual([entry]);
  });
  it("lists newest first with a default page of 50, and names its filters", () => {
    const store = new FakeActionStore();
    const log = new MissionControlActionLog(store);
    for (let i = 0; i < 60; i += 1) log.record(input("approve", { actorSession: i % 2 === 0 ? "a@r" : "b@r" }));
    expect(log.listRecent()).toHaveLength(50);
    expect(log.listForActor("a@r", 5)).toHaveLength(5);
    expect(log.listForQitem(mintQitemId("q-1"))).toHaveLength(50);
    expect(log.countAll()).toBe(60);
  });
});

describe("the audit browse over a fake search (verb check, page clamp)", () => {
  const spy = () => { const seen: AuditSearch[] = []; const port: MissionControlAuditSearch = { search: (s) => { seen.push(s); return { rows: [], hasMore: false, nextBeforeId: null }; } }; return { seen, port }; };
  it("refuses an unknown verb by name without asking the store", () => {
    const { seen, port } = spy();
    expect(() => new MissionControlAuditBrowse(port).query({ actionVerb: "bogus" })).toThrow(MissionControlAuditQueryError);
    expect(seen).toEqual([]);
  });
  it("clamps the page size to 1..200, defaults to 50 and floors a fraction, before the store sees it", () => {
    const { seen, port } = spy();
    const browse = new MissionControlAuditBrowse(port);
    for (const limit of [undefined, 0, -3, 500, 7.9, Number.NaN, 200, 1]) browse.query({ limit });
    expect(seen.map((s) => s.limit)).toEqual([50, 1, 1, 200, 7, 50, 200, 1]);
  });
  it("hands every filter through unchanged", () => {
    const { seen, port } = spy();
    new MissionControlAuditBrowse(port).query({ qitemId: "q-1", actionVerb: "approve", actorSession: "a@r", since: timeTextOf("s"), until: timeTextOf("u"), beforeId: "b", scopeTier: "t", scopeId: "i", scopePath: "p", approvalScope: "x" });
    expect(seen[0]).toEqual({ qitemId: "q-1", actionVerb: "approve", actorSession: "a@r", since: "s", until: "u", beforeId: "b", scopeTier: "t", scopeId: "i", scopePath: "p", approvalScope: "x", limit: 50 });
  });
});

describe("the rig-mode store over a fake binding store (validation, resolution)", () => {
  const clock = { now: () => parseInstant("2026-05-04T01:00:00.000Z") };
  it("refuses a bad scope/qualifier pair, a bad mode, an invalid record and a scope mismatch without writing", () => {
    const bindings = new FakeBindingStore();
    const store = new RigModeStore(bindings, clock);
    expect(store.setBinding("global_host", "rig-1", "focus", record("global_host")).ok).toBe(false);
    expect(store.setBinding("rig", null, "focus", record("rig")).ok).toBe(false);
    expect(store.setBinding("rig", "rig-1", "not-a-mode", record("rig")).ok).toBe(false);
    expect(store.setBinding("rig", "rig-1", "focus", { nope: true }).ok).toBe(false);
    expect(store.setBinding("rig", "rig-1", "focus", record("qitem")).ok).toBe(false);
    expect(bindings.upserts).toBe(0);
  });
  it("writes the binding under its scope:qualifier id with the clock's time, operator-only", () => {
    const bindings = new FakeBindingStore();
    const res = new RigModeStore(bindings, clock).setBinding("rig", "rig-1", "focus", record("rig"));
    expect(res.ok).toBe(true);
    expect(bindingId("rig", "rig-1")).toBe("rig:rig-1");
    expect(bindingId("global_host", null)).toBe("global_host:host");
    expect(bindings.get("rig:rig-1")).toMatchObject({ mode: "focus", setAt: storedTimeOf("2026-05-04T01:00:00.000Z"), setBy: "operator", qualifier: "rig-1" });
  });
  it("resolves the most specific scope, the host as the last resort, and null when nothing is bound (never a default posture)", () => {
    const bindings = new FakeBindingStore();
    const store = new RigModeStore(bindings, clock);
    expect(store.resolveEffective({ rigId: "rig-1" })).toBeNull();
    store.setBinding("global_host", null, "sleep", record("global_host"));
    store.setBinding("rig", "rig-1", "focus", record("rig"));
    store.setBinding("qitem", "q-9", "debug", record("qitem"));
    expect(store.resolveEffective({ rigId: "rig-1", qitemId: "q-9" })?.binding.mode).toBe("debug");
    expect(store.resolveEffective({ rigId: "rig-1" })?.binding.mode).toBe("focus");
    expect(store.resolveEffective({ rigId: "rig-2" })?.binding.mode).toBe("sleep");
    expect(store.resolveEffective({ rigId: "rig-1", qitemId: "q-9" }, ["focus", "sleep"])?.binding.mode).toBe("focus");
  });
  it("a stored binding that fails validation while resolving by mode is refused, not read", () => {
    const bindings = new FakeBindingStore();
    const invalid = record("rig");
    Reflect.set(invalid, "evidence_citation", null); // a stored record the validator refuses
    bindings.rows.set("rig:rig-1", { id: "rig:rig-1", mode: "focus", record: invalid, qualifier: "rig-1", setAt: storedTimeOf("t"), setBy: "operator" });
    expect(() => new RigModeStore(bindings, clock).resolveEffective({ rigId: "rig-1" }, ["focus"])).toThrow("stored mode binding is invalid");
  });
});

describe("one contract table over the fake and the SQLite adapter", () => {
  const stores: [string, () => { actions: MissionControlActionStore; bindings: RigModeBindingStore; search: MissionControlAuditSearch | null }][] = [
    ["fake", () => ({ actions: new FakeActionStore(), bindings: new FakeBindingStore(), search: null })],
    ["sqlite", () => { const db = createFullTestDb(); migrate(db, [missionControlActionsSchema]);
      for (const id of ["q-1", "q-2"]) { // the audit rows reference queue_items by key
        db.prepare("INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body) VALUES (?, '2026-05-04T01:00:00Z', '2026-05-04T01:00:00Z', 'a@r', 'b@r', 'pending', 'routine', 'x')").run(id);
      }
      return { actions: new SqliteMissionControlActionStore(db), bindings: new SqliteRigModeBindingStore(db), search: new SqliteMissionControlAuditSearch(db) }; }],
  ];
  for (const [name, make] of stores) {
    it(`${name}: the action store appends, lists newest first by qitem and actor, and counts`, () => {
      const { actions } = make();
      const log = new MissionControlActionLog(actions);
      const a = log.record(input("approve", { actorSession: "a@r", actedAt: parseInstant("2026-05-04T01:00:00.000Z"), beforeState: { s: 1 }, auditNotes: { k: "v" } }));
      const b = log.record(input("annotate", { qitemId: mintQitemId("q-2"), actorSession: "b@r", annotation: "n", actedAt: parseInstant("2026-05-04T02:00:00.000Z"), notifyAttempted: true, notifyResult: "sent" }));
      expect(log.listRecent().map((e) => e.actionId)).toEqual([b.actionId, a.actionId]);
      expect(log.listForQitem(mintQitemId("q-1")).map((e) => e.actionId)).toEqual([a.actionId]);
      expect(log.listForActor("b@r").map((e) => e.actionId)).toEqual([b.actionId]);
      expect(log.countAll()).toBe(2);
      expect(log.listRecent()[1]).toMatchObject({ beforeState: { s: 1 }, auditNotes: { k: "v" }, notifyAttempted: false });
      expect(log.listRecent()[0]).toMatchObject({ notifyAttempted: true, notifyResult: "sent", annotation: "n" });
    });
    it(`${name}: the binding store upserts by id (the later write wins), reads, lists and deletes`, () => {
      const { bindings } = make();
      const store = new RigModeStore(bindings, { now: () => parseInstant("2026-05-04T01:00:00.000Z") });
      store.setBinding("rig", "rig-1", "focus", record("rig"));
      store.setBinding("rig", "rig-1", "debug", record("rig", { evidence_citation: "second" }));
      store.setBinding("global_host", null, "sleep", record("global_host"));
      expect(store.getBinding("rig", "rig-1")).toMatchObject({ mode: "debug", record: { evidence_citation: "second" }, setBy: "operator" });
      expect(store.listBindings().map((b) => b.id).sort()).toEqual(["global_host:host", "rig:rig-1"]);
      expect(store.deleteBinding("rig", "rig-1")).toBe(true);
      expect(store.deleteBinding("rig", "rig-1")).toBe(false);
      expect(store.getBinding("rig", "rig-1")).toBeNull();
    });
  }
  it("sqlite: the identity provenance is stored when the column exists, and the writer degrades (omits it) on a db that predates migration 065", () => {
    const seed = (withColumn: boolean) => {
      const db = createFullTestDb();
      migrate(db, withColumn ? [missionControlActionsSchema, identityProvenanceSchema] : [missionControlActionsSchema]);
      db.prepare("INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body) VALUES ('q-1', '2026-05-04T01:00:00Z', '2026-05-04T01:00:00Z', 'a@r', 'b@r', 'pending', 'routine', 'x')").run();
      return new MissionControlActionLog(new SqliteMissionControlActionStore(db));
    };
    const withColumn = seed(true);
    expect(withColumn.record(input("approve", { identityProvenance: "transport:v1" })).identityProvenance).toBe("transport:v1");
    expect(must(withColumn.listRecent()[0]).identityProvenance, "read back from the column").toBe("transport:v1");
    const without = seed(false);
    without.record(input("approve", { identityProvenance: "transport:v1" }));
    expect(must(without.listRecent()[0]).identityProvenance, "no column: omitted, not an error").toBeNull();
  });
  it("sqlite: the audit search pages by insertion order, filters by verb and reports has-more", () => {
    const { actions, search } = make("sqlite");
    const log = new MissionControlActionLog(actions);
    const verbs: MissionControlVerb[] = ["approve", "approve", "deny"];
    const ids = verbs.map((verb) => log.record(input(verb, { reason: "r", actedAt: parseInstant("2026-05-04T01:00:00.000Z") })).actionId);
    const browse = new MissionControlAuditBrowse(must(search));
    const first = browse.query({ limit: 2 });
    expect(first.hasMore).toBe(true);
    expect(first.rows.map((r) => r.actionId)).toEqual([ids[2], ids[1]]);
    expect(browse.query({ limit: 2, beforeId: must(first.nextBeforeId) }).rows.map((r) => r.actionId)).toEqual([ids[0]]);
    expect(browse.query({ actionVerb: "approve" }).rows).toHaveLength(2);
  });
  function make(name: string) { return must(stores.find(([n]) => n === name))[1](); }
});

describe("the write contract's same-connection guard (verify-qa2 F1 on U2)", () => {
  const handle = () => { const db = createFullTestDb(); migrate(db, [missionControlActionsSchema]); return db; };
  const contractOver = (db: ReturnType<typeof handle>, actionDb: ReturnType<typeof handle>) => {
    const queueRepo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
    return new MissionControlWriteContract({ clock: clockReading(() => new Date()),
      store: new SqliteMissionControlWriteStore({ db, eventBus: new EventBus(new SqliteRigEventLog(db)), queueRepo, actionLog: new MissionControlActionLog(new SqliteMissionControlActionStore(actionDb)) }),
      queueRepo,
    });
  };
  it("refuses, at construction, an action log whose store writes through another connection, naming both sides", () => {
    const own = handle(); const other = handle();
    let refusal: unknown;
    try { contractOver(own, other); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(MissionControlWriteContractError);
    expect(refusal).toMatchObject({ code: "action_log_other_connection", details: { contractConnection: "deps.db", actionLogConnection: "a different handle" } });
    expect((refusal as Error).message).toMatch(/deps\.db/);
    own.close(); other.close();
  });
  it("accepts the matching handle (control)", () => {
    const db = handle();
    expect(() => contractOver(db, db)).not.toThrow();
    db.close();
  });
  it("the store answers by identity: its own handle yes, another connection no", () => {
    const db = handle(); const other = handle();
    const store = new SqliteMissionControlActionStore(db);
    expect(sqliteConnectionOf(store).sharesConnectionWith(db)).toBe(true);
    expect(sqliteConnectionOf(store).sharesConnectionWith(other)).toBe(false);
    expect(sqliteConnectionOf(new MissionControlActionLog(store).actionStore).sharesConnectionWith(db)).toBe(true);
    db.close(); other.close();
  });
});

describe("placement: the three domain files hold no SQL, driver or table name; the composition root wires the adapters", () => {
  const DOMAIN = ["domain/mission-control/mission-control-action-log.ts", "domain/mission-control/audit-browse.ts", "domain/rig-mode/rig-mode-store.ts"];
  const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  it("no domain file imports the driver or names a prepared statement, a SQL verb on a table or a table", () => {
    for (const file of DOMAIN) {
      const text = code(src(file));
      expect(/better-sqlite3|\.prepare\(|\bINSERT INTO\b|\bSELECT\b|\bDELETE FROM\b|mission_control_actions|operator_context_mode_bindings/.test(text), file).toBe(false);
    }
  });
  it("positive control: the adapters do hold them", () => {
    expect(src("adapters/sqlite-mission-control-action-store.ts")).toMatch(/INSERT INTO mission_control_actions/);
    expect(src("adapters/sqlite-mission-control-audit-search.ts")).toMatch(/FROM mission_control_actions/);
    expect(src("adapters/sqlite-rig-mode-binding-store.ts")).toMatch(/operator_context_mode_bindings/);
  });
  it("startup.ts builds each class over its adapter", () => {
    const startup = src("startup.ts");
    expect(startup).toMatch(/new MissionControlActionLog\(new SqliteMissionControlActionStore\(db\)\)/);
    expect(startup).toMatch(/new MissionControlAuditBrowse\(new SqliteMissionControlAuditSearch\(db\)\)/);
    expect(startup).toMatch(/new RigModeStore\(new SqliteRigModeBindingStore\(db\), systemClock\)/);
  });
});

// workspaces-pocg.9.7.2 U12c-6a: registering a session behind the Session aggregate's port. registerSession and registerClaimedSession carry their own SQL in the
// adapter; SessionRegistry keeps its copy (TRANSITIONAL until U12c-6b, option (a)). Each row pins the EXPECTED registration and runs the registry's copy on a
// second seat of the same database, comparing the returned Session, the stored extras (Claude home, Code Mode, fresh start) and the tenure minted with it (ids,
// stamps and the generated generation uuid aside), so a one-sided change to either copy fails exactly one assertion.
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry, type WatchdogRegistrationObserver } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import type { NodeId } from "../src/domain/node-id.js";
import type { SessionName } from "../src/domain/session-name.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

const open: Database.Database[] = [];
afterEach(() => { vi.restoreAllMocks(); while (open.length) must(open.pop()).close(); });

function world() {
  const db = createFullTestDb();
  open.push(db);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const rig = rigRepo.createRig("rig-r").id;
  const a = rigRepo.addNode(rig, mintLogicalId("a")).id;
  const b = rigRepo.addNode(rig, mintLogicalId("b")).id;
  const registry = new SessionRegistry(new SqliteSessionRecords(db));
  // The observer is handed to the records adapter as a thunk, as the composition root does (workspaces-pocg.9.7.4, commit 1).
  const slot: { observer?: WatchdogRegistrationObserver } = {};
  return { db, a, b, registry, slot, records: new SqliteSessionRecords(db, () => slot.observer) };
}
type World = ReturnType<typeof world>;

/** Give both seats the same declarations, so the two copies read the same node. */
const declare = (w: World, set: string, ...args: unknown[]): void => {
  for (const seat of [w.a, w.b]) w.db.prepare(`UPDATE nodes SET ${set} WHERE id = ?`).run(...args, seat);
};
const extras = (w: World, id: string): unknown => w.db.prepare("SELECT claude_config_dir, code_mode, fresh_start, status, origin, startup_status, restore_policy FROM sessions WHERE id = ?").get(id);
const tenures = (w: World, seat: NodeId): unknown[] => (w.db.prepare("SELECT generation_ordinal, generation_uuid, kind, native_session_id_at_boot, conversation_uuid FROM occupant_tenures WHERE node_id = ? ORDER BY generation_ordinal").all(seat) as Record<string, unknown>[])
  .map((t) => ({ ...t, generation_uuid: String(t["generation_uuid"]).replace(/^[0-9a-f-]{36}$/, "<uuid>"), conversation_uuid: typeof t["conversation_uuid"] === "string" ? t["conversation_uuid"].replace(/^[0-9a-f-]{36}$/, "<uuid>") : null }));
const without = (s: object): Record<string, unknown> => Object.fromEntries(Object.entries(s).filter(([k]) => !["id", "nodeId", "createdAt", "lastSeenAt"].includes(k)));

/** Register through the port on seat a and through the registry on seat b; the Session, the stored extras and the tenures must be the same, and equal to `expected`. */
function same(w: World, viaPort: () => ReturnType<SessionRegistry["registerSession"]>, viaRegistry: () => ReturnType<SessionRegistry["registerSession"]>, expected: object, expectedExtras: object, expectedTenures: unknown[]): void {
  const p = viaPort();
  const r = viaRegistry();
  expect(without(p)).toEqual(expected);
  expect(without(r)).toEqual(expected);
  expect(extras(w, p.id)).toEqual(expectedExtras);
  expect(extras(w, r.id)).toEqual(expectedExtras);
  expect(tenures(w, w.a)).toEqual(expectedTenures);
  expect(tenures(w, w.b)).toEqual(expectedTenures);
  expect(p.nodeId).toBe(w.a);
  expect(r.nodeId).toBe(w.b);
}

const SESSION = { sessionName: "dev-impl@rig-r", status: "unknown", resumeType: null, resumeToken: null, resumeProvenance: null, resumeLastVerified: null, resumeLastProbeStatus: null, restorePolicy: "resume_if_possible", origin: "launched", startupStatus: "pending", startupCompletedAt: null };
const EXTRAS = { claude_config_dir: null, code_mode: null, fresh_start: 0, status: "unknown", origin: "launched", startup_status: "pending", restore_policy: "resume_if_possible" };
const T1 = (kind: string, extra: object = {}) => ({ generation_ordinal: 1, generation_uuid: "<uuid>", kind, native_session_id_at_boot: null, conversation_uuid: null, ...extra });

describe("registerSession", () => {
  it("registers an unlaunched row of the seat with the defaults, and mints its first tenure (kind initial)", () => {
    const w = world();
    same(w, () => w.records.registerSession(w.a, "dev-impl@rig-r" as SessionName), () => w.registry.registerSession(w.b, "dev-impl@rig-r" as SessionName), SESSION, EXTRAS, [T1("initial")]);
  });

  it("inherits the seat's restore policy", () => {
    const w = world();
    declare(w, "restore_policy = ?", "checkpoint_only");
    same(w, () => w.records.registerSession(w.a, "dev-impl@rig-r" as SessionName), () => w.registry.registerSession(w.b, "dev-impl@rig-r" as SessionName),
      { ...SESSION, restorePolicy: "checkpoint_only" }, { ...EXTRAS, restore_policy: "checkpoint_only" }, [T1("initial")]);
  });

  it("records the Claude home and Code Mode the seat launches with now", () => {
    const w = world();
    declare(w, "claude_config_dir = ?, code_mode = 1", "/homes/work");
    same(w, () => w.records.registerSession(w.a, "dev-impl@rig-r" as SessionName), () => w.registry.registerSession(w.b, "dev-impl@rig-r" as SessionName),
      SESSION, { ...EXTRAS, claude_config_dir: "/homes/work", code_mode: 1 }, [T1("initial")]);
  });

  it("records an explicit Code Mode opt-out as declared (0), never as unrecorded (workspaces-vf4pb.1)", () => {
    const w = world();
    declare(w, "code_mode = 0");
    same(w, () => w.records.registerSession(w.a, "dev-impl@rig-r" as SessionName), () => w.registry.registerSession(w.b, "dev-impl@rig-r" as SessionName),
      SESSION, { ...EXTRAS, code_mode: 0 }, [T1("initial")]);
  });

  it("kind 'fresh' marks the row fresh_start, and so does the freshStart flag on any kind", () => {
    const w = world();
    same(w, () => w.records.registerSession(w.a, "dev-impl@rig-r" as SessionName, { kind: "fresh" }), () => w.registry.registerSession(w.b, "dev-impl@rig-r" as SessionName, "fresh"),
      { ...SESSION, freshStart: true }, { ...EXTRAS, fresh_start: 1 }, [T1("fresh")]);
    const x = world();
    same(x, () => x.records.registerSession(x.a, "dev-impl@rig-r" as SessionName, { kind: "handover", freshStart: true }), () => x.registry.registerSession(x.b, "dev-impl@rig-r" as SessionName, "handover", undefined, true),
      { ...SESSION, freshStart: true }, { ...EXTRAS, fresh_start: 1 }, [T1("handover")]);
  });

  it("asks the schema about its columns once per adapter: three fresh registrations cost the PRAGMAs of one", () => {
    const schemaQuestions = (registrations: number): number => {
      const w = world();
      let n = 0;
      const prepare = w.db.prepare.bind(w.db);
      vi.spyOn(w.db, "prepare").mockImplementation((sql: string) => { if (sql.includes('PRAGMA table_info')) n += 1; return prepare(sql); });
      const records = new SqliteSessionRecords(w.db);
      for (let i = 0; i < registrations; i += 1) records.registerSession(w.a, `dev-impl${String(i)}@rig-r` as SessionName, { kind: "fresh" });
      return n;
    };
    const one = schemaQuestions(1);
    expect(one, "positive control: a fresh registration asks the schema at least once").toBeGreaterThan(0);
    expect(schemaQuestions(3), `PRAGMAs for 1 registration: ${String(one)}`).toBe(one);
  });

  it("the tenure carries the reserved generation, and a resume continues its predecessor's conversation", () => {
    const w = world();
    w.records.registerSession(w.a, "dev-impl@rig-r" as SessionName);
    w.registry.registerSession(w.b, "dev-impl@rig-r" as SessionName);
    w.records.registerSession(w.a, "dev-impl@rig-r" as SessionName, { reservedGeneration: "gen-port", continuesConversation: true });
    w.registry.registerSession(w.b, "dev-impl@rig-r" as SessionName, "initial", "gen-registry", false, true);
    const second = (seat: NodeId) => w.db.prepare("SELECT generation_uuid, conversation_uuid, generation_ordinal FROM occupant_tenures WHERE node_id = ? AND generation_ordinal = 2").get(seat) as { generation_uuid: string; conversation_uuid: string | null; generation_ordinal: number };
    const first = (seat: NodeId) => (w.db.prepare("SELECT generation_uuid FROM occupant_tenures WHERE node_id = ? AND generation_ordinal = 1").get(seat) as { generation_uuid: string }).generation_uuid;
    expect(second(w.a)).toEqual({ generation_uuid: "gen-port", conversation_uuid: first(w.a), generation_ordinal: 2 });
    expect(second(w.b)).toEqual({ generation_uuid: "gen-registry", conversation_uuid: first(w.b), generation_ordinal: 2 });
  });

  it("a name that breaks the launch naming rule throws the same message, and registers nothing", () => {
    const w = world();
    const message = (fn: () => unknown): string => { try { fn(); } catch (e) { return (e as Error).message; } return "no throw"; };
    const bad = "not valid!" as SessionName;
    const viaPort = message(() => w.records.registerSession(w.a, bad));
    expect(viaPort).toContain('Invalid session name "not valid!"');
    expect(message(() => w.registry.registerSession(w.b, bad))).toBe(viaPort);
    expect(w.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
  });

  it("a tenure ledger that cannot be written does not fail the registration: the row lands, no tenure, a warning once", () => {
    const w = world();
    w.db.exec("DROP TABLE occupant_tenures");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(w.records.registerSession(w.a, "dev-impl@rig-r" as SessionName).sessionName).toBe("dev-impl@rig-r");
    expect(w.registry.registerSession(w.b, "dev-impl@rig-r" as SessionName).sessionName).toBe("dev-impl@rig-r");
    expect(w.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 2 });
    expect(warn.mock.calls.length, "one warning per copy's process-wide latch, at most").toBeLessThanOrEqual(2);
  });
});

describe("registerClaimedSession", () => {
  const CLAIMED = { ...SESSION, status: "running", origin: "claimed", startupStatus: "ready" };
  const CLAIMED_EXTRAS = { ...EXTRAS, status: "running", origin: "claimed", startup_status: "ready" };

  it("registers a running, ready, claimed row and mints an adopt tenure", () => {
    const w = world();
    same(w, () => w.records.registerClaimedSession(w.a, "dev-impl@rig-r"), () => w.registry.registerClaimedSession(w.b, "dev-impl@rig-r"), CLAIMED, CLAIMED_EXTRAS, [T1("adopt")]);
  });

  it("a claimed session does not record the seat's Claude home or Code Mode; a re-adopted process carries the ones the caller knows", () => {
    const w = world();
    declare(w, "claude_config_dir = ?, code_mode = 1", "/homes/work");
    same(w, () => w.records.registerClaimedSession(w.a, "dev-impl@rig-r"), () => w.registry.registerClaimedSession(w.b, "dev-impl@rig-r"), CLAIMED, CLAIMED_EXTRAS, [T1("adopt")]);
    const x = world();
    declare(x, "claude_config_dir = ?, code_mode = 0", "/homes/other");
    same(x, () => x.records.registerClaimedSession(x.a, "dev-impl@rig-r", { launchedClaudeHome: "/homes/known", launchedCodeMode: true }),
      () => x.registry.registerClaimedSession(x.b, "dev-impl@rig-r", "adopt", undefined, "claimed", "/homes/known", true),
      CLAIMED, { ...CLAIMED_EXTRAS, claude_config_dir: "/homes/known", code_mode: 1 }, [T1("adopt")]);
  });

  it("a handover successor OpenRig launched (origin 'launched') records the seat's home and Code Mode, with the kind and the reserved generation given", () => {
    const w = world();
    declare(w, "claude_config_dir = ?, code_mode = 1", "/homes/work");
    same(w, () => w.records.registerClaimedSession(w.a, "dev-impl@rig-r", { kind: "handover", origin: "launched" }),
      () => w.registry.registerClaimedSession(w.b, "dev-impl@rig-r", "handover", undefined, "launched"),
      { ...CLAIMED, origin: "launched" }, { ...CLAIMED_EXTRAS, origin: "launched", claude_config_dir: "/homes/work", code_mode: 1 }, [T1("handover")]);
  });

  it("inherits the seat's restore policy", () => {
    const w = world();
    declare(w, "restore_policy = ?", "checkpoint_only");
    same(w, () => w.records.registerClaimedSession(w.a, "dev-impl@rig-r"), () => w.registry.registerClaimedSession(w.b, "dev-impl@rig-r"),
      { ...CLAIMED, restorePolicy: "checkpoint_only" }, { ...CLAIMED_EXTRAS, restore_policy: "checkpoint_only" }, [T1("adopt")]);
  });

  it("a name outside the claim rule throws the same truncated, printable message", () => {
    const w = world();
    const message = (fn: () => unknown): string => { try { fn(); } catch (e) { return (e as Error).message; } return "no throw"; };
    const bad = `bad name ${"x".repeat(60)}\u0007`;
    const viaPort = message(() => w.records.registerClaimedSession(w.a, bad));
    expect(viaPort).toContain("Invalid claimed session name");
    expect(viaPort).toContain("...");
    expect(message(() => w.registry.registerClaimedSession(w.b, bad))).toBe(viaPort);
    expect(w.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
  });
});

// U12c-6b-3: the registry and the port adapter both insert sessions rows, and a reader takes the latest row by `ORDER BY created_at DESC, id DESC`
// (second-resolution created_at), so ids minted alternately by the two must still rise: one monotonic factory serves both.
describe("session row ids rise across the registry and the port", () => {
  it("ids minted alternately by the registry and the port are strictly increasing", () => {
    const w = world();
    const ids: string[] = [];
    for (let i = 0; i < 60; i++) {
      const seat = i % 2 === 0 ? w.a : w.b;
      ids.push(i % 3 === 0 ? w.registry.registerSession(seat, `dev-impl@rig-r-${String(i)}` as SessionName).id : w.records.registerSession(seat, `dev-impl@rig-r-${String(i)}` as SessionName).id);
      ids.push(i % 3 === 0 ? w.records.registerClaimedSession(seat, `claimed-${String(i)}@rig-r`).id : w.registry.registerClaimedSession(seat, `claimed-${String(i)}@rig-r`).id);
    }
    expect(ids).toHaveLength(120);
    expect(new Set(ids).size, "positive control: every id is distinct").toBe(120);
    expect(ids, "minted order is id order").toEqual([...ids].sort());
  });
});

describe("the watchdog auto-registration observer (handed to the records) fires for port registrations (U12c-6b-1)", () => {
  const observer = () => ({ ensure: vi.fn(), assertCoverage: vi.fn(), reconcileHandover: vi.fn(), eligible: true, isEligibleSessionName(): boolean { return this.eligible; } });

  it("registerSession and registerClaimedSession each ensure and assert coverage of the seat's new session name, exactly as the registry's own calls do", () => {
    const w = world();
    const o = observer();
    w.slot.observer = o;
    w.records.registerSession(w.a, "dev-impl@rig-r" as SessionName);
    w.records.registerClaimedSession(w.b, "dev-other@rig-r");
    expect(o.ensure.mock.calls).toEqual([[w.a, "dev-impl@rig-r"], [w.b, "dev-other@rig-r"]]);
    expect(o.assertCoverage.mock.calls).toEqual([[w.a, "dev-impl@rig-r"], [w.b, "dev-other@rig-r"]]);
    expect(o.reconcileHandover).not.toHaveBeenCalled();
  });

  it("a handover registration of a name the watchdog does not own reconciles the baton instead of ensuring", () => {
    const w = world();
    const o = observer();
    o.eligible = false;
    w.slot.observer = o;
    w.records.registerClaimedSession(w.a, "dev-successor@rig-r", { kind: "handover" });
    expect(o.reconcileHandover.mock.calls).toEqual([[w.a, "dev-successor@rig-r"]]);
    expect(o.ensure).not.toHaveBeenCalled();
  });
});

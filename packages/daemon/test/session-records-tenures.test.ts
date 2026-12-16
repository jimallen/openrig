// workspaces-pocg.9.7 U12c-3: the occupant tenures behind the Session aggregate's port. A tenure is one occupant generation of a seat; the ledger is append-only,
// the CURRENT tenure is the highest ordinal, a boot of a native session the seat already recorded CONTINUES its tenure, and a launch that resumed its predecessor's
// conversation records that conversation. Each row pins the EXPECTED answer; the parity rows run SessionRegistry's copy (TRANSITIONAL until U12c-6) on a second seat
// of the same database and compare the WHOLE tenure object (id and boot time aside), so a one-sided change to either copy fails exactly one assertion.
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry, type OccupantTenure } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { UNAVAILABLE_SESSION_RECORDS } from "../src/domain/session-records.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import type { NodeId } from "../src/domain/node-id.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

const open: Database.Database[] = [];
afterEach(() => { while (open.length) must(open.pop()).close(); });

function world(db: Database.Database) {
  open.push(db);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const rig = rigRepo.createRig("rig-t").id;
  const a = rigRepo.addNode(rig, mintLogicalId("a")).id;
  const b = rigRepo.addNode(rig, mintLogicalId("b")).id;
  const c = rigRepo.addNode(rig, mintLogicalId("c")).id;
  const registry = new SessionRegistry(new SqliteSessionRecords(db));
  return { db, a, b, c, registry, records: new SqliteSessionRecords(db) };
}
type World = ReturnType<typeof world>;

const count = (w: World, seat: NodeId): number => (w.db.prepare("SELECT COUNT(*) AS n FROM occupant_tenures WHERE node_id = ?").get(seat) as { n: number }).n;
/** A tenure with the two fields a run cannot predict (row id, boot time) taken out. */
const shape = (t: OccupantTenure): { generationOrdinal: number; generationUuid: string; kind: OccupantTenure["kind"]; nativeSessionIdAtBoot: string | null; conversationUuid: string } => ({
  generationOrdinal: t.generationOrdinal, generationUuid: t.generationUuid, kind: t.kind, nativeSessionIdAtBoot: t.nativeSessionIdAtBoot, conversationUuid: t.conversationUuid,
});
const unprefix = (v: unknown): unknown => (typeof v === "string" ? v.replace(/^r-/, "") : v);
const unprefixed = (t: ReturnType<typeof shape>): ReturnType<typeof shape> => ({ ...t, generationUuid: String(unprefix(t.generationUuid)), conversationUuid: String(unprefix(t.conversationUuid)) });
const addSession = (w: World, id: string, seat: NodeId, name: string): void => {
  w.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'running', '2020-01-01 00:00:01')").run(id, seat, name);
};

describe("mintTenure", () => {
  it.each([1.5, "bad", Buffer.from([1]), 9007199254740993n])("refuses an unsafe stored generation ordinal", (bad) => {
    const w = world(createFullTestDb());
    w.records.mintTenure(w.a, "initial", { reservedGeneration: "gen-first" });
    w.db.prepare("UPDATE occupant_tenures SET generation_ordinal = ? WHERE node_id = ?").run(bad, w.a);
    expect(() => w.records.currentTenureOf(w.a)).toThrow("stored_numeric_unavailable");
    expect(() => w.records.mintTenure(w.a, "fresh")).toThrow("stored_numeric_unavailable");
    expect(count(w, w.a)).toBe(1);
  });
  it("refuses a next generation ordinal outside the safe range", () => {
    const w = world(createFullTestDb());
    w.records.mintTenure(w.a, "initial", { reservedGeneration: "gen-first" });
    w.db.prepare("UPDATE occupant_tenures SET generation_ordinal = ? WHERE node_id = ?").run(9007199254740991n, w.a);
    expect(() => w.records.mintTenure(w.a, "fresh")).toThrow("stored_numeric_unavailable");
    expect(count(w, w.a)).toBe(1);
  });
  it("the first mint is ordinal 1 of the seat, carries the reserved generation, kind and native id, and is its own conversation", () => {
    const w = world(createFullTestDb());
    const t = w.records.mintTenure(w.a, "initial", { reservedGeneration: "gen-1", nativeSessionIdAtBoot: "native-1" });
    expect(t).toMatchObject({ nodeId: w.a, generationOrdinal: 1, generationUuid: "gen-1", kind: "initial", nativeSessionIdAtBoot: "native-1", conversationUuid: "gen-1" });
    expect(t.id).toBeTruthy();
    expect(t.bootAt).toBeTruthy();
  });

  it("with no reserved generation a fresh uuid is minted, and two mints never share one", () => {
    const w = world(createFullTestDb());
    const t1 = w.records.mintTenure(w.a, "handover");
    const t2 = w.records.mintTenure(w.a, "handover");
    expect(t1.generationUuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(t2.generationUuid).not.toBe(t1.generationUuid);
    expect(t1.nativeSessionIdAtBoot).toBeNull();
  });

  it("each mint takes the seat's highest ordinal + 1, and another seat's ledger does not count", () => {
    const w = world(createFullTestDb());
    w.records.mintTenure(w.b, "initial");
    w.records.mintTenure(w.b, "initial");
    expect(w.records.mintTenure(w.a, "initial").generationOrdinal).toBe(1);
    expect(w.records.mintTenure(w.a, "adopt").generationOrdinal).toBe(2);
    expect(w.records.mintTenure(w.a, "fresh").generationOrdinal).toBe(3);
    expect(count(w, w.a)).toBe(3);
  });

  it("a boot of a native session the seat already recorded continues that tenure: the existing row, no new generation", () => {
    const w = world(createFullTestDb());
    const first = w.records.mintTenure(w.a, "initial", { nativeSessionIdAtBoot: "n-1", reservedGeneration: "g-1" });
    w.records.mintTenure(w.a, "initial", { nativeSessionIdAtBoot: "n-2", reservedGeneration: "g-2" });
    const again = w.records.mintTenure(w.a, "handover", { nativeSessionIdAtBoot: "n-1", reservedGeneration: "g-ignored" });
    expect(again).toEqual(first);
    expect(count(w, w.a)).toBe(2);
  });

  it("a native id recorded on ANOTHER seat is not a continuation, and an empty native id is never one", () => {
    const w = world(createFullTestDb());
    w.records.mintTenure(w.b, "initial", { nativeSessionIdAtBoot: "n-1" });
    expect(w.records.mintTenure(w.a, "initial", { nativeSessionIdAtBoot: "n-1" }).generationOrdinal).toBe(1);
    w.records.mintTenure(w.a, "initial", { nativeSessionIdAtBoot: "" });
    w.records.mintTenure(w.a, "initial", { nativeSessionIdAtBoot: "" });
    expect(count(w, w.a)).toBe(3);
  });

  it("a launch that resumed its predecessor's conversation records it, however far back the conversation began", () => {
    const w = world(createFullTestDb());
    const t1 = w.records.mintTenure(w.a, "initial", { reservedGeneration: "g-1" });
    const t2 = w.records.mintTenure(w.a, "handover", { reservedGeneration: "g-2", continuesConversation: true });
    const t3 = w.records.mintTenure(w.a, "handover", { reservedGeneration: "g-3", continuesConversation: true });
    expect(t1.conversationUuid).toBe("g-1");
    expect(t2.conversationUuid).toBe("g-1");
    expect(t3.conversationUuid).toBe("g-1");
    expect(w.db.prepare("SELECT conversation_uuid AS c FROM occupant_tenures WHERE generation_uuid = 'g-1'").get()).toEqual({ c: null });
  });

  it("a continuing launch takes its PREDECESSOR's conversation, not the first one: initial, fresh (own conversation), then a resume", () => {
    const w = world(createFullTestDb());
    w.records.mintTenure(w.a, "initial", { reservedGeneration: "g-1" });
    w.records.mintTenure(w.a, "fresh", { reservedGeneration: "g-2" });
    const t3 = w.records.mintTenure(w.a, "handover", { reservedGeneration: "g-3", continuesConversation: true });
    expect(t3.conversationUuid).toBe("g-2");
    expect(w.db.prepare("SELECT conversation_uuid AS c FROM occupant_tenures WHERE generation_uuid = 'g-3'").get()).toEqual({ c: "g-2" });
  });

  it("a launch that does not continue starts its own conversation and stores none", () => {
    const w = world(createFullTestDb());
    w.records.mintTenure(w.a, "initial", { reservedGeneration: "g-1" });
    const t2 = w.records.mintTenure(w.a, "fresh", { reservedGeneration: "g-2" });
    expect(t2.conversationUuid).toBe("g-2");
    expect(w.db.prepare("SELECT conversation_uuid AS c FROM occupant_tenures WHERE generation_uuid = 'g-2'").get()).toEqual({ c: null });
  });

  it("a database before migration 125 keeps every tenure its own conversation, whatever the launch asked", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS.filter((m) => m.name < "125"));
    const w = world(db);
    w.records.mintTenure(w.a, "initial", { reservedGeneration: "g-1" });
    const t2 = w.records.mintTenure(w.a, "handover", { reservedGeneration: "g-2", continuesConversation: true });
    expect(t2.conversationUuid).toBe("g-2");
  });

  it("is atomic: a fault between the insert and the conversation update leaves no row", () => {
    const w = world(createFullTestDb());
    w.records.mintTenure(w.a, "initial", { reservedGeneration: "g-1" });
    w.db.exec("CREATE TRIGGER no_conversation BEFORE UPDATE OF conversation_uuid ON occupant_tenures BEGIN SELECT RAISE(ABORT, 'fault'); END;");
    expect(() => w.records.mintTenure(w.a, "handover", { reservedGeneration: "g-2", continuesConversation: true })).toThrow(/fault/);
    expect(count(w, w.a)).toBe(1);
    expect(w.records.currentTenureOf(w.a)?.generationUuid).toBe("g-1");
  });

  it("composes: inside a caller's transaction it is a savepoint, so the caller's rollback undoes the mint", () => {
    const w = world(createFullTestDb());
    w.records.mintTenure(w.a, "initial", { reservedGeneration: "g-1" });
    const outer = w.db.transaction(() => {
      w.records.mintTenure(w.a, "handover", { reservedGeneration: "g-2" });
      expect(count(w, w.a)).toBe(2);
      throw new Error("outer rollback");
    });
    expect(() => outer()).toThrow(/outer rollback/);
    expect(count(w, w.a)).toBe(1);
    w.db.transaction(() => { w.records.mintTenure(w.a, "handover", { reservedGeneration: "g-3" }); })();
    expect(w.records.currentTenureOf(w.a)?.generationUuid).toBe("g-3");
  });
});

describe("currentTenureOf", () => {
  it("is the seat's HIGHEST ordinal, not its newest row, and null for a seat with none", () => {
    const w = world(createFullTestDb());
    const ins = (id: string, ordinal: number, gen: string): void => {
      w.db.prepare("INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind) VALUES (?, ?, ?, ?, 'initial')").run(id, w.a, ordinal, gen);
    };
    ins("t5", 5, "g-5");
    ins("t4", 4, "g-4"); // inserted later, ordinal lower
    expect(w.records.currentTenureOf(w.a)?.generationUuid).toBe("g-5");
    expect(w.records.currentTenureOf(w.b)).toBeNull();
  });
});

describe("generationRegisteredOn", () => {
  it("is true for the exact seat and generation, current or superseded, and false for another seat's or an unknown generation", () => {
    const w = world(createFullTestDb());
    const first = w.records.mintTenure(w.a, "initial", { reservedGeneration: "g-1" });
    w.records.mintTenure(w.a, "handover", { reservedGeneration: "g-2" });
    w.records.mintTenure(w.b, "initial", { reservedGeneration: "g-b" });
    expect(w.records.tenureBootOf(w.a, "g-1")).toEqual({ at: new Date(`${first.bootAt.text.replace(" ", "T")}Z`).toISOString(), text: first.bootAt.text });
    expect(w.records.tenureBootOf(w.b, "g-1")).toBeNull();
    expect(w.records.generationRegisteredOn(w.a, "g-2")).toBe(true);
    expect(w.records.generationRegisteredOn(w.a, "g-1")).toBe(true);
    expect(w.records.generationRegisteredOn(w.a, "g-b")).toBe(false);
    expect(w.records.generationRegisteredOn(w.b, "g-1")).toBe(false);
    expect(w.records.generationRegisteredOn(w.a, "nope")).toBe(false);
    w.db.prepare("UPDATE occupant_tenures SET boot_at = ? WHERE generation_uuid = ?").run("damaged", "g-1");
    expect(w.records.tenureBootOf(w.a, "g-1")).toEqual({ at: null, text: "damaged" });
    expect(w.records.generationRegisteredOn(w.a, "g-1")).toBe(true);
  });

  it("retains unreadable boot text, including offset and impossible dates", () => {
    const w = world(createFullTestDb());
    w.records.mintTenure(w.a, "initial", { reservedGeneration: "g-1" });
    w.db.prepare("UPDATE occupant_tenures SET boot_at = ? WHERE generation_uuid = ?").run("2026-01-01T02:00:00+02:00", "g-1");
    expect(w.records.tenureBootOf(w.a, "g-1")).toEqual({ at: null, text: "2026-01-01T02:00:00+02:00" });
    w.db.prepare("UPDATE occupant_tenures SET boot_at = ? WHERE generation_uuid = ?").run("bad-time", "g-1");
    expect(w.records.tenureBootOf(w.a, "g-1")).toEqual({ at: null, text: "bad-time" });
  });

  it("retains an impossible calendar date as unreadable rather than normalizing it", () => {
    const w = world(createFullTestDb());
    w.records.mintTenure(w.a, "initial", { reservedGeneration: "g-1" });
    w.db.prepare("UPDATE occupant_tenures SET boot_at = ? WHERE generation_uuid = ?").run("2026-02-30 12:00:00", "g-1");
    expect(w.records.tenureBootOf(w.a, "g-1")).toEqual({ at: null, text: "2026-02-30 12:00:00" });
  });

  it("throws on a ledger fault, so a caller keeps its resolver-error answer", () => {
    const w = world(createFullTestDb());
    w.db.exec("PRAGMA foreign_keys = OFF; DROP TABLE applied_launch_observations; DROP TABLE applied_launch_observation_invalidations; DROP TABLE occupant_tenures;");
    expect(() => w.records.generationRegisteredOn(w.a, "g")).toThrow();
  });
});

describe("currentGenerationOfSessionName", () => {
  it("is the current generation of the seat that backs the name", () => {
    const w = world(createFullTestDb());
    addSession(w, "s1", w.a, "seat-a");
    const first = w.records.mintTenure(w.a, "initial", { reservedGeneration: "g-1" });
    w.records.mintTenure(w.a, "handover", { reservedGeneration: "g-2" });
    w.records.mintTenure(w.b, "initial", { reservedGeneration: "g-b" });
    expect(w.records.tenureBootOf(w.a, "g-1")).toEqual({ at: new Date(`${first.bootAt.text.replace(" ", "T")}Z`).toISOString(), text: first.bootAt.text });
    expect(w.records.tenureBootOf(w.b, "g-1")).toBeNull();
    expect(w.records.currentGenerationOfSessionName("seat-a")).toBe("g-2");
  });

  it("is null (UNKNOWN) for no session row, a seat with no tenure, and a database without the ledger", () => {
    const w = world(createFullTestDb());
    addSession(w, "s1", w.a, "seat-a");
    addSession(w, "s3", w.c, "seat-c");
    expect(w.records.currentGenerationOfSessionName("no-such-name")).toBeNull();
    expect(w.records.currentGenerationOfSessionName("seat-c")).toBeNull();
    w.records.mintTenure(w.a, "initial", { reservedGeneration: "g-1" });
    w.db.exec("PRAGMA foreign_keys = OFF; DROP TABLE applied_launch_observations; DROP TABLE applied_launch_observation_invalidations; DROP TABLE occupant_tenures;");
    expect(w.records.currentGenerationOfSessionName("seat-a")).toBeNull();
  });
});

// TRANSITIONAL (until U12c-6): SessionRegistry keeps its own copy. Two seats of one database, one minted through each, compared whole.
describe("the registry's copy and the port answer alike (transitional)", () => {
  const SCRIPT: [Parameters<SessionRegistry["mintOccupantTenure"]>[1], string | null, string, boolean][] = [
    ["initial", "n-1", "g-1", false],
    ["handover", "n-2", "g-2", true],
    ["handover", "n-2", "g-ignored", false], // a continuation by native id
    ["adopt", null, "g-3", true],
    ["fresh", "", "g-4", false],
  ];

  it("every step of one script returns the same whole tenure from both copies, and their ledgers end equal", () => {
    const w = world(createFullTestDb());
    for (const [kind, native, gen, continues] of SCRIPT) {
      const viaPort = w.records.mintTenure(w.a, kind, { nativeSessionIdAtBoot: native, reservedGeneration: gen, continuesConversation: continues });
      const viaRegistry = w.registry.mintOccupantTenure(w.b, kind, native, `r-${gen}`, continues); // a generation is unique across seats: the registry's carry an r- prefix
      expect(shape(viaPort)).toEqual(unprefixed(shape(viaRegistry)));
    }
    const ledger = (seat: NodeId): unknown[] => w.db.prepare("SELECT generation_ordinal, generation_uuid, kind, native_session_id_at_boot, conversation_uuid FROM occupant_tenures WHERE node_id = ? ORDER BY generation_ordinal").all(seat);
    expect(ledger(w.a)).toEqual((ledger(w.b) as Record<string, unknown>[]).map((r) => ({ ...r, generation_uuid: unprefix(r["generation_uuid"]), conversation_uuid: unprefix(r["conversation_uuid"]) })));
    expect(shape(must(w.records.currentTenureOf(w.a)))).toEqual(unprefixed(shape(must(w.registry.currentOccupantTenure(w.b)))));
    expect(w.records.currentTenureOf(w.c)).toEqual(w.registry.currentOccupantTenure(w.c));
  });

  it("registered-on and the session-name resolver answer what the registry's copies answer", () => {
    const w = world(createFullTestDb());
    addSession(w, "s1", w.a, "seat-a");
    w.records.mintTenure(w.a, "initial", { reservedGeneration: "g-1" });
    w.records.mintTenure(w.a, "handover", { reservedGeneration: "g-2" });
    for (const [seat, gen] of [[w.a, "g-1"], [w.a, "g-2"], [w.a, "g-x"], [w.b, "g-1"]] as const) {
      expect(w.records.generationRegisteredOn(seat, gen)).toBe(w.registry.isOccupantGenerationRegistered(seat, gen));
    }
    for (const name of ["seat-a", "none"]) expect(w.records.currentGenerationOfSessionName(name)).toBe(w.registry.currentOccupantGenerationForSession(name));
  });
});

describe("a service built without the port fails loudly where it needs a tenure", () => {
  it.each<[string, () => unknown]>([
    ["currentTenureOf", () => UNAVAILABLE_SESSION_RECORDS.currentTenureOf(mintNodeId("n"))],
    ["generationRegisteredOn", () => UNAVAILABLE_SESSION_RECORDS.generationRegisteredOn(mintNodeId("n"), "g")],
    ["tenureBootOf", () => UNAVAILABLE_SESSION_RECORDS.tenureBootOf(mintNodeId("n"), "g")],
    ["mintTenure", () => UNAVAILABLE_SESSION_RECORDS.mintTenure(mintNodeId("n"), "initial")],
    ["currentGenerationOfSessionName", () => UNAVAILABLE_SESSION_RECORDS.currentGenerationOfSessionName("x")],
  ])("%s throws", (name, call) => {
    expect(call).toThrow(name);
  });
});

// U12c-3 review F1 and F2 (verify-qa, 2026-11-24): the two pins the parity file lacked.
describe("duplicate native ids and the whole returned tenure (review F1, F2)", () => {
  /** Two tenures of one seat that name the same native session (the schema does not forbid it), with distinct ids and boot times, then the row as stored. */
  const seedDuplicates = (w: World, seat: NodeId, prefix: string): void => {
    const ins = w.db.prepare("INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, conversation_uuid, kind, native_session_id_at_boot, boot_at) VALUES (?, ?, ?, ?, ?, 'initial', 'dup', ?)");
    ins.run(`${prefix}-id1`, seat, 1, `${prefix}-g1`, `${prefix}-g1`, "2020-01-01 00:00:01");
    ins.run(`${prefix}-id2`, seat, 2, `${prefix}-g2`, `${prefix}-g2`, "2020-02-02 00:00:02");
  };
  const stored = (w: World, generationUuid: string): { id: string; boot_at: string } =>
    w.db.prepare("SELECT id, boot_at FROM occupant_tenures WHERE generation_uuid = ?").get(generationUuid) as { id: string; boot_at: string };

  it("F1: a boot of a native id two rows of the seat share continues the HIGHEST ordinal, through both copies", () => {
    const w = world(createFullTestDb());
    seedDuplicates(w, w.a, "p");
    seedDuplicates(w, w.b, "r");
    const viaPort = w.records.mintTenure(w.a, "handover", { nativeSessionIdAtBoot: "dup", reservedGeneration: "p-new" });
    const viaRegistry = w.registry.mintOccupantTenure(w.b, "handover", "dup", "r-new", false);
    expect(viaPort.generationOrdinal).toBe(2);
    expect(viaPort.generationUuid).toBe("p-g2");
    expect(viaRegistry.generationOrdinal).toBe(2);
    expect(viaRegistry.generationUuid).toBe("r-g2");
    expect(count(w, w.a)).toBe(2);
    expect(count(w, w.b)).toBe(2);
  });

  it("F2: the returned id and bootAt are the stored row's own, from mint (new row and continuation) and from currentTenureOf, in both copies", () => {
    const w = world(createFullTestDb());
    const minted = w.records.mintTenure(w.a, "initial", { nativeSessionIdAtBoot: "n-1", reservedGeneration: "g-1" });
    const mintedReg = w.registry.mintOccupantTenure(w.b, "initial", "n-1", "r-g-1", false);
    for (const [t, uuid] of [[minted, "g-1"], [mintedReg, "r-g-1"]] as const) {
      const row = stored(w, uuid);
      expect(t.id).toBe(row.id);
      expect(t.bootAt.text).toBe(row.boot_at);
    }
    const again = w.records.mintTenure(w.a, "handover", { nativeSessionIdAtBoot: "n-1", reservedGeneration: "g-x" });
    const againReg = w.registry.mintOccupantTenure(w.b, "handover", "n-1", "r-g-x", false);
    expect(again.id).toBe(stored(w, "g-1").id);
    expect(again.bootAt.text).toBe(stored(w, "g-1").boot_at);
    expect(againReg.id).toBe(stored(w, "r-g-1").id);
    expect(againReg.bootAt.text).toBe(stored(w, "r-g-1").boot_at);
    const cur = must(w.records.currentTenureOf(w.a));
    const curReg = must(w.registry.currentOccupantTenure(w.b));
    expect(cur.id).toBe(stored(w, "g-1").id);
    expect(cur.bootAt.text).toBe(stored(w, "g-1").boot_at);
    expect(curReg.id).toBe(stored(w, "r-g-1").id);
    expect(curReg.bootAt.text).toBe(stored(w, "r-g-1").boot_at);
    expect(minted.id).not.toBe(mintedReg.id);
  });
});

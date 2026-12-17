// workspaces-pocg.9.7 U12c-2: the seat's binding behind the Session aggregate's port. bindingOf and bind are the questions and the write that
// SessionRegistry.getBindingForNode and updateBinding answered; the adapter holds its own copy of that SQL (option (a), CoS 2026-11-24 12:03Z: the adapter
// takes the registry, so the registry cannot take the port) until U12c-6 deletes the registry's. A parity test runs both on one fixture so the two copies
// cannot drift while both exist.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SessionRecordsUnavailableError, UNAVAILABLE_SESSION_RECORDS } from "../src/domain/session-records.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import type { NodeId } from "../src/domain/node-id.js";
import type { Binding, BindingFields } from "../src/domain/types.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
interface Fixture { db: Database.Database; rigRepo: RigRepository; registry: SessionRegistry; records: SqliteSessionRecords; seat: () => NodeId }

const open: Database.Database[] = [];
afterEach(() => { while (open.length) must(open.pop()).close(); });

function fixture(db: Database.Database): Fixture {
  open.push(db);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const registry = new SessionRegistry(new SqliteSessionRecords(db));
  const records = new SqliteSessionRecords(db);
  let n = 0;
  const rig = rigRepo.createRig("rig");
  return { db, rigRepo, registry, records, seat: () => rigRepo.addNode(rig.id, mintLogicalId(`seat${String(++n)}`)).id };
}
const full = (): Fixture => fixture(createFullTestDb());
/** A database that stops before migration 121: no terminal_address column. */
const preAddress = (): Fixture => { const db = createDb(); migrate(db, ALL_MIGRATIONS.filter((m) => m.name < "121")); return fixture(db); };

const rows = (db: Database.Database, seat: NodeId): Record<string, unknown>[] => db.prepare("SELECT * FROM bindings WHERE node_id = ?").all(seat) as Record<string, unknown>[];
const SIX: readonly [keyof BindingFields & keyof Binding, string, string][] = [
  ["attachmentType", "hc", "external_cli"],
  ["tmuxSession", "a@rig", "b@rig"],
  ["tmuxWindow", "w1", "w2"],
  ["tmuxPane", "%1", "%2"],
  ["terminalAddress", "t1", "t2"],
  ["externalSessionName", "ext-a", "ext-b"],
];
const first = (): BindingFields => Object.fromEntries(SIX.map(([k, a]) => [k, a]));

describe("bindingOf", () => {
  let f: Fixture;
  beforeEach(() => { f = full(); });

  it("is null for a seat with no binding row", () => {
    expect(f.records.bindingOf(f.seat())).toBeNull();
  });

  it("answers the row as a Binding: every column, the default type, and the row's own id and updated_at", () => {
    const seat = f.seat();
    seedSeatBinding(f.registry, seat, first());
    const row = must(rows(f.db, seat)[0]);
    expect(f.records.bindingOf(seat)).toEqual({
      id: row["id"], nodeId: seat, attachmentType: "hc", tmuxSession: "a@rig", tmuxWindow: "w1", tmuxPane: "%1",
      terminalAddress: "t1", externalSessionName: "ext-a", updatedAt: row["updated_at"],
    });
  });

  it("a row with nothing but its seat reads as a tmux binding with null columns (the NULL address and name stay null, not undefined)", () => {
    const seat = f.seat();
    seedSeatBinding(f.registry, seat, {});
    expect(f.records.bindingOf(seat)).toMatchObject({ attachmentType: "tmux", tmuxSession: null, tmuxWindow: null, tmuxPane: null, terminalAddress: null, externalSessionName: null });
  });

  it("asks only the seat it was given", () => {
    const [a, b] = [f.seat(), f.seat()];
    seedSeatBinding(f.registry, a, { tmuxSession: "a@rig" });
    expect(f.records.bindingOf(b)).toBeNull();
    expect(f.records.bindingOf(a)?.tmuxSession).toBe("a@rig");
  });
});

describe("bind", () => {
  let f: Fixture;
  beforeEach(() => { f = full(); });

  it("inserts a row when the seat has none, one row, the fields as given", () => {
    const seat = f.seat();
    const bound = f.records.bind(seat, first());
    expect(rows(f.db, seat)).toHaveLength(1);
    expect(bound).toMatchObject({ nodeId: seat, attachmentType: "hc", tmuxSession: "a@rig", tmuxWindow: "w1", tmuxPane: "%1", terminalAddress: "t1", externalSessionName: "ext-a" });
    expect(f.records.bindingOf(seat)).toEqual(bound);
  });

  it("an insert with no fields is a tmux row with null columns", () => {
    const seat = f.seat();
    expect(f.records.bind(seat, {})).toMatchObject({ attachmentType: "tmux", tmuxSession: null, tmuxWindow: null, tmuxPane: null, terminalAddress: null, externalSessionName: null });
  });

  it.each(SIX)("an insert leaves %s null when it is not given (the other five are given)", (key) => {
    const seat = f.seat();
    const fields = { ...first() };
    Reflect.deleteProperty(fields, key);
    const bound = f.records.bind(seat, fields);
    expect(bound[key]).toBe(key === "attachmentType" ? "tmux" : null);
  });

  it.each(SIX)("an update that gives only %s overwrites that column and keeps the other five", (key, _a, replacement) => {
    const seat = f.seat();
    f.records.bind(seat, first());
    const bound = f.records.bind(seat, { [key]: replacement });
    const expected: Record<string, unknown> = { ...first(), [key]: replacement };
    for (const [k] of SIX) expect(bound[k], `${String(k)} after giving only ${String(key)}`).toBe(expected[k]);
  });

  it("an update that gives nothing changes no column", () => {
    const seat = f.seat();
    const before = f.records.bind(seat, first());
    const after = f.records.bind(seat, {});
    expect(typeof after.updatedAt).toBe("string");
    expect(after).toEqual({ ...before, updatedAt: after.updatedAt });
  });

  it("an update keeps the row (its id) and does not add one", () => {
    const seat = f.seat();
    const id = f.records.bind(seat, first()).id;
    f.records.bind(seat, { tmuxPane: "%9" });
    expect(rows(f.db, seat)).toHaveLength(1);
    expect(f.records.bindingOf(seat)?.id).toBe(id);
  });

  it("an update stamps updated_at; an insert takes the column default", () => {
    const seat = f.seat();
    f.records.bind(seat, first());
    f.db.prepare("UPDATE bindings SET updated_at = '2000-01-01 00:00:00' WHERE node_id = ?").run(seat);
    const bound = f.records.bind(seat, { tmuxPane: "%2" });
    expect(bound.updatedAt).not.toBe("2000-01-01 00:00:00");
    expect(bound.updatedAt).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  });

  it("runs inside the caller's transaction: a rollback after it leaves no row, and an update is undone", () => {
    const seat = f.seat();
    expect(() => f.db.transaction(() => { f.records.bind(seat, first()); throw new Error("fault after the write"); })()).toThrow("fault after the write");
    expect(rows(f.db, seat)).toHaveLength(0);
    f.records.bind(seat, first());
    expect(() => f.db.transaction(() => { f.records.bind(seat, { tmuxPane: "%rolled" }); throw new Error("fault"); })()).toThrow("fault");
    expect(f.records.bindingOf(seat)?.tmuxPane).toBe("%1");
  });

  it("is atomic on its own: a fault in the write leaves the table as it was", () => {
    const seat = f.seat();
    f.records.bind(seat, first());
    f.db.exec("CREATE TRIGGER refuse_update BEFORE UPDATE ON bindings BEGIN SELECT RAISE(ABORT, 'refused'); END;");
    expect(() => f.records.bind(seat, { tmuxPane: "%no" })).toThrow("refused");
    f.db.exec("DROP TRIGGER refuse_update");
    expect(f.records.bindingOf(seat)?.tmuxPane).toBe("%1");
    f.db.exec("CREATE TRIGGER refuse_insert BEFORE INSERT ON bindings BEGIN SELECT RAISE(ABORT, 'refused'); END;");
    const other = f.seat();
    expect(() => f.records.bind(other, first())).toThrow("refused");
    expect(rows(f.db, other)).toHaveLength(0);
  });
});

describe("a database that stops before migration 121 (no terminal_address column)", () => {
  it("binds and reads without the column: the address is accepted and ignored, never written, and reads null", () => {
    const f = preAddress();
    const seat = f.seat();
    expect(f.records.bind(seat, { tmuxSession: "a@rig", tmuxPane: "%1", terminalAddress: "t1" })).toMatchObject({ tmuxSession: "a@rig", tmuxPane: "%1", terminalAddress: null });
    expect(f.records.bind(seat, { tmuxPane: "%2" })).toMatchObject({ tmuxPane: "%2", terminalAddress: null });
    expect(f.records.bindingOf(seat)).toMatchObject({ tmuxPane: "%2", terminalAddress: null });
  });

  it("control: the same call on a full database stores the address", () => {
    const f = full();
    const seat = f.seat();
    expect(f.records.bind(seat, { tmuxPane: "%1", terminalAddress: "t1" }).terminalAddress).toBe("t1");
  });
});

describe("parity with SessionRegistry (the two copies of the binding SQL, until U12c-6 deletes the registry's)", () => {
  it("preserves a non-canonical stored binding timestamp through the registry reader", () => {
    const f = full();
    const seat = f.seat();
    seedSeatBinding(f.registry, seat, first());
    const timestamp = "2031-02-03T04:05:06.789+02:30";
    f.db.prepare("UPDATE bindings SET updated_at = ? WHERE node_id = ?").run(timestamp, seat);
    const row = must(rows(f.db, seat)[0]);
    expect(f.registry.getBindingForNode(seat)).toEqual({
      id: row["id"], nodeId: seat, attachmentType: "hc", tmuxSession: "a@rig", tmuxWindow: "w1", tmuxPane: "%1",
      terminalAddress: "t1", externalSessionName: "ext-a", updatedAt: timestamp,
    });
  });
  /** What must agree: every column but the ids (a fresh ULID per row and per seat) and the timestamp (the wall clock; its shape is pinned separately). */
  const omit = (o: object, keys: string[]): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
  const shape = (b: Binding | null): Omit<Binding, "id" | "nodeId" | "updatedAt"> | null => (b ? (omit(b, ["id", "nodeId", "updatedAt"]) as Omit<Binding, "id" | "nodeId" | "updatedAt">) : null);
  const SEQUENCE: BindingFields[] = [
    {}, first(), { tmuxPane: "%7" }, { terminalAddress: "t9", attachmentType: "hc" }, { externalSessionName: mintSessionName("ext-z") }, { attachmentType: "external_cli", tmuxSession: "z@rig" }, {},
  ];

  it.each([["a full database", full], ["a database before migration 121", preAddress]] as const)("on %s, a sequence of partial writes answers the same Binding and leaves the same row", (_n, make) => {
    const [a, b] = [make(), make()];
    const [seatA, seatB] = [a.seat(), b.seat()];
    expect(shape(a.records.bindingOf(seatA))).toEqual(shape(b.registry.getBindingForNode(seatB)));
    for (const fields of SEQUENCE) {
      const fromPort = a.records.bind(seatA, fields);
      const fromRegistry = seedSeatBinding(b.registry, seatB, fields);
      expect(shape(fromPort), JSON.stringify(fields)).toEqual(shape(fromRegistry));
      expect(fromPort.updatedAt).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
      expect(shape(a.records.bindingOf(seatA))).toEqual(shape(b.registry.getBindingForNode(seatB)));
      const strip = (r: Record<string, unknown>) => omit(r, ["id", "node_id", "updated_at"]);
      expect(rows(a.db, seatA).map(strip)).toEqual(rows(b.db, seatB).map(strip));
    }
  });

  /** verify-screen N1 (Q5): the rows above leave `updated_at` out of every comparison and write in one wall-clock second, so a registry copy that stopped stamping would pass them. Here both rows are set to a
   *  fixed time long before now, so a stamp is the only thing that can move it, and each copy is asked on its own. */
  it.each([["a full database", full], ["a database before migration 121", preAddress]] as const)("on %s, an update stamps updated_at in the registry's copy as well as the port's", (_n, make) => {
    const OLD = "2000-01-01 00:00:00";
    const [a, b] = [make(), make()];
    const [seatA, seatB] = [a.seat(), b.seat()];
    a.records.bind(seatA, first());
    seedSeatBinding(b.registry, seatB, first());
    for (const [db, seat] of [[a.db, seatA], [b.db, seatB]] as const) db.prepare("UPDATE bindings SET updated_at = ? WHERE node_id = ?").run(OLD, seat);
    const fromPort = a.records.bind(seatA, { tmuxPane: "%9" });
    const fromRegistry = seedSeatBinding(b.registry, seatB, { tmuxPane: "%9" });
    for (const [who, bound] of [["the port", fromPort], ["the registry", fromRegistry]] as const) {
      expect(bound.updatedAt, `${who} moved updated_at off the fixed old time`).not.toBe(OLD);
      expect(bound.updatedAt, who).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    }
    for (const [db, seat] of [[a.db, seatA], [b.db, seatB]] as const) expect((rows(db, seat)[0] as { updated_at: string }).updated_at).not.toBe(OLD);
  });

  it("an absent row answers null on both", () => {
    const f = full();
    const seat = f.seat();
    expect(f.records.bindingOf(seat)).toBeNull();
    expect(f.registry.getBindingForNode(seat)).toBeNull();
  });
});

describe("the unavailable port", () => {
  it("refuses bindingOf loudly", () => {
    const seat = "node-x" as NodeId;
    expect(() => UNAVAILABLE_SESSION_RECORDS.bindingOf(seat)).toThrow(SessionRecordsUnavailableError);
  });
});


import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { SqliteSelfHostIdentityRecords } from "../src/adapters/sqlite-self-host-identity-records.js";
import type { SelfHostIdentity, SelfHostIdentityRecords } from "../src/domain/self-host-identity-records.js";
import { reconcileSelfHostIdentity } from "../src/domain/seat-identity-reconciler.js";
import { parseInstant, type Instant } from "../src/domain/time-values.js";

// workspaces-pocg.10.6: the SelfHostIdentityRecords port through its SQLite adapter, row by row what SelfHostIdentityStore did, and the
// decision function over an in-memory fake of the port (the domain core needs no database).
const T0 = parseInstant("2026-11-25T00:00:00.000Z");
const T1 = parseInstant("2026-11-25T01:00:00.000Z");
const ROWS = "SELECT singleton, host_id, minted_at, reconciled_at FROM self_host_identity";

describe("SqliteSelfHostIdentityRecords", () => {
  let db: Database.Database;
  let records: SqliteSelfHostIdentityRecords;
  beforeEach(() => {
    db = createFullTestDb();
    records = new SqliteSelfHostIdentityRecords(db);
  });
  afterEach(() => db.close());

  it("current is null before any mint, and null (not a throw) when the table is absent", () => {
    expect(records.current()).toBeNull();
    db.exec("DROP TABLE self_host_identity");
    expect(records.current()).toBeNull();
  });

  it("mint stores the singleton row with minted and reconciled at the same moment, and returns what it stored", () => {
    expect(records.mint("mars-01", T0)).toEqual({ hostId: "mars-01", mintedAt: { at: T0, text: T0 }, reconciledAt: { at: T0, text: T0 } });
    expect(db.prepare(ROWS).all()).toEqual([{ singleton: 1, host_id: "mars-01", minted_at: T0, reconciled_at: T0 }]);
    expect(records.current()).toEqual({ hostId: "mars-01", mintedAt: { at: T0, text: T0 }, reconciledAt: { at: T0, text: T0 } });
  });

  it("a second mint is refused and leaves the first record as it was", () => {
    records.mint("mars-01", T0);
    expect(() => records.mint("mars-02", T1)).toThrow(/UNIQUE|PRIMARY KEY|constraint/i);
    expect(db.prepare(ROWS).all()).toEqual([{ singleton: 1, host_id: "mars-01", minted_at: T0, reconciled_at: T0 }]);
  });

  it("markReconciled advances only reconciled_at; the host id and the minted time never move", () => {
    records.mint("mars-01", T0);
    records.markReconciled(T1);
    expect(db.prepare(ROWS).all()).toEqual([{ singleton: 1, host_id: "mars-01", minted_at: T0, reconciled_at: T1 }]);
  });

  it("markReconciled with no record writes nothing and does not invent one", () => {
    records.markReconciled(T1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM self_host_identity").get()).toEqual({ n: 0 });
  });

  it("a stored time no reading parses reads back with at null and its raw text; the record is still returned", () => {
    db.prepare("INSERT INTO self_host_identity (singleton, host_id, minted_at, reconciled_at) VALUES (1, 'mars-01', '2026-11-25T00:00:00+01:00', ?)").run(T1);
    expect(records.current()).toEqual({ hostId: "mars-01", mintedAt: { at: null, text: "2026-11-25T00:00:00+01:00" }, reconciledAt: { at: T1, text: T1 } });
  });

  it("SQLite's own UTC datetime text reads back at its moment, its raw text kept (workspaces-j4r2: one StoredTime meaning)", () => {
    db.prepare("INSERT INTO self_host_identity (singleton, host_id, minted_at, reconciled_at) VALUES (1, 'mars-01', '2026-11-25 00:00:00', ?)").run(T1);
    expect(records.current()).toEqual({ hostId: "mars-01", mintedAt: { at: "2026-11-25T00:00:00.000Z", text: "2026-11-25 00:00:00" }, reconciledAt: { at: T1, text: T1 } });
  });
});

class InMemorySelfHostIdentity implements SelfHostIdentityRecords {
  record: SelfHostIdentity | null = null;
  readonly calls: string[] = [];
  current(): SelfHostIdentity | null { this.calls.push("current"); return this.record; }
  mint(hostId: string, at: Instant): SelfHostIdentity {
    this.calls.push("mint");
    this.record = { hostId, mintedAt: { at, text: at }, reconciledAt: { at, text: at } };
    return this.record;
  }
  markReconciled(at: Instant): void {
    this.calls.push("markReconciled");
    if (this.record) this.record = { ...this.record, reconciledAt: { at, text: at } };
  }
}

describe("reconcileSelfHostIdentity over an in-memory SelfHostIdentityRecords", () => {
  it("first boot mints once; the next boot keeps the id and only marks it reconciled", () => {
    const fake = new InMemorySelfHostIdentity();
    const first = reconcileSelfHostIdentity(fake, { nowIso: T0, hostNameCandidate: "mars-01", log: () => { return; } });
    expect(first).toEqual({ hostId: "mars-01", minted: true, conflict: null });
    const second = reconcileSelfHostIdentity(fake, { nowIso: T1, hostNameCandidate: "mars-01", log: () => { return; } });
    expect(second).toEqual({ hostId: "mars-01", minted: false, conflict: null });
    expect(fake.calls).toEqual(["current", "mint", "current", "markReconciled"]);
    expect(fake.record?.mintedAt.at).toBe(T0);
    expect(fake.record?.reconciledAt.at).toBe(T1);
  });
});

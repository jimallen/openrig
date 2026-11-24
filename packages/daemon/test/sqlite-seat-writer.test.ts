// workspaces-pocg.10.5: what only the SQLite write ACL can show. The shared contract table (seat-contract.test.ts) runs every SeatWriter row
// against the fake and against this adapter; the rows here pin the persistence behaviour the fake has no way to express: the parity of the
// identity writes with the SeatIdentityStore they replace, the connection guard, and the transaction every operation runs in.
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import { logicalId } from "../src/domain/logical-id.js";
import { nodeId } from "../src/domain/node-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { seatId, type SeatIdentity } from "../src/domain/seat/seat.js";
import { createFullTestDb } from "./helpers/test-app.js";

const RIG = rigId("RIG1");
const DEV = seatId(RIG, logicalId("dev.impl"));
const QA = seatId(RIG, logicalId("dev.qa"));
const OBSERVED: SeatIdentity = {
  verdict: "pane_missing", evidenceSource: "tmux_session", reason: "session_missing",
  evidence: { registeredPane: "%3", observedPid: 42, observedCommand: "claude", matchedLayer: 2 }, sessionName: "dev-impl@r1", observedAt: "2026-11-24T10:00:00.000Z",
};
const VERDICT_ROWS = "SELECT * FROM seat_identity_verdicts ORDER BY node_id";

describe("SqliteSeatWriter: persistence behaviour", () => {
  let db: Database.Database;
  let writer: SqliteSeatWriter;
  beforeEach(() => {
    db = createFullTestDb();
    writer = new SqliteSeatWriter(db, new SessionRegistry(db));
    db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(RIG, "r1");
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('N-DEV', ?, 'dev.impl')").run(RIG);
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('N-QA', ?, 'dev.qa')").run(RIG);
  });
  afterEach(() => db.close());

  it("parity: recordIdentityVerdict leaves the same row the store's upsert left, on insert and on conflict", () => {
    const viaStore = createFullTestDb();
    try {
      viaStore.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(RIG, "r1");
      viaStore.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('N-DEV', ?, 'dev.impl')").run(RIG);
      const store = new SeatIdentityStore(viaStore);
      const second: SeatIdentity = { ...OBSERVED, verdict: "verified", evidenceSource: null, reason: null, observedAt: "2026-11-24T11:00:00.000Z" };
      for (const v of [OBSERVED, second]) {
        const { observedAt, ...rest } = v;
        store.upsert({ nodeId: nodeId("N-DEV"), ...rest, observedAt });
        expect(writer.recordIdentityVerdict(DEV, v)).toEqual({ kind: "done" });
        expect(db.prepare(VERDICT_ROWS).all()).toEqual(viaStore.prepare(VERDICT_ROWS).all());
      }
      expect(db.prepare("SELECT COUNT(*) AS n FROM seat_identity_verdicts").get()).toEqual({ n: 1 });
    } finally { viaStore.close(); }
  });

  it("named change: a verdict for a seat whose node row is gone is no-seat and writes nothing (the store inserted an orphan row)", () => {
    expect(writer.recordIdentityVerdict(seatId(RIG, logicalId("dev.gone")), OBSERVED)).toEqual({ kind: "no-seat" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_identity_verdicts").get()).toEqual({ n: 0 });
    new SeatIdentityStore(db).upsert({ nodeId: nodeId("N-GONE"), ...OBSERVED });
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_identity_verdicts").get()).toEqual({ n: 1 });
  });

  it("parity: an absent verdict table makes the write throw, as the store's upsert did", () => {
    db.exec("DROP TABLE seat_identity_verdicts");
    expect(() => writer.recordIdentityVerdict(DEV, OBSERVED)).toThrow(/no such table/);
    expect(() => new SeatIdentityStore(db).upsert({ nodeId: nodeId("N-DEV"), ...OBSERVED })).toThrow(/no such table/);
  });

  it("parity: keepIdentityVerdictsOnly is global and removes the orphan row of a deleted node, as pruneExcept did", () => {
    writer.recordIdentityVerdict(DEV, OBSERVED);
    writer.recordIdentityVerdict(QA, OBSERVED);
    db.prepare("INSERT INTO seat_identity_verdicts (node_id, verdict, observed_at) VALUES ('N-ORPHAN', 'verified', '2026-11-24T09:00:00.000Z')").run();
    writer.keepIdentityVerdictsOnly([DEV, seatId(RIG, logicalId("dev.gone"))]);
    expect((db.prepare("SELECT node_id FROM seat_identity_verdicts").all() as Array<{ node_id: string }>).map((r) => r.node_id)).toEqual(["N-DEV"]);
  });

  it("keepIdentityVerdictsOnly with an absent verdict table has nothing to drop; any other failure is not swallowed", () => {
    db.exec("DROP TABLE seat_identity_verdicts");
    expect(() => writer.keepIdentityVerdictsOnly([DEV])).not.toThrow();
    db.exec("CREATE VIEW seat_identity_verdicts AS SELECT * FROM a_table_that_is_not_there");
    expect(() => writer.keepIdentityVerdictsOnly([DEV])).toThrow(/a_table_that_is_not_there/);
  });

  it("a registry on another connection is refused at construction, before any write", () => {
    const other = createFullTestDb();
    try {
      expect(() => new SqliteSeatWriter(db, new SessionRegistry(other))).toThrow(/different connection/);
    } finally { other.close(); }
  });

  it("every status write is the registry's: a launch leaves the occupant tenure and fresh mark the registry writes, and a stop of a superseded row writes nothing", () => {
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('S1', 'N-DEV', 'dev-impl@r1', 'running')").run();
    const launched = writer.launchFreshSession(DEV, sessionName("dev-impl@r1"));
    expect(launched.kind).toBe("launched");
    expect(db.prepare("SELECT COUNT(*) AS n FROM occupant_tenures WHERE node_id = 'N-DEV'").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT fresh_start FROM sessions WHERE id <> 'S1'").get()).toEqual({ fresh_start: 1 });
    db.prepare("UPDATE sessions SET status = 'superseded'").run();
    expect(writer.recordStop(DEV, "on-purpose")).toEqual({ kind: "noop" });
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions ORDER BY id").all()).toEqual([{ status: "superseded", intentionally_stopped: 0 }, { status: "superseded", intentionally_stopped: 0 }]);
  });

  it("a connection guard: the writer answers true only for the handle it was built on", () => {
    expect(writer.sharesConnectionWith(db)).toBe(true);
    expect(writer.sharesConnectionWith(createFullTestDb())).toBe(false);
  });

  it("a launch that fails part way writes nothing: the supersede is rolled back with it", () => {
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('S1', 'N-DEV', 'dev-impl@r1', 'running')").run();
    db.exec("CREATE TRIGGER refuse_new_session BEFORE INSERT ON sessions WHEN NEW.id <> 'S1' BEGIN SELECT RAISE(ABORT, 'refused by test'); END");
    expect(() => writer.launchFreshSession(DEV, sessionName("dev-impl@r1"))).toThrow(/refused by test/);
    expect(db.prepare("SELECT status FROM sessions WHERE id = 'S1'").get()).toEqual({ status: "running" });
  });
});

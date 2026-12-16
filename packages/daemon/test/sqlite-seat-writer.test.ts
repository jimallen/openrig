// workspaces-pocg.10.5: what only the SQLite write ACL can show. The shared contract table (seat-contract.test.ts) runs every SeatWriter row
// against the fake and against this adapter; the rows here pin the persistence behaviour the fake has no way to express: the parity of the
// identity writes with the SeatIdentityStore they replace, the connection guard, and the transaction every operation runs in.
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { logicalId } from "../src/domain/logical-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { seatId, type SeatIdentity } from "../src/domain/seat/seat.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { parseInstant } from "../src/domain/time-values.js";

const RIG = rigId("RIG1");
const DEV = seatId(RIG, logicalId("dev.impl"));
const QA = seatId(RIG, logicalId("dev.qa"));
const OBSERVED: SeatIdentity = {
  verdict: "pane_missing", evidenceSource: "tmux_session", reason: "session_missing",
  evidence: { registeredPane: "%3", observedPid: 42, observedCommand: "claude", matchedLayer: 2 }, sessionName: "dev-impl@r1", observedAt: parseInstant("2026-11-24T10:00:00.000Z"),
};
const VERDICT_ROWS = "SELECT * FROM seat_identity_verdicts ORDER BY node_id";

describe("SqliteSeatWriter: persistence behaviour", () => {
  let db: Database.Database;
  let writer: SqliteSeatWriter;
  beforeEach(() => {
    db = createFullTestDb();
    writer = new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db)));
    db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(RIG, "r1");
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('N-DEV', ?, 'dev.impl')").run(RIG);
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('N-QA', ?, 'dev.qa')").run(RIG);
  });
  afterEach(() => db.close());

  const rowOf = (v: SeatIdentity) => ({
    node_id: "N-DEV", verdict: v.verdict, evidence_source: v.evidenceSource, reason: v.reason, registered_pane: v.evidence.registeredPane,
    observed_pid: v.evidence.observedPid, observed_command: v.evidence.observedCommand, matched_layer: v.evidence.matchedLayer,
    session_name: v.sessionName, observed_at: v.observedAt,
  });

  it("recordIdentityVerdict leaves one row per node, column for column the verdict, on insert and on conflict (the shape the removed store's upsert left)", () => {
    const second: SeatIdentity = { ...OBSERVED, verdict: "verified", evidenceSource: null, reason: null, observedAt: parseInstant("2026-11-24T11:00:00.000Z") };
    for (const v of [OBSERVED, second]) {
      expect(writer.recordIdentityVerdict(DEV, v)).toEqual({ kind: "done" });
      expect(db.prepare(VERDICT_ROWS).all()).toEqual([rowOf(v)]);
    }
  });

  // workspaces-pocg.10.5.5 (O2): restore's mismatch proof ran through the store, whose read answered "none" on an absent table.
  it("recordIdentityMismatch on a fixture with no verdict table is a no-op, not a throw (the store's read answered none)", () => {
    db.exec("DROP TABLE seat_identity_verdicts");
    expect(writer.recordIdentityMismatch(DEV, "process_identity_mismatch")).toEqual({ kind: "noop" });
  });

  // verify-screen N1 (pocg.10.5.5): only the verdict table's own absence is swallowed, not any absent table, nor one that merely starts with its name.
  it.each(["seat_identity_verdicts_archive", "other_table"])("recordIdentityMismatch still throws when a trigger on the verdict table reads the absent table %s", (missing) => {
    expect(writer.recordIdentityVerdict(DEV, OBSERVED)).toEqual({ kind: "done" });
    db.exec(`CREATE TRIGGER verdict_audit BEFORE UPDATE ON seat_identity_verdicts BEGIN SELECT * FROM ${missing}; END`);
    expect(() => writer.recordIdentityMismatch(DEV, "process_identity_mismatch")).toThrow(new RegExp(`no such table: (main\\.)?${missing}`));
  });

  it("recordIdentityMismatch still throws on a failure that is not the absent table", () => {
    db.exec("DROP TABLE seat_identity_verdicts; CREATE TABLE seat_identity_verdicts (node_id TEXT PRIMARY KEY)");
    expect(() => writer.recordIdentityMismatch(DEV, "process_identity_mismatch")).toThrow(/no such column/);
  });

  it("a verdict for a seat whose node row is gone is no-seat and writes nothing (the removed store inserted an orphan row)", () => {
    expect(writer.recordIdentityVerdict(seatId(RIG, logicalId("dev.gone")), OBSERVED)).toEqual({ kind: "no-seat" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_identity_verdicts").get()).toEqual({ n: 0 });
  });

  it("an absent verdict table makes the write throw (the removed store's upsert did too)", () => {
    db.exec("DROP TABLE seat_identity_verdicts");
    expect(() => writer.recordIdentityVerdict(DEV, OBSERVED)).toThrow(/no such table/);
  });

  it("parity: keepIdentityVerdictsOnly is global and removes the orphan row of a deleted node, as pruneExcept did", () => {
    writer.recordIdentityVerdict(DEV, OBSERVED);
    writer.recordIdentityVerdict(QA, OBSERVED);
    db.prepare("INSERT INTO seat_identity_verdicts (node_id, verdict, observed_at) VALUES ('N-ORPHAN', 'verified', '2026-11-24T09:00:00.000Z')").run();
    writer.keepIdentityVerdictsOnly([DEV, seatId(RIG, logicalId("dev.gone"))]);
    expect((db.prepare("SELECT node_id FROM seat_identity_verdicts").all() as { node_id: string }[]).map((r) => r.node_id)).toEqual(["N-DEV"]);
  });

  it("keepIdentityVerdictsOnly with an absent verdict table has nothing to drop; any other failure is not swallowed", () => {
    db.exec("DROP TABLE seat_identity_verdicts");
    expect(() => { writer.keepIdentityVerdictsOnly([DEV]); }).not.toThrow();
    db.exec("CREATE VIEW seat_identity_verdicts AS SELECT * FROM a_table_that_is_not_there");
    expect(() => { writer.keepIdentityVerdictsOnly([DEV]); }).toThrow(/a_table_that_is_not_there/);
  });

  it("a registry on another connection is refused at construction, before any write", () => {
    const other = createFullTestDb();
    try {
      expect(() => new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(other)))).toThrow(/different connection/);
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
    expect(sqliteConnectionOf(writer).sharesConnectionWith(db)).toBe(true);
    expect(sqliteConnectionOf(writer).sharesConnectionWith(createFullTestDb())).toBe(false);
  });

  it("a launch that fails part way writes nothing: the supersede is rolled back with it", () => {
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('S1', 'N-DEV', 'dev-impl@r1', 'running')").run();
    db.exec("CREATE TRIGGER refuse_new_session BEFORE INSERT ON sessions WHEN NEW.id <> 'S1' BEGIN SELECT RAISE(ABORT, 'refused by test'); END");
    expect(() => writer.launchFreshSession(DEV, sessionName("dev-impl@r1"))).toThrow(/refused by test/);
    expect(db.prepare("SELECT status FROM sessions WHERE id = 'S1'").get()).toEqual({ status: "running" });
  });

  // workspaces-39r49 L602 (M4): a declared Chrome opt-in on a pre-chrome schema must throw instead of silently dropping the declaration.
  it("recordSpecLaunchConfig refuses a chrome declaration when nodes.chrome is absent", () => {
    db.exec("ALTER TABLE nodes DROP COLUMN chrome");
    expect(() => writer.recordSpecLaunchConfig(DEV, {
      resolvedSpec: { restorePolicy: "resume", resolvedSpecName: "dev", resolvedSpecVersion: "1.0.0", resolvedSpecHash: "abc" },
      authoredEffort: null,
      clearSavedChoice: null,
      declarations: { remoteControl: false, chrome: true, askInModal: false, codeMode: false },
    })).toThrow(/nodes\.chrome is missing/);
  });
});

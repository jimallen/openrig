import { afterEach, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { readCrashCartDiscovery, type CrashCartHeader, type RigFound, type StoppedWork } from "../src/domain/crash/crash-cart-discovery.js";
import type { RigId } from "../src/domain/rig-id.js";
import type { QitemId } from "../src/domain/qitem-id.js";
import { SqliteCrashCartFacts } from "../src/adapters/sqlite-crash-cart-facts.js";

// Original 4d3c4b443 statements and mapping: independent oracle for every returned field.
function readHeader(db: Database.Database): CrashCartHeader {
  const id = db
    .prepare("SELECT host_id, minted_at, reconciled_at FROM self_host_identity WHERE singleton = 1")
    .get() as { host_id: string; minted_at: string; reconciled_at: string } | undefined;
  // Newest write across the durable tables. datetime() in ORDER BY normalizes the mixed timestamp
  // formats (ISO-Z app writes vs SQLite `datetime('now')` defaults) so the comparison is chronological;
  // we return the ORIGINAL string of that newest row.
  const act = db
    .prepare(
      `SELECT ts FROM (
         SELECT last_seen_at AS ts FROM sessions
         UNION ALL SELECT created_at FROM sessions
         UNION ALL SELECT created_at FROM events
         UNION ALL SELECT ts_updated FROM queue_items
         UNION ALL SELECT last_seen_at FROM discovered_sessions
         UNION ALL SELECT reconciled_at FROM self_host_identity WHERE singleton = 1
       ) WHERE ts IS NOT NULL ORDER BY datetime(ts) DESC LIMIT 1`,
    )
    .get() as { ts: string } | undefined;
  return {
    lastActivityAt: act?.ts ?? null,
    lastBootAt: id?.reconciled_at ?? null,
    firstBootAt: id?.minted_at ?? null,
    hostId: id?.host_id ?? null,
    stopReason: null,
    priorUptimeMs: null,
  };
}

function readFoundOnHost(db: Database.Database): RigFound[] {
  // Per rig: seat count + counts folded over the LATEST session per node (max ULID id, per the
  // daemon's own latest-per-node convention) + newest persisted last_seen_at.
  const rows = db
    .prepare(
      `SELECT r.id AS rigId, r.name AS rigName,
         (SELECT COUNT(*) FROM nodes n WHERE n.rig_id = r.id) AS seatCount,
         (SELECT COUNT(*) FROM nodes n WHERE n.rig_id = r.id
            AND (SELECT s.status FROM sessions s WHERE s.node_id = n.id ORDER BY s.id DESC LIMIT 1) = 'running'
         ) AS runningCount,
         (SELECT COUNT(*) FROM nodes n WHERE n.rig_id = r.id
            AND (SELECT s.resume_last_probe_status FROM sessions s WHERE s.node_id = n.id ORDER BY s.id DESC LIMIT 1) = 'resumable'
         ) AS resumableCount,
         (SELECT MAX(s.last_seen_at) FROM sessions s JOIN nodes n ON s.node_id = n.id WHERE n.rig_id = r.id) AS lastActiveAt
       FROM rigs r
       WHERE r.archived_at IS NULL
       ORDER BY r.name ASC`,
    )
    .all() as {
    rigId: RigId;
    rigName: string;
    seatCount: number;
    runningCount: number;
    resumableCount: number;
    lastActiveAt: string | null;
  }[];
  return rows.map((r) => ({
    rigId: r.rigId,
    rigName: r.rigName,
    seatCount: r.seatCount,
    runningCount: r.runningCount,
    resumableCount: r.resumableCount,
    lastActiveAt: r.lastActiveAt ?? null,
  }));
}

function readWhereWorkStopped(db: Database.Database): StoppedWork[] {
  const rows = db
    .prepare(
      `SELECT qitem_id AS qitemId, destination_session AS destinationSession, source_session AS sourceSession,
              state, claimed_at AS claimedAt, summary, ts_updated AS tsUpdated
       FROM queue_items
       WHERE state = 'in-progress'
       ORDER BY datetime(ts_updated) DESC, qitem_id DESC`,
    )
    .all() as {
    qitemId: QitemId;
    destinationSession: string;
    sourceSession: string;
    state: string;
    claimedAt: string | null;
    summary: string | null;
    tsUpdated: string;
  }[];
  return rows.map((r) => ({
    qitemId: r.qitemId,
    destinationSession: r.destinationSession,
    sourceSession: r.sourceSession,
    state: r.state,
    claimedAt: r.claimedAt ?? null,
    summary: r.summary ?? null,
    tsUpdated: r.tsUpdated,
  }));
}

let db: Database.Database;
afterEach(() => db.close());
it("orders stopped work by milliseconds rather than the identifier within a second", () => {
  db = createDb();
  migrate(db, ALL_MIGRATIONS);
  const insert = db.prepare("INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body) VALUES (?, ?, ?, 's@r', 'd@r', 'in-progress', 'work')");
  insert.run("z-earlier", "2026-11-24T12:00:00.100Z", "2026-11-24T12:00:00.100Z");
  insert.run("a-later", "2026-11-24T12:00:00.900Z", "2026-11-24T12:00:00.900Z");
  expect(new SqliteCrashCartFacts(db).whereWorkStopped().map((row) => row.qitemId)).toEqual(["a-later", "z-earlier"]);
});

it("header lastActivityAt ranks by stored_instant_ms: ignores impossible dates, preserves sub-second precision, and reads extended years (3gvk)", () => {
  db = createDb();
  migrate(db, ALL_MIGRATIONS);
  const insert = db.prepare("INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body) VALUES (?, ?, ?, 's@r', 'd@r', 'done', 'work')");
  // Impossible date: SQLite datetime('2099-02-31T00:00:00Z') rolls over to 2099-03-03; stored_instant_ms rejects it (NULLS LAST).
  insert.run("q-impossible", "2031-03-04T12:00:00.000Z", "2099-02-31T00:00:00Z");
  insert.run("q-early-ms", "2031-03-04T12:00:00.000Z", "2031-03-04T12:00:00.100Z");
  insert.run("q-late-ms", "2031-03-04T12:00:00.000Z", "2031-03-04T12:00:00.900Z");
  expect(new SqliteCrashCartFacts(db).header().lastActivityAt).toEqual({ raw: "2031-03-04T12:00:00.900Z" });

  // Extended-year stored instant: SQLite datetime() returns NULL, stored_instant_ms parses it cleanly.
  insert.run("q-extended", "2031-03-04T12:00:00.000Z", "+010000-01-01T00:00:00.000Z");
  expect(new SqliteCrashCartFacts(db).header().lastActivityAt).toEqual({ raw: "+010000-01-01T00:00:00.000Z" });
});
it("crash-cart facts equal the complete original rows and order", () => {
  db = createDb();
  migrate(db, ALL_MIGRATIONS);
  db.prepare("INSERT INTO self_host_identity (singleton, host_id, minted_at, reconciled_at) VALUES (1, 'host-x', '2020-01-01T00:00:00Z', '2020-01-03T00:00:00Z')").run();
  const addRig = db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)");
  const addNode = db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?, ?, ?)");
  const addSession = db.prepare("INSERT INTO sessions (id, node_id, session_name, status, last_seen_at, created_at, resume_last_probe_status) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const rigs: [string, string, string, string][] = [["r1", "alpha", "n1", "2020-01-04T00:00:00Z"], ["r2", "beta", "n2", "2020-01-06 00:00:00"]];
  for (const [id, name, node, time] of rigs) {
    addRig.run(id, name); addNode.run(node, id, `dev.${name}`);
    addSession.run(`s-${name}`, node, `dev-${name}@${name}`, "running", time, "2020-01-01T00:00:00Z", "resumable");
  }
  const insert = db.prepare("INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body, claimed_at, summary) VALUES (?, ?, ?, ?, ?, 'in-progress', ?, ?, ?)");
  insert.run("q1", "2020-01-01T00:00:00Z", "2020-01-05T00:00:00Z", "a@r", "b@r", "body-a", "2020-01-02T00:00:00Z", "first");
  insert.run("q2", "2020-01-01T00:00:00Z", "2020-01-07 00:00:00", "c@r", "d@r", "body-b", "2020-01-04T00:00:00Z", "second");
  db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES ('r1', 'n1', 'node.startup_failed', '{damaged', '2020-01-08T00:00:00Z')").run();
  const facts = new SqliteCrashCartFacts(db);
  const expected = { header: readHeader(db), foundOnHost: readFoundOnHost(db), whereWorkStopped: readWhereWorkStopped(db) };
  const actual = readCrashCartDiscovery(facts);
  expect(expected.foundOnHost).toHaveLength(2);
  expect(expected.whereWorkStopped).toHaveLength(2);
  expect(expected.header.lastActivityAt).toBe("2020-01-08T00:00:00Z");
  expect(actual).toEqual(expected);
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
});
it("keeps an unreadable identity read as an error", () => {
  db = createDb();
  migrate(db, ALL_MIGRATIONS);
  db.exec("DROP TABLE self_host_identity");
  expect(() => readHeader(db)).toThrow();
  expect(() => new SqliteCrashCartFacts(db).header()).toThrow();
});

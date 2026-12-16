// workspaces-fcw: SeatHandoverService reads and writes the sessions table only through SessionRegistry, the aggregate that owns it.
// The three questions the handover asks of the table are registry methods in the domain's words; their answers are today's, row for row:
// - resumeTokenOf: the resume id a session row holds (the retiring occupant's, to tell a fork's own id from it);
// - latestSessionOf: a node's newest session row, by id (the departing occupant);
// - supersedeLiveSessions: at the commit, every live row of the node (not superseded, detached or exited) becomes superseded, with
//   last_seen_at stamped; intentionally_stopped is left as it is (markSuperseded is NOT this write: it also clears that flag).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { supersedeSeatSessions } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const SRC = new URL("../src/domain/", import.meta.url).pathname;
/** SQL that names the sessions table as a source or a target: bare, schema-qualified (main., temp.), or quoted as SQLite takes an
 *  identifier ("…", `…`, […], '…'), with the quote escaped or not, as it reads inside a TypeScript string (workspaces-e366). */
const SESSIONS_SQL = /\b(?:FROM|UPDATE|INTO|JOIN)\s+(?:(?:main|temp)\s*\.\s*)?\\?["'`[]?sessions\\?["'`\]]?(?![\w$])/gi;

interface Row { id: string; status: string; last_seen_at: string | null; intentionally_stopped: number | null }

function seat() {
  const db: Database.Database = createFullTestDb();
  const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const rig = repo.createRig("port");
  const node = repo.addNode(rig.id, mintLogicalId("dev.worker"), { runtime: "claude-code" });
  const other = repo.addNode(rig.id, mintLogicalId("dev.other"), { runtime: "claude-code" });
  const reg = new SessionRegistry(new SqliteSessionRecords(db));
  const row = (id: string) => db.prepare("SELECT id, status, last_seen_at, intentionally_stopped FROM sessions WHERE id = ?").get(id) as Row;
  const stale = (id: string) => db.prepare("UPDATE sessions SET last_seen_at = '2000-01-01 00:00:00' WHERE id = ?").run(id);
  return { db, reg, node, other, row, stale };
}

describe("workspaces-fcw: the handover's sessions questions are SessionRegistry's", () => {
  it("SeatHandoverService names the sessions table in no SQL of its own", () => {
    const service = readFileSync(`${SRC}seat-handover-service.ts`, "utf8");
    expect(service.match(SESSIONS_SQL) ?? []).toEqual([]);
  });

  // workspaces-e366 (verify-sec, fcw review): SQLite takes the table name quoted, so the census must too. Each positive runs in
  // SQLite as a statement over sessions; each negative names another table or none.
  it("the instrument finds sessions however SQLite lets it be written, and nothing else", () => {
    const positives = [
      "SELECT id FROM sessions WHERE id = ?",
      'SELECT id FROM "sessions" WHERE id = ?',
      "SELECT id FROM \\\"sessions\\\" WHERE id = ?",
      "SELECT id FROM `sessions` WHERE id = ?",
      "SELECT id FROM \\`sessions\\` WHERE id = ?",
      "SELECT id FROM [sessions] WHERE id = ?",
      "SELECT id FROM 'sessions' WHERE id = ?",
      "SELECT id FROM \\'sessions\\' WHERE id = ?",
      "SELECT id FROM main.sessions WHERE id = ?",
      'SELECT id FROM main."sessions" WHERE id = ?',
      "UPDATE  [sessions] SET status = 'superseded'",
      'INSERT INTO "sessions"(id) VALUES (?)',
      "SELECT 1 FROM nodes n JOIN `sessions` s ON s.node_id = n.id",
    ];
    const negatives = [
      "SELECT id FROM session_events WHERE id = ?",
      "SELECT id FROM sessionsx WHERE id = ?",
      'SELECT id FROM "sessions_archive" WHERE id = ?',
      "SELECT id FROM nodes WHERE id = ?",
      "// the sessions table is SessionRegistry's",
    ];
    expect(positives.filter((sql) => (sql.match(SESSIONS_SQL) ?? []).length !== 1)).toEqual([]);
    expect(negatives.filter((sql) => (sql.match(SESSIONS_SQL) ?? []).length !== 0)).toEqual([]);
    // The fixtures are real: every positive as SQL (its escapes are how it reads in a TypeScript string) compiles over sessions.
    const db: Database.Database = createFullTestDb();
    try {
      const unprepared = positives.map((sql) => sql.replace(/\\(["'`])/g, "$1")).filter((sql) => {
        try { db.prepare(sql); return false; } catch { return true; }
      });
      expect(unprepared).toEqual([]);
    } finally { db.close(); }
  });

  it("control: the same instrument finds the sessions SQL where it now lives, in the SessionRecords adapter (U12c-6c), and none in the registry", () => {
    const adapter = readFileSync(new URL("../src/adapters/sqlite-session-records.ts", import.meta.url), "utf8");
    expect((adapter.match(SESSIONS_SQL) ?? []).length).toBeGreaterThan(10);
    expect(readFileSync(`${SRC}session-registry.ts`, "utf8").match(SESSIONS_SQL) ?? []).toEqual([]);
  });

  it("resumeTokenOf: the id a row holds, as stored; null for a row without one and for no row", () => {
    const f = seat();
    try {
      const withId = f.reg.registerSession(f.node.id, mintSessionName("dev-worker@port"));
      updateResumeToken(f.reg, withId.id, "claude_id", "0f6cf1cc-9c4e-4f7e-9d38-1c1f80f9e001", "hook");
      const without = f.reg.registerSession(f.other.id, mintSessionName("dev-other@port"));
      expect(f.reg.resumeTokenOf(withId.id)).toBe("0f6cf1cc-9c4e-4f7e-9d38-1c1f80f9e001");
      expect(f.reg.resumeTokenOf(without.id)).toBeNull();
      expect(f.reg.resumeTokenOf("01NOSUCHROW")).toBeNull();
    } finally { f.db.close(); }
  });

  it("latestSessionOf: the node's newest row by id, whatever its status, with its name, status and origin; null for none", () => {
    const f = seat();
    try {
      expect(f.reg.latestSessionOf(f.node.id)).toBeNull();
      const first = f.reg.registerSession(f.node.id, mintSessionName("dev-worker@port"));
      forceSessionStatus(f.reg, first.id, "running");
      const second = f.reg.registerSession(f.node.id, mintSessionName("dev-worker@port"));
      forceSessionStatus(f.reg, second.id, "exited");
      f.reg.registerSession(f.other.id, mintSessionName("dev-other@port"));
      expect(f.reg.latestSessionOf(f.node.id)).toEqual({ id: second.id, sessionName: "dev-worker@port", status: "exited", origin: "launched" });
    } finally { f.db.close(); }
  });

  it("supersedeLiveSessions: every live row of the node, in id order, superseded and stamped; ended rows and other nodes untouched", () => {
    const f = seat();
    try {
      const ids: Record<string, string> = {};
      for (const status of ["running", "superseded", "detached", "exited", "unknown"]) {
        const s = f.reg.registerSession(f.node.id, mintSessionName("dev-worker@port"));
        forceSessionStatus(f.reg, s.id, status);
        f.stale(s.id);
        ids[status] = s.id;
      }
      const elsewhere = f.reg.registerSession(f.other.id, mintSessionName("dev-other@port"));
      forceSessionStatus(f.reg, elsewhere.id, "running");
      f.stale(elsewhere.id);
      const before = { superseded: f.row(must(ids["superseded"])), detached: f.row(must(ids["detached"])), exited: f.row(must(ids["exited"])), elsewhere: f.row(elsewhere.id) };

      expect(supersedeSeatSessions(f.reg, f.node.id)).toEqual([ids["running"], ids["unknown"]]);
      for (const id of [must(ids["running"]), must(ids["unknown"])]) {
        expect(f.row(id).status).toBe("superseded");
        expect(f.row(id).last_seen_at).not.toBe("2000-01-01 00:00:00");
      }
      expect({ superseded: f.row(must(ids["superseded"])), detached: f.row(must(ids["detached"])), exited: f.row(must(ids["exited"])), elsewhere: f.row(elsewhere.id) })
        .toEqual(before);
    } finally { f.db.close(); }
  });

  // workspaces-pocg.6 review (verify-qa2 F1): the bulk supersede selects by POSITIVE membership of the live set, so a row whose stored word
  // is outside the vocabulary (a stale or hand-edited value) is left exactly as it is, as transition() leaves it; it is never "not inactive".
  it("supersedeLiveSessions: a row whose status is outside the vocabulary is untouched and not returned; every live word (idle too) is superseded", () => {
    const f = seat();
    try {
      const ids: Record<string, string> = {};
      for (const status of ["running", "idle", "unknown", "stopped", "failed", "bogus"]) {
        const s = f.reg.registerSession(f.node.id, mintSessionName("dev-worker@port"));
        forceSessionStatus(f.reg, s.id, status);
        f.stale(s.id);
        ids[status] = s.id;
      }
      const before = { stopped: f.row(must(ids["stopped"])), failed: f.row(must(ids["failed"])), bogus: f.row(must(ids["bogus"])) };
      expect(supersedeSeatSessions(f.reg, f.node.id)).toEqual([ids["idle"], ids["running"], ids["unknown"]].sort());
      for (const word of ["running", "idle", "unknown"]) expect(f.row(must(ids[word])).status, word).toBe("superseded");
      expect({ stopped: f.row(must(ids["stopped"])), failed: f.row(must(ids["failed"])), bogus: f.row(must(ids["bogus"])) }).toEqual(before);
    } finally { f.db.close(); }
  });

  it("supersedeLiveSessions: no live row, nothing written, no ids", () => {
    const f = seat();
    try {
      const s = f.reg.registerSession(f.node.id, mintSessionName("dev-worker@port"));
      f.reg.markIntentionallyStopped(s.id);
      const before = f.row(s.id);
      expect(supersedeSeatSessions(f.reg, f.node.id)).toEqual([]);
      expect(f.row(s.id)).toEqual(before);
    } finally { f.db.close(); }
  });

  it("supersedeLiveSessions keeps intentionally_stopped as today's write did (it is not markSuperseded)", () => {
    const f = seat();
    try {
      const s = f.reg.registerSession(f.node.id, mintSessionName("dev-worker@port"));
      forceSessionStatus(f.reg, s.id, "running");
      f.db.prepare("UPDATE sessions SET intentionally_stopped = 1 WHERE id = ?").run(s.id);
      supersedeSeatSessions(f.reg, f.node.id);
      expect(f.row(s.id)).toMatchObject({ status: "superseded", intentionally_stopped: 1 });
    } finally { f.db.close(); }
  });
});

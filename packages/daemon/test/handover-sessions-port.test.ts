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

const SRC = new URL("../src/domain/", import.meta.url).pathname;
/** SQL that names the sessions table as a source or a target. */
const SESSIONS_SQL = /\b(?:FROM|UPDATE|INTO|JOIN)\s+sessions\b/gi;

type Row = { id: string; status: string; last_seen_at: string | null; intentionally_stopped: number | null };

function seat() {
  const db: Database.Database = createFullTestDb();
  const repo = new RigRepository(db);
  const rig = repo.createRig("port");
  const node = repo.addNode(rig.id, "dev.worker", { runtime: "claude-code" });
  const other = repo.addNode(rig.id, "dev.other", { runtime: "claude-code" });
  const reg = new SessionRegistry(db);
  const row = (id: string) => db.prepare("SELECT id, status, last_seen_at, intentionally_stopped FROM sessions WHERE id = ?").get(id) as Row;
  const stale = (id: string) => db.prepare("UPDATE sessions SET last_seen_at = '2000-01-01 00:00:00' WHERE id = ?").run(id);
  return { db, reg, node, other, row, stale };
}

describe("workspaces-fcw: the handover's sessions questions are SessionRegistry's", () => {
  it("SeatHandoverService names the sessions table in no SQL of its own", () => {
    const service = readFileSync(`${SRC}seat-handover-service.ts`, "utf8");
    expect(service.match(SESSIONS_SQL) ?? []).toEqual([]);
  });

  it("control: the same instrument finds the registry's own sessions SQL", () => {
    const registry = readFileSync(`${SRC}session-registry.ts`, "utf8");
    expect((registry.match(SESSIONS_SQL) ?? []).length).toBeGreaterThan(10);
  });

  it("resumeTokenOf: the id a row holds, as stored; null for a row without one and for no row", () => {
    const f = seat();
    try {
      const withId = f.reg.registerSession(f.node.id, "dev-worker@port");
      f.reg.updateResumeToken(withId.id, "claude_id", "0f6cf1cc-9c4e-4f7e-9d38-1c1f80f9e001", "hook");
      const without = f.reg.registerSession(f.other.id, "dev-other@port");
      expect(f.reg.resumeTokenOf(withId.id)).toBe("0f6cf1cc-9c4e-4f7e-9d38-1c1f80f9e001");
      expect(f.reg.resumeTokenOf(without.id)).toBeNull();
      expect(f.reg.resumeTokenOf("01NOSUCHROW")).toBeNull();
    } finally { f.db.close(); }
  });

  it("latestSessionOf: the node's newest row by id, whatever its status, with its name, status and origin; null for none", () => {
    const f = seat();
    try {
      expect(f.reg.latestSessionOf(f.node.id)).toBeNull();
      const first = f.reg.registerSession(f.node.id, "dev-worker@port");
      f.reg.updateStatus(first.id, "running");
      const second = f.reg.registerSession(f.node.id, "dev-worker@port");
      f.reg.updateStatus(second.id, "exited");
      f.reg.registerSession(f.other.id, "dev-other@port");
      expect(f.reg.latestSessionOf(f.node.id)).toEqual({ id: second.id, session_name: "dev-worker@port", status: "exited", origin: "launched" });
    } finally { f.db.close(); }
  });

  it("supersedeLiveSessions: every live row of the node, in id order, superseded and stamped; ended rows and other nodes untouched", () => {
    const f = seat();
    try {
      const ids: Record<string, string> = {};
      for (const status of ["running", "superseded", "detached", "exited", "unknown"]) {
        const s = f.reg.registerSession(f.node.id, "dev-worker@port");
        f.reg.updateStatus(s.id, status);
        f.stale(s.id);
        ids[status] = s.id;
      }
      const elsewhere = f.reg.registerSession(f.other.id, "dev-other@port");
      f.reg.updateStatus(elsewhere.id, "running");
      f.stale(elsewhere.id);
      const before = { superseded: f.row(ids.superseded!), detached: f.row(ids.detached!), exited: f.row(ids.exited!), elsewhere: f.row(elsewhere.id) };

      expect(f.reg.supersedeLiveSessions(f.node.id)).toEqual([ids.running, ids.unknown]);
      for (const id of [ids.running!, ids.unknown!]) {
        expect(f.row(id).status).toBe("superseded");
        expect(f.row(id).last_seen_at).not.toBe("2000-01-01 00:00:00");
      }
      expect({ superseded: f.row(ids.superseded!), detached: f.row(ids.detached!), exited: f.row(ids.exited!), elsewhere: f.row(elsewhere.id) })
        .toEqual(before);
    } finally { f.db.close(); }
  });

  it("supersedeLiveSessions: no live row, nothing written, no ids", () => {
    const f = seat();
    try {
      const s = f.reg.registerSession(f.node.id, "dev-worker@port");
      f.reg.markIntentionallyStopped(s.id);
      const before = f.row(s.id);
      expect(f.reg.supersedeLiveSessions(f.node.id)).toEqual([]);
      expect(f.row(s.id)).toEqual(before);
    } finally { f.db.close(); }
  });

  it("supersedeLiveSessions keeps intentionally_stopped as today's write did (it is not markSuperseded)", () => {
    const f = seat();
    try {
      const s = f.reg.registerSession(f.node.id, "dev-worker@port");
      f.reg.updateStatus(s.id, "running");
      f.db.prepare("UPDATE sessions SET intentionally_stopped = 1 WHERE id = ?").run(s.id);
      f.reg.supersedeLiveSessions(f.node.id);
      expect(f.row(s.id)).toMatchObject({ status: "superseded", intentionally_stopped: 1 });
    } finally { f.db.close(); }
  });
});

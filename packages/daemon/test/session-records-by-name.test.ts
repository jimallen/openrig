// workspaces-pocg.9.7 U12c-5b: SessionRecords.sessionByName answers the one resolution `rig send`, whoami and transcripts share (latest-session-name-match.ts): the newest
// row of a LIVE rig that has the name, and only when no live rig has it, the newest row of an ARCHIVED one. A recreated rig with the same seat names must never resolve to
// its archived predecessor, even when the predecessor's row has the larger id.
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import { UNAVAILABLE_SESSION_RECORDS } from "../src/domain/session-records.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { findLatestSessionNameMatch } from "./helpers/legacy-latest-session-name-match.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

const open: Database.Database[] = [];
afterEach(() => { while (open.length) must(open.pop()).close(); });

function world() {
  const db = createFullTestDb();
  open.push(db);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const live = rigRepo.createRig("rig-live").id;
  const old = rigRepo.createRig("rig-old").id;
  const liveSeat = rigRepo.addNode(live, mintLogicalId("s1")).id;
  const oldSeat = rigRepo.addNode(old, mintLogicalId("s1")).id;
  db.prepare("UPDATE rigs SET archived_at = '2020-01-02 00:00:00' WHERE id = ?").run(old);
  const ins = (id: string, node: string, name: string): void => {
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'exited', '2020-01-01 00:00:01')").run(id, node, name);
  };
  ins("l1", liveSeat, "shared");
  ins("l2", liveSeat, "shared");
  ins("z9", oldSeat, "shared"); // the archived predecessor's row has the LARGER id
  ins("z8", oldSeat, "only-old");
  ins("z7", oldSeat, "only-old");
  return { db, live, old, liveSeat, oldSeat, records: new SqliteSessionRecords(db) };
}

describe("sessionByName", () => {
  it("the unavailable records port remains spreadable and its name lookup refuses reads", () => {
    const unavailable = { ...UNAVAILABLE_SESSION_RECORDS };
    expect(() => unavailable.sessionNameLookup.latest("nobody@rig")).toThrow("SessionRecords is not wired");
  });

  it("carries one lookup on its own connection", () => {
    const w = world();
    expect(w.records.sessionNameLookup).toBe(w.records.sessionNameLookup);
    expect(sqliteConnectionOf(w.records.sessionNameLookup).sharesConnectionWith(w.db)).toBe(true);
    const other = world();
    expect(sqliteConnectionOf(w.records.sessionNameLookup).sharesConnectionWith(other.db)).toBe(false);
  });

  it("reuses the carried lookup for all three existing name reads", () => {
    const w = world();
    const latest = vi.spyOn(w.records.sessionNameLookup, "latest");
    try {
      w.records.sessionByName("shared");
      w.records.currentGenerationOfSessionName("shared");
      w.records.findResumeContextByName("shared");
      expect(latest.mock.calls).toEqual([["shared"], ["shared"], ["shared"]]);
    } finally { latest.mockRestore(); }
  });

  it("a live rig answers before an archived one, even when the archived row's id is larger; the newest live row wins", () => {
    const w = world();
    expect(w.records.sessionByName("shared")).toEqual({ id: "l2", nodeId: w.liveSeat, sessionName: "shared", rigId: w.live });
  });

  it("an archived rig answers only when no live rig has the name, newest row first", () => {
    const w = world();
    expect(w.records.sessionByName("only-old")).toEqual({ id: "z8", nodeId: w.oldSeat, sessionName: "only-old", rigId: w.old });
  });

  it("uses the lookup on the records connection and sees uncommitted changes", () => {
    const w = world();
    const lookup = vi.spyOn(SqliteSessionNameLookup.prototype, "latest");
    try {
      const rollback = new Error("rollback");
      expect(() => w.db.transaction(() => {
        w.db.prepare("UPDATE rigs SET archived_at = NULL WHERE id = ?").run(w.old);
        expect(w.records.sessionByName("shared")?.id).toBe("z9");
        expect(lookup).toHaveBeenCalledWith("shared");
        throw rollback;
      })()).toThrow(rollback);
      expect(w.records.sessionByName("shared")?.id).toBe("l2");
    } finally {
      lookup.mockRestore();
    }
  });

  it("an unknown name is null", () => {
    expect(world().records.sessionByName("nothing")).toBeNull();
  });

  it("answers what the shared resolution function answers (the registry-side copy of the question)", () => {
    const w = world();
    for (const name of ["shared", "only-old", "nothing"]) {
      const legacy = findLatestSessionNameMatch(w.db, name);
      expect(w.records.sessionByName(name)).toEqual(
        legacy ? { id: legacy.id, nodeId: legacy.node_id, sessionName: legacy.session_name, rigId: legacy.rig_id } : null,
      );
    }
  });
});

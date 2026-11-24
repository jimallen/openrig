// workspaces-pocg.9.7 U12c-5b: the Code Mode answers behind the Session aggregate's port. Code Mode belongs to the CONVERSATION (claude-code-mode.ts, verify-sec2's
// finding 4): a session row records the mode its conversation was launched in, a launch that continues a conversation asks that conversation's newest other row,
// and a read that fails is "not Code Mode". Each row pins the EXPECTED answer on a fixture where every filter, order and limit matters.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { conversationCodeMode, launchCodeMode, recordSessionCodeMode } from "../src/domain/claude-code-mode.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import type { NodeId } from "../src/domain/node-id.js";

const open: Database.Database[] = [];
afterEach(() => { while (open.length) open.pop()!.close(); });

interface World { db: Database.Database; records: SqliteSessionRecords; seat: NodeId }

function world(db: Database.Database): World {
  open.push(db);
  const rigRepo = new RigRepository(db);
  const rig = rigRepo.createRig("rig-cm").id;
  const seat = rigRepo.addNode(rig, mintLogicalId("s1")).id;
  return { db, records: new SqliteSessionRecords(db, new SessionRegistry(db)), seat };
}

/** Rows of one conversation `conv-1` (token on c1, c2, c3; c2 newest by rowid but Code Mode off), another conversation `conv-2`, and an unrelated Code Mode row. */
function seed(w: World): void {
  const ins = (id: string, token: string | null, codeMode: number | null): void => {
    w.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, resume_token, created_at) VALUES (?, ?, ?, 'exited', ?, '2020-01-01 00:00:01')").run(id, w.seat, `n-${id}`, token);
    if (codeMode !== null) w.db.prepare("UPDATE sessions SET code_mode = ? WHERE id = ?").run(codeMode, id);
  };
  ins("c1", "conv-1", 1);
  ins("c3", "conv-1", 1);
  ins("c2", "conv-1", 0);
  ins("d1", "conv-2", 1);
  ins("z1", null, 1);
}

describe("sessionCodeModeOf", () => {
  let w: World;
  beforeEach(() => { w = world(createFullTestDb()); seed(w); });

  it("is true only for a stored 1: a stored 0, an unset mode and an unknown id are not Code Mode", () => {
    expect(w.records.sessionCodeModeOf("c1")).toBe(true);
    expect(w.records.sessionCodeModeOf("c2")).toBe(false);
    w.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('u1', ?, 'n-u1', 'exited', '2020-01-01 00:00:01')").run(w.seat);
    expect(w.records.sessionCodeModeOf("u1")).toBe(false);
    expect(w.records.sessionCodeModeOf("no-such-session")).toBe(false);
  });

  it("reads the row of that id, not another (z1 and d1 are Code Mode, u1 is not)", () => {
    expect(w.records.sessionCodeModeOf("z1")).toBe(true);
    expect(w.records.sessionCodeModeOf("d1")).toBe(true);
  });
});

describe("conversationCodeModeOf", () => {
  let w: World;
  beforeEach(() => { w = world(createFullTestDb()); seed(w); });

  it("answers the NEWEST row (rowid) of the conversation: c2, inserted last, is off, so the conversation is off", () => {
    expect(w.records.conversationCodeModeOf("conv-1")).toBe(false);
  });

  it("excludes the launching row: asked by c2 itself, the newest other row is c3 (on)", () => {
    expect(w.records.conversationCodeModeOf("conv-1", "c2")).toBe(true);
  });

  it("excluding a row that is not the newest changes nothing: asked by c1, c2 still answers", () => {
    expect(w.records.conversationCodeModeOf("conv-1", "c1")).toBe(false);
  });

  it("a conversation is found by its token only: conv-2 is d1's mode; an unknown token and a row with no token are not Code Mode", () => {
    expect(w.records.conversationCodeModeOf("conv-2")).toBe(true);
    expect(w.records.conversationCodeModeOf("unknown-conv")).toBe(false);
    expect(w.records.conversationCodeModeOf("")).toBe(false);
  });

  it("an absent or null launching session excludes nothing (IS NOT NULL is true for rows with an id)", () => {
    expect(w.records.conversationCodeModeOf("conv-2", null)).toBe(true);
    expect(w.records.conversationCodeModeOf("conv-2", undefined)).toBe(true);
  });
});

describe("recordCodeMode", () => {
  let w: World;
  beforeEach(() => { w = world(createFullTestDb()); seed(w); });

  it("true stores 1, false stores NULL (an unrecorded mode), and only that row changes", () => {
    w.records.recordCodeMode("c2", true);
    expect(w.records.sessionCodeModeOf("c2")).toBe(true);
    expect(w.db.prepare("SELECT code_mode AS v FROM sessions WHERE id = 'c2'").get()).toEqual({ v: 1 });
    w.records.recordCodeMode("c2", false);
    expect(w.db.prepare("SELECT code_mode AS v FROM sessions WHERE id = 'c2'").get()).toEqual({ v: null });
    expect(w.records.sessionCodeModeOf("c1")).toBe(true);
    expect(w.records.sessionCodeModeOf("d1")).toBe(true);
  });

  it("recording on an unknown id changes no row", () => {
    const before = w.db.prepare("SELECT id, code_mode FROM sessions ORDER BY id").all();
    w.records.recordCodeMode("no-such-session", true);
    expect(w.db.prepare("SELECT id, code_mode FROM sessions ORDER BY id").all()).toEqual(before);
  });
});

describe("a database before migration 133 (no code_mode column) answers 'not Code Mode' and records nothing, instead of failing", () => {
  it("reads false and the write is a no-op", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS.filter((m) => m.name < "133"));
    const w = world(db);
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, resume_token, created_at) VALUES ('p1', ?, 'n-p1', 'exited', 'conv-old', '2020-01-01 00:00:01')").run(w.seat);
    expect(w.records.sessionCodeModeOf("p1")).toBe(false);
    expect(w.records.conversationCodeModeOf("conv-old")).toBe(false);
    expect(() => w.records.recordCodeMode("p1", true)).not.toThrow();
  });
});

// TRANSITIONAL (until U12c-6): RestoreOrchestrator and StartupOrchestrator still reach the same three answers through claude-code-mode.ts's CodeModeDb copies. Each row runs
// the copy and the port on one fixture, beside the expected value, so a one-sided change to either fails exactly one assertion of its row.
describe("the claude-code-mode.ts copies and the port answer alike (transitional)", () => {
  let w: World;
  beforeEach(() => { w = world(createFullTestDb()); seed(w); });

  it("conversationCodeMode: the newest row, the launching row excluded", () => {
    for (const [conv, launching, expected] of [["conv-1", undefined, false], ["conv-1", "c2", true], ["conv-1", "c1", false], ["conv-2", null, true], ["unknown-conv", undefined, false]] as const) {
      expect(conversationCodeMode(w.db, conv, launching)).toBe(expected);
      expect(w.records.conversationCodeModeOf(conv, launching)).toBe(expected);
    }
  });

  it("launchCodeMode: a continued conversation takes the conversation's mode, a fresh launch the declaration", () => {
    expect(launchCodeMode(w.db, { declared: true, conversationId: "conv-1" })).toBe(false);
    expect(launchCodeMode(w.db, { declared: false, conversationId: "conv-1", launchingSessionId: "c2" })).toBe(true);
    expect(launchCodeMode(w.db, { declared: true, conversationId: null })).toBe(true);
    expect(launchCodeMode(w.db, { declared: false })).toBe(false);
  });

  it("recordSessionCodeMode: the same stored value as the port's write (1 or NULL), on that row only", () => {
    recordSessionCodeMode(w.db, "c2", true);
    expect(w.db.prepare("SELECT code_mode AS v FROM sessions WHERE id = 'c2'").get()).toEqual({ v: 1 });
    recordSessionCodeMode(w.db, "c2", false);
    expect(w.db.prepare("SELECT code_mode AS v FROM sessions WHERE id = 'c2'").get()).toEqual({ v: null });
    w.records.recordCodeMode("c2", true);
    expect(w.db.prepare("SELECT code_mode AS v FROM sessions WHERE id = 'c2'").get()).toEqual({ v: 1 });
    expect(w.records.sessionCodeModeOf("c1")).toBe(true);
  });

  it("a database without the column: the copies answer false and write nothing, like the port", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS.filter((m) => m.name < "133"));
    const old = world(db);
    expect(conversationCodeMode(db, "conv-x")).toBe(false);
    expect(() => recordSessionCodeMode(db, "p1", true)).not.toThrow();
    expect(old.records.conversationCodeModeOf("conv-x")).toBe(false);
  });
});

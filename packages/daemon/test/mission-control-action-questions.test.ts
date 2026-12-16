// workspaces-pocg.19 (U2c of pocg.9): the question family the review gatherer and the slice detail projector ask of the mission-control action log. Rows over the
// real SQLite adapter on a migrated database pin each question's answer (order, tie-break, shape, the approval match rules) and that an absent log answers by
// throwing, which is what the readers' own catch turns into "no approval" / "no events". The readers are exercised over their real tables by the review and
// slice route tests; the placement census (mission-control-reader-census.test.ts) pins that no domain file names the table.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { SqliteMissionControlAuditSearch } from "../src/adapters/sqlite-mission-control-audit-search.js";
import { approvalRecordMatches } from "../src/domain/mission-control/audit-browse.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { storedTimeOf } from "../src/domain/time-values.js";

let db: Database.Database;
let port: SqliteMissionControlAuditSearch;

function insert(row: { id: string; verb?: string; qitem?: string | null; actor?: string; at: string; reason?: string | null; annotation?: string | null; notes?: object | null }): void {
  db.prepare(
    `INSERT INTO mission_control_actions (action_id, action_verb, qitem_id, actor_session, acted_at, reason, annotation, before_state_json, after_state_json, audit_notes_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, '{"s":"before"}', '{"s":"after"}', ?)`,
  ).run(row.id, row.verb ?? "annotate", row.qitem === undefined ? "q-1" : row.qitem, row.actor ?? "op@host", row.at, row.reason ?? null, row.annotation ?? null, row.notes ? JSON.stringify(row.notes) : null);
}
const approvalNotes = (scopeId: string, approvalScope: "spec" | "delivery") => ({ kind: "scope-approval", scope_tier: "slice", scope_id: scopeId, scope_path: `x/${scopeId}`, missions_root: "/missions", approval_scope: approvalScope, on_behalf_of: null });

beforeEach(() => {
  db = createDb();
  migrate(db, ALL_MIGRATIONS);
  db.pragma("foreign_keys = OFF"); // the rows name queue items that need not exist: the questions read the log alone
  port = new SqliteMissionControlAuditSearch(db);
});
afterEach(() => db.close());

describe("actions on queue items: oldest first and newest first", () => {
  beforeEach(() => {
    insert({ id: "a1", qitem: "q-1", at: "2026-07-01T00:00:00.000Z", reason: "r1" });
    insert({ id: "a3", qitem: "q-2", at: "2026-07-02T00:00:00.000Z", annotation: "n2", reason: "ignored-here" });
    insert({ id: "a2", qitem: "q-1", at: "2026-07-02T00:00:00.000Z" }); // same instant as a3, inserted after it, and its id sorts BEFORE a3: insertion order breaks the tie, an action_id order does not
    insert({ id: "a4", qitem: "q-3", at: "2026-07-03T00:00:00.000Z" }); // not asked for
    insert({ id: "a5", qitem: null, at: "2026-07-04T00:00:00.000Z" }); // no qitem: never matched
  });

  it("oldest first: by acted_at, then insertion order; only the asked qitems", () => {
    expect(port.actionsOnQitemsOldestFirst(["q-1", "q-2"]).map((r) => r.actionId)).toEqual(["a1", "a3", "a2"]);
  });

  it("newest first: the exact reverse order, the same rows", () => {
    expect(port.actionsOnQitemsNewestFirst(["q-1", "q-2"]).map((r) => r.actionId)).toEqual(["a2", "a3", "a1"]);
  });

  it("each row carries the columns the readers use, in the domain's words, with absent fields as null", () => {
    const [first, second] = port.actionsOnQitemsOldestFirst(["q-1", "q-2"]);
    expect(first).toEqual({ actionId: "a1", actedAt: storedTimeOf("2026-07-01T00:00:00.000Z"), qitemId: "q-1", actionVerb: "annotate", actorSession: "op@host", beforeStateJson: '{"s":"before"}', afterStateJson: '{"s":"after"}', reason: "r1", annotation: null });
    expect(second).toMatchObject({ actionId: "a3", reason: "ignored-here", annotation: "n2" });
  });

  it("asking for no qitem answers nothing; asking for one with no actions answers nothing", () => {
    expect(port.actionsOnQitemsOldestFirst([])).toEqual([]);
    expect(port.actionsOnQitemsNewestFirst(["q-none"])).toEqual([]);
  });
});

describe("has the operator approved this slice's spec or delivery", () => {
  it.each([
    ["stored root whitespace", { missions_root: " /missions" }],
    ["stored path whitespace", { scope_path: "x/OPR.T.26 " }],
    ["stored path extension", { scope_path: "x/OPR.T.26/extra" }],
  ])("rejects %s", (_name, variant) => {
    const notes = approvalNotes("OPR.T.26", "spec");
    const exact = { approvalScope: "spec" as const, sliceId: "OPR.T.26", sliceName: "26-locks", missionsRoot: "/missions", scopePath: "x/OPR.T.26" };
    insert({ id: "variant-location", verb: "approve", qitem: null, at: "2026-07-01T00:00:00.000Z", notes: { ...notes, ...variant } });
    expect(port.hasApprovalRecorded(exact)).toBe(false);
    insert({ id: "exact-location", verb: "approve", qitem: null, at: "2026-07-02T00:00:00.000Z", notes });
    expect(port.hasApprovalRecorded(exact)).toBe(true);
  });

  it.each([
    ["root whitespace", { missionsRoot: " /missions" }],
    ["path whitespace", { scopePath: "x/OPR.T.26 " }],
    ["root case", { missionsRoot: "/MISSIONS" }],
    ["path case", { scopePath: "x/opr.t.26" }],
    ["path extension", { scopePath: "x/OPR.T.26/extra" }],
  ])("requires exact %s", (_name, variant) => {
    insert({ id: "exact-location", verb: "approve", qitem: null, at: "2026-07-01T00:00:00.000Z", notes: approvalNotes("OPR.T.26", "spec") });
    const exact = { approvalScope: "spec" as const, sliceId: "OPR.T.26", sliceName: "26-locks", missionsRoot: "/missions", scopePath: "x/OPR.T.26" };
    expect(port.hasApprovalRecorded(exact)).toBe(true);
    expect(port.hasApprovalRecorded({ ...exact, ...variant })).toBe(false);
  });

  it("rejects an approval from another missions root", () => {
    insert({ id: "other-root", verb: "approve", qitem: null, at: "2026-07-01T00:00:00.000Z", notes: approvalNotes("OPR.T.26", "spec") });
    const question = { approvalScope: "spec" as const, sliceId: "OPR.T.26", sliceName: "26-locks", missionsRoot: "/other-missions", scopePath: "x/OPR.T.26" };
    expect(port.hasApprovalRecorded(question)).toBe(false);
    expect(port.hasApprovalRecorded({ ...question, missionsRoot: "/missions" })).toBe(true);
  });

  it("rejects records with missing or non-string root or path", () => {
    const valid = approvalNotes("OPR.T.26", "spec");
    const question = { approvalScope: "spec" as const, sliceId: "OPR.T.26", sliceName: "26-locks", missionsRoot: "/missions", scopePath: "x/OPR.T.26" };
    for (const [id, notes] of Object.entries({ missingRoot: { ...valid, missions_root: undefined }, missingPath: { ...valid, scope_path: undefined }, rootNumber: { ...valid, missions_root: 1 }, pathNumber: { ...valid, scope_path: 1 } })) {
      insert({ id, verb: "approve", qitem: null, at: "2026-07-01T00:00:00.000Z", notes });
    }
    expect(port.hasApprovalRecorded(question)).toBe(false);
    insert({ id: "complete", verb: "approve", qitem: null, at: "2026-07-02T00:00:00.000Z", notes: valid });
    expect(port.hasApprovalRecorded(question)).toBe(true);
  });

  it("true for an approve action noting the scope and the slice's id; false for the other scope", () => {
    insert({ id: "ap1", verb: "approve", qitem: null, at: "2026-07-01T00:00:00.000Z", notes: approvalNotes("OPR.T.26", "spec") });
    expect(port.hasApprovalRecorded({ approvalScope: "spec", sliceId: "OPR.T.26", sliceName: "26-locks", missionsRoot: "/missions", scopePath: "x/OPR.T.26" })).toBe(true);
    expect(port.hasApprovalRecorded({ approvalScope: "delivery", sliceId: "OPR.T.26", sliceName: "26-locks", missionsRoot: "/missions", scopePath: "x/OPR.T.26" })).toBe(false);
  });

  it("false for another slice's id, and for an action that is not an approve", () => {
    insert({ id: "ap2", verb: "approve", qitem: null, at: "2026-07-01T00:00:00.000Z", notes: approvalNotes("OPR.T.99", "spec") });
    insert({ id: "an1", verb: "annotate", qitem: null, at: "2026-07-01T00:00:00.000Z", notes: approvalNotes("OPR.T.26", "delivery") });
    expect(port.hasApprovalRecorded({ approvalScope: "spec", sliceId: "OPR.T.26", sliceName: "26-locks", missionsRoot: "/missions", scopePath: "x/OPR.T.26" })).toBe(false);
    expect(port.hasApprovalRecorded({ approvalScope: "delivery", sliceId: "OPR.T.26", sliceName: "26-locks", missionsRoot: "/missions", scopePath: "x/OPR.T.26" })).toBe(false);
  });

  it("a slice with no id is matched by its name as the scope id, never by an empty scope id", () => {
    insert({ id: "ap3", verb: "approve", qitem: null, at: "2026-07-01T00:00:00.000Z", notes: approvalNotes("", "spec") });
    expect(port.hasApprovalRecorded({ approvalScope: "spec", sliceId: null, sliceName: "26-locks", missionsRoot: "/missions", scopePath: "x/26-locks" })).toBe(false);
    insert({ id: "ap4", verb: "approve", qitem: null, at: "2026-07-02T00:00:00.000Z", notes: approvalNotes("26-locks", "spec") });
    expect(port.hasApprovalRecorded({ approvalScope: "spec", sliceId: null, sliceName: "26-locks", missionsRoot: "/missions", scopePath: "x/26-locks" })).toBe(true);
  });

  it("matches the complete scope identity", () => {
    const question = { approvalScope: "spec" as const, sliceId: "sample", sliceName: "sample", missionsRoot: "/missions", scopePath: "x/sample" };
    const notes = (id: string) => approvalNotes(id, "spec");
    expect(approvalRecordMatches(question, "approve", notes("sample"))).toBe(true);
    expect(approvalRecordMatches(question, "approve", notes("sample-other"))).toBe(false);
    expect(approvalRecordMatches(question, "approve", notes("other-sample"))).toBe(false);
  });

  // workspaces-39r49 L638: pin each predicate clause directly (action verb, kind, tier, and exact scope_id / approval_scope without trim or case folding).
  it("rejects non-approve verbs in approvalRecordMatches", () => {
    const question = { approvalScope: "spec" as const, sliceId: "sample", sliceName: "sample", missionsRoot: "/missions", scopePath: "x/sample" };
    expect(approvalRecordMatches(question, "annotate", approvalNotes("sample", "spec"))).toBe(false);
  });

  it("rejects non-scope-approval kind in approvalRecordMatches", () => {
    const question = { approvalScope: "spec" as const, sliceId: "sample", sliceName: "sample", missionsRoot: "/missions", scopePath: "x/sample" };
    expect(approvalRecordMatches(question, "approve", { ...approvalNotes("sample", "spec"), kind: "other-kind" })).toBe(false);
  });

  it("rejects non-slice scope_tier in approvalRecordMatches", () => {
    const question = { approvalScope: "spec" as const, sliceId: "sample", sliceName: "sample", missionsRoot: "/missions", scopePath: "x/sample" };
    expect(approvalRecordMatches(question, "approve", { ...approvalNotes("sample", "spec"), scope_tier: "mission" })).toBe(false);
  });

  it("requires exact untrimmed scope_id and approval_scope in approvalRecordMatches", () => {
    const question = { approvalScope: "spec" as const, sliceId: "sample", sliceName: "sample", missionsRoot: "/missions", scopePath: "x/sample" };
    expect(approvalRecordMatches(question, "approve", { ...approvalNotes("sample", "spec"), scope_id: " sample " })).toBe(false);
    expect(approvalRecordMatches(question, "approve", { ...approvalNotes("sample", "spec"), approval_scope: " spec " })).toBe(false);
  });

  it("requires exact case-sensitive scope_id and approval_scope in approvalRecordMatches", () => {
    const question = { approvalScope: "spec" as const, sliceId: "sample", sliceName: "sample", missionsRoot: "/missions", scopePath: "x/sample" };
    expect(approvalRecordMatches(question, "approve", { ...approvalNotes("sample", "spec"), scope_id: "SAMPLE" })).toBe(false);
    expect(approvalRecordMatches(question, "approve", { ...approvalNotes("sample", "spec"), approval_scope: "SPEC" })).toBe(false);
  });

  it("recognizes a formatted structured approval record", () => {
    insert({ id: "formatted", verb: "approve", qitem: null, at: "2026-07-01T00:00:00.000Z", notes: approvalNotes("OPR.T.26", "spec") });
    db.prepare("UPDATE mission_control_actions SET audit_notes_json = ? WHERE action_id = ?")
      .run(JSON.stringify(approvalNotes("OPR.T.26", "spec"), null, 2), "formatted");
    expect(port.hasApprovalRecorded({ approvalScope: "spec", sliceId: "OPR.T.26", sliceName: "26-locks", missionsRoot: "/missions", scopePath: "x/OPR.T.26" })).toBe(true);
  });

  it("treats an unreadable approval note as unverified", () => {
    insert({ id: "unreadable", verb: "approve", qitem: null, at: "2026-07-01T00:00:00.000Z" });
    db.prepare("UPDATE mission_control_actions SET audit_notes_json = ? WHERE action_id = ?").run("{", "unreadable");
    expect(port.hasApprovalRecorded({ approvalScope: "spec", sliceId: "OPR.T.26", sliceName: "26-locks", missionsRoot: "/missions", scopePath: "x/OPR.T.26" })).toBe(false);
  });

  it("matches the structured scope id and its exact path", () => {
    insert({ id: "ap5", verb: "approve", qitem: null, at: "2026-07-01T00:00:00.000Z", notes: { ...approvalNotes("OPR.T.26", "spec"), scope_path: "x/26-locks" } });
    expect(port.hasApprovalRecorded({ approvalScope: "spec", sliceId: "OPR.T.26", sliceName: "26-locks", missionsRoot: "/missions", scopePath: "x/26-locks" })).toBe(true);
    expect(port.hasApprovalRecorded({ approvalScope: "spec", sliceId: "OPR.T.26", sliceName: "26-locks", missionsRoot: "/missions", scopePath: "x/OPR.T.26" })).toBe(false);
    expect(port.hasApprovalRecorded({ approvalScope: "delivery", sliceId: "OPR.T.26", sliceName: "26-locks", missionsRoot: "/missions", scopePath: "x/26-locks" })).toBe(false);
  });
});

describe("a database with no action log", () => {
  // workspaces-pocg.9.16 (N1): the action-log reads of the slice detail follow one rule: a store that never had the table answers empty (both callers,
  // the story events and the decisions, ended empty before too, through their catch); a table that exists but cannot be read still throws, so the
  // projector names it. The approval question (review gather) is untouched: it still throws on an absent table.
  it("the action reads answer empty, and the approval question still throws", () => {
    const bare = createDb();
    try {
      const absent = new SqliteMissionControlAuditSearch(bare);
      expect(() => absent.hasApprovalRecorded({ approvalScope: "spec", sliceId: "x", sliceName: "y", missionsRoot: "/missions", scopePath: "x/x" })).toThrow();
      expect(absent.actionsOnQitemsOldestFirst(["q-1"])).toEqual([]);
      expect(absent.actionsOnQitemsNewestFirst(["q-1"])).toEqual([]);
    } finally {
      bare.close();
    }
  });

  it("a log that exists but cannot be read throws from both action reads", () => {
    const broken = createDb();
    try {
      broken.exec("CREATE TABLE mission_control_actions (action_id TEXT)");
      const port = new SqliteMissionControlAuditSearch(broken);
      expect(() => port.actionsOnQitemsOldestFirst(["q-1"])).toThrow(/no such column/);
      expect(() => port.actionsOnQitemsNewestFirst(["q-1"])).toThrow(/no such column/);
    } finally {
      broken.close();
    }
  });
});

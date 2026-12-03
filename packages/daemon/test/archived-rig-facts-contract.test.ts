import { describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { SqliteArchivedRigFacts } from "../src/adapters/sqlite-archived-rig-facts.js";
import type { ArchivedRigFacts } from "../src/domain/archived-rig-facts.js";
import { rigId } from "../src/domain/rig-id.js";

function harness(kind: "fake" | "sqlite") {
 if (kind === "fake") {
  let closed = false, failed = false;
  const archived = new Set([rigId("z"), rigId("a")]);
  const facts: ArchivedRigFacts = { archivedRigIds: () => { if (closed || failed) throw new Error("archive facts unavailable"); return new Set(archived); } };
  return { facts, clear: () => archived.clear(), close: () => { closed = true; }, fail: () => { failed = true; } };
 }
 const db = createFullTestDb();
 db.prepare("INSERT INTO rigs(id,name,archived_at) VALUES(?,?,?)").run("z", "zeta", "2026-01-01");
 db.prepare("INSERT INTO rigs(id,name,archived_at) VALUES(?,?,?)").run("a", "alpha", "2026-01-01");
 db.prepare("INSERT INTO rigs(id,name,archived_at) VALUES(?,?,NULL)").run("live", "live");
 return {
  facts: new SqliteArchivedRigFacts(db),
  clear: () => { db.prepare("UPDATE rigs SET archived_at = NULL").run(); },
  close: () => { if (db.open) db.close(); },
  fail: () => { db.exec("ALTER TABLE rigs RENAME TO rigs_unavailable"); },
 };
}

describe.each(["fake", "sqlite"] as const)("archived rig facts: %s", (kind) => {
 it("returns the unordered set of archived IDs and the empty set", () => {
  const h = harness(kind);
  try { expect(h.facts.archivedRigIds()).toEqual(new Set([rigId("a"), rigId("z")])); h.clear(); expect(h.facts.archivedRigIds()).toEqual(new Set()); } finally { h.close(); }
 });
 it("propagates a closed backend", () => {
  const h = harness(kind); h.close(); expect(() => h.facts.archivedRigIds()).toThrow();
 });
 it("propagates a failed required query", () => {
  const h = harness(kind); try { h.fail(); expect(() => h.facts.archivedRigIds()).toThrow(); } finally { h.close(); }
 });
});

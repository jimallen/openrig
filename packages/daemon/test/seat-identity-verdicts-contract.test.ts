import { describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { SeededSeatIdentityStore } from "./helpers/seeded-seat-identity-store.js";
import { SqliteSeatIdentityVerdicts } from "../src/adapters/sqlite-seat-identity-verdicts.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import type { SeatIdentityVerdicts } from "../src/domain/seat-identity-store.js";
import type { SeatIdentityVerdict } from "../src/domain/types.js";
import { nodeId, type NodeId } from "../src/domain/node-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { parseInstant } from "../src/domain/time-values.js";

function verdict(id: string, missing: boolean): SeatIdentityVerdict {
 return { nodeId: nodeId(id), verdict: missing ? "pane_missing" : "verified", evidenceSource: missing ? "tmux_session" : null, reason: missing ? "session_missing" : null,
  evidence: { registeredPane: "%1", observedPid: 12, observedCommand: "agent", matchedLayer: 1 }, sessionName: "seat@rig", observedAt: parseInstant("2026-01-01T00:00:00.000Z") };
}
const one = verdict("n1", false), two = verdict("n2", true), three = verdict("n3", false), emptyRig = verdict("n4", false), orphan = verdict("orphan", true);

function harness(kind: "fake" | "sqlite") {
 if (kind === "fake") {
  let closed = false, missing = false, joinFailed = false;
  const own = {};
  const rows = new Map<NodeId, SeatIdentityVerdict>([[one.nodeId, one], [two.nodeId, two], [three.nodeId, three], [emptyRig.nodeId, emptyRig], [orphan.nodeId, orphan]]);
  const nodes = new Map<NodeId, { rig: string; archived: boolean }>([[one.nodeId, { rig: "r1", archived: false }], [two.nodeId, { rig: "r1", archived: false }], [three.nodeId, { rig: "r2", archived: true }], [emptyRig.nodeId, { rig: "", archived: false }]]);
  const facts: SeatIdentityVerdicts = {
   getForNode: (id) => closed || missing ? null : rows.get(id) ?? null,
   getForRig: (id) => closed || missing || joinFailed ? new Map() : new Map([...rows].filter(([node]) => nodes.get(node)?.rig === id)),
   getForAllRigs: () => {
    const result = new Map<string, Map<string, SeatIdentityVerdict>>();
    if (closed || missing || joinFailed) return result;
    for (const [node, value] of rows) { const rig = nodes.get(node)?.rig; if (rig === undefined) continue; let group = result.get(rig); if (!group) { group = new Map(); result.set(rig, group); } group.set(node, value); }
    return result;
   },
  };
  return { facts, own, close: () => { closed = true; }, missingTable: () => { missing = true; }, failJoin: () => { joinFailed = true; } };
 }
 const db = createFullTestDb();
 db.exec("INSERT INTO rigs(id,name,archived_at) VALUES ('r1','one',NULL),('r2','two','2026-01-01'),('','empty',NULL); INSERT INTO nodes(id,rig_id,logical_id) VALUES ('n1','r1','dev.one'),('n2','r1','dev.two'),('n3','r2','dev.three'),('n4','','dev.four')");
 const seed = new SeededSeatIdentityStore(db);
 for (const v of [one, two, three, emptyRig, orphan]) seed.upsert(v);
 return { facts: new SqliteSeatIdentityVerdicts(db), own: db, close: () => { if (db.open) db.close(); }, missingTable: () => { db.exec("DROP TABLE seat_identity_verdicts"); }, failJoin: () => { db.exec("ALTER TABLE nodes RENAME TO nodes_unavailable"); } };
}

describe.each(["fake", "sqlite"] as const)("seat identity verdict reads: %s", (kind) => {
 it("reads exact nodes and unordered rig groups, including archived rigs and excluding orphan rows only from joins", () => {
  const h = harness(kind);
  try {
   expect(h.facts.getForNode(one.nodeId)).toEqual(one);
   expect(h.facts.getForNode(orphan.nodeId)).toEqual(orphan);
   expect(h.facts.getForNode(nodeId("missing"))).toBeNull();
   expect(h.facts.getForRig(rigId("r1"))).toEqual(new Map([[one.nodeId, one], [two.nodeId, two]]));
   expect(h.facts.getForRig(rigId("missing"))).toEqual(new Map());
   expect(h.facts.getForAllRigs()).toEqual(new Map([["r1", new Map([[one.nodeId, one], [two.nodeId, two]])], ["r2", new Map([[three.nodeId, three]])], ["", new Map([[emptyRig.nodeId, emptyRig]])]]));
  } finally { h.close(); }
 });
 it("retains a group whose stored rig ID is empty", () => {
  const h = harness(kind);
  try { expect(h.facts.getForAllRigs().get("")).toEqual(new Map([[emptyRig.nodeId, emptyRig]])); } finally { h.close(); }
 });
 it("answers connection identity at the SQLite adapter edge and fails closed on fakes", () => {
  const h = harness(kind);
  try {
   expect("sharesConnectionWith" in h.facts).toBe(false);
   expect(sqliteConnectionOf(h.facts).sharesConnectionWith(h.own)).toBe(kind === "sqlite");
   expect(sqliteConnectionOf(h.facts).sharesConnectionWith({})).toBe(false);
  } finally { h.close(); }
 });
 it.each(["missingTable", "close"] as const)("returns no verdicts after %s", (failure) => {
  const h = harness(kind);
  try { h[failure](); expect(h.facts.getForNode(one.nodeId)).toBeNull(); expect(h.facts.getForRig(rigId("r1"))).toEqual(new Map()); expect(h.facts.getForAllRigs()).toEqual(new Map()); } finally { h.close(); }
 });
 it("degrades only joined reads when the node query fails", () => {
  const h = harness(kind);
  try { h.failJoin(); expect(h.facts.getForNode(one.nodeId)).toEqual(one); expect(h.facts.getForRig(rigId("r1"))).toEqual(new Map()); expect(h.facts.getForAllRigs()).toEqual(new Map()); } finally { h.close(); }
 });
});

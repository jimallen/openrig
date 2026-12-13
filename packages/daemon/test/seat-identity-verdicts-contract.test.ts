import { describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { SeededSeatIdentityStore } from "./helpers/seeded-seat-identity-store.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import type { SeatIdentity } from "../src/domain/seat/seat.js";
import type { SeatReader } from "../src/domain/seat/seat-reader.js";
import type { SeatIdentityVerdict } from "../src/domain/seat/seat-identity-verdict.js";
import { logicalId, type LogicalId } from "../src/domain/logical-id.js";
import { nodeId, type NodeId } from "../src/domain/node-id.js";
import { rigId, type RigId } from "../src/domain/rig-id.js";
import { parseInstant, timeTextOf } from "../src/domain/time-values.js";

function seededVerdict(id: string, missing: boolean): SeatIdentityVerdict {
  return {
    nodeId: nodeId(id),
    verdict: missing ? "pane_missing" : "verified",
    evidenceSource: missing ? "tmux_session" : null,
    reason: missing ? "session_missing" : null,
    evidence: { registeredPane: "%1", observedPid: 12, observedCommand: "agent", matchedLayer: 1 },
    sessionName: "seat@rig",
    observedAt: parseInstant("2026-01-01T00:00:00.000Z"),
  };
}

function asSeatIdentity(v: SeatIdentityVerdict): SeatIdentity {
  return {
    verdict: v.verdict,
    evidenceSource: v.evidenceSource,
    reason: v.reason,
    evidence: v.evidence,
    sessionName: v.sessionName,
    observedAt: timeTextOf(v.observedAt),
  };
}

const one = seededVerdict("n1", false);
const two = seededVerdict("n2", true);
const three = seededVerdict("n3", false);
const emptyRig = seededVerdict("n4", false);
const orphan = seededVerdict("orphan", true);

const oneId = asSeatIdentity(one);
const twoId = asSeatIdentity(two);
const threeId = asSeatIdentity(three);
const emptyRigId = asSeatIdentity(emptyRig);
const orphanId = asSeatIdentity(orphan);

type VerdictReads = Pick<SeatReader, "identityForNode" | "identityOfRig" | "identityOfAllRigs">;

function harness(kind: "fake" | "sqlite") {
  if (kind === "fake") {
    let closed = false;
    let missing = false;
    let joinFailed = false;
    const own = {};
    const rows: Map<NodeId, SeatIdentity> = new Map([
      [one.nodeId, oneId],
      [two.nodeId, twoId],
      [three.nodeId, threeId],
      [emptyRig.nodeId, emptyRigId],
      [orphan.nodeId, orphanId],
    ]);
    const nodes: Map<NodeId, { rig: RigId; logical: LogicalId }> = new Map([
      [one.nodeId, { rig: rigId("r1"), logical: logicalId("dev.one") }],
      [two.nodeId, { rig: rigId("r1"), logical: logicalId("dev.two") }],
      [three.nodeId, { rig: rigId("r2"), logical: logicalId("dev.three") }],
      [emptyRig.nodeId, { rig: rigId(""), logical: logicalId("dev.four") }],
    ]);
    const facts: VerdictReads = {
      identityForNode: (id) => (closed || missing ? null : rows.get(id) ?? null),
      identityOfRig: (id) => {
        const out: Map<LogicalId, SeatIdentity> = new Map();
        if (closed || missing || joinFailed) return out;
        for (const [node, value] of rows) {
          const meta = nodes.get(node);
          if (meta?.rig === id) out.set(meta.logical, value);
        }
        return out;
      },
      identityOfAllRigs: () => {
        const result: Map<RigId, Map<LogicalId, SeatIdentity>> = new Map();
        if (closed || missing || joinFailed) return result;
        for (const [node, value] of rows) {
          const meta = nodes.get(node);
          if (!meta) continue;
          let group = result.get(meta.rig);
          if (!group) {
            group = new Map();
            result.set(meta.rig, group);
          }
          group.set(meta.logical, value);
        }
        return result;
      },
    };
    return { facts, own, close: () => { closed = true; }, missingTable: () => { missing = true; }, failJoin: () => { joinFailed = true; } };
  }
  const db = createFullTestDb();
  db.exec("INSERT INTO rigs(id,name,archived_at) VALUES ('r1','one',NULL),('r2','two','2026-01-01'),('','empty',NULL); INSERT INTO nodes(id,rig_id,logical_id) VALUES ('n1','r1','dev.one'),('n2','r1','dev.two'),('n3','r2','dev.three'),('n4','','dev.four')");
  const seed = new SeededSeatIdentityStore(db);
  for (const v of [one, two, three, emptyRig, orphan]) seed.upsert(v);
  return {
    facts: new SqliteSeatReader(db),
    own: db,
    close: () => { if (db.open) db.close(); },
    missingTable: () => { db.exec("DROP TABLE seat_identity_verdicts"); },
    failJoin: () => { db.exec("ALTER TABLE nodes RENAME TO nodes_unavailable"); },
  };
}

describe.each(["fake", "sqlite"] as const)("seat identity verdict reads via SeatReader: %s", (kind) => {
  it("reads exact nodes and unordered rig groups, including archived rigs and excluding orphan rows only from joins", () => {
    const h = harness(kind);
    try {
      expect(h.facts.identityForNode(one.nodeId)).toEqual(oneId);
      expect(h.facts.identityForNode(orphan.nodeId)).toEqual(orphanId);
      expect(h.facts.identityForNode(nodeId("missing"))).toBeNull();
      expect(h.facts.identityOfRig(rigId("r1"))).toEqual(new Map([[logicalId("dev.one"), oneId], [logicalId("dev.two"), twoId]]));
      expect(h.facts.identityOfRig(rigId("missing"))).toEqual(new Map());
      expect(h.facts.identityOfAllRigs()).toEqual(new Map([
        [rigId("r1"), new Map([[logicalId("dev.one"), oneId], [logicalId("dev.two"), twoId]])],
        [rigId("r2"), new Map([[logicalId("dev.three"), threeId]])],
        [rigId(""), new Map([[logicalId("dev.four"), emptyRigId]])],
      ]));
    } finally { h.close(); }
  });

  it("retains a group whose stored rig ID is empty", () => {
    const h = harness(kind);
    try {
      expect(h.facts.identityOfAllRigs().get(rigId(""))).toEqual(new Map([[logicalId("dev.four"), emptyRigId]]));
    } finally { h.close(); }
  });

  it("answers connection identity at the SQLite adapter edge and fails closed on fakes", () => {
    const h = harness(kind);
    try {
      expect("sharesConnectionWith" in h.facts).toBe(false);
      expect(sqliteConnectionOf(h.facts).sharesConnectionWith(h.own)).toBe(kind === "sqlite");
      expect(sqliteConnectionOf(h.facts).sharesConnectionWith({})).toBe(false);
    } finally { h.close(); }
  });

  it.each(["missingTable", "close"] as const)("returns no verdicts after %s (fail-open)", (failure) => {
    const h = harness(kind);
    try {
      h[failure]();
      expect(h.facts.identityForNode(one.nodeId)).toBeNull();
      expect(h.facts.identityOfRig(rigId("r1"))).toEqual(new Map());
      expect(h.facts.identityOfAllRigs()).toEqual(new Map());
    } finally { h.close(); }
  });

  it("degrades only joined reads when the node query fails", () => {
    const h = harness(kind);
    try {
      h.failJoin();
      expect(h.facts.identityForNode(one.nodeId)).toEqual(oneId);
      expect(h.facts.identityOfRig(rigId("r1"))).toEqual(new Map());
      expect(h.facts.identityOfAllRigs()).toEqual(new Map());
    } finally { h.close(); }
  });
});

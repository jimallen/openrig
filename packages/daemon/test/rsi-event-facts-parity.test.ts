import { afterEach, expect, it } from "vitest";
import { RSI_EVENT_POLICIES } from "../src/domain/rsi/event-policy.js";
import { PDA_HELD_CODES } from "../src/domain/runner-vocabulary.js";
import { cleanupFixtures, fixture, stamp } from "./rsi-a2b-fixture.js";

// The original statements at c10a2369f, retained as an independent whole-row oracle.
const KNOWN_SESSION_START = `('startup', 'resume', 'compact', 'clear')`;
const KNOWN_ACTIVITY_STATES = `('idle', 'running', 'needs_input', 'unknown')`;
const KNOWN_DELIVERY_STATUSES = `('ok', 'failed', 'retained')`;
const PI_COMPACTION_SQL = `(json_extract(payload, '$.activity.rawEvent') = 'active' AND json_extract(payload, '$.activity.rawSubtype') = 'compaction' AND json_extract(payload, '$.runtime') IN ('pi', 'omp'))`;
const PI_COMPACTION_CLASS = "pi-compaction";
const COORDINATOR_NODE_SQL = `EXISTS (SELECT 1 FROM nodes cn WHERE cn.id = events.node_id AND (cn.agent_ref LIKE '%/chief-of-staff' OR cn.agent_ref LIKE '%:chief-of-staff'))`;
const BASE = {
  "compactions": {
    eventType: "agent.activity",
    subjectSql: `json_extract(payload, '$.sessionName')`,
    universeSql: `(json_extract(payload, '$.activity.rawEvent') = 'SessionStart' OR ${PI_COMPACTION_SQL})`,
    hitSql: `(json_extract(payload, '$.activity.rawSubtype') = 'compact' OR ${PI_COMPACTION_SQL})`,
    classSql: `CASE WHEN ${PI_COMPACTION_SQL} THEN '${PI_COMPACTION_CLASS}' WHEN json_extract(payload, '$.activity.rawSubtype') IN ${KNOWN_SESSION_START} THEN json_extract(payload, '$.activity.rawSubtype') ELSE 'other' END`,
  },
  "permission-stalls": {
    eventType: "agent.activity",
    subjectSql: `json_extract(payload, '$.sessionName')`,
    universeSql: `NOT ${COORDINATOR_NODE_SQL} AND COALESCE(json_extract(payload, '$.runtime'), '') NOT IN ('pi', 'omp')`,
    hitSql: `json_extract(payload, '$.activity.state') = 'needs_input' AND NOT (json_extract(payload, '$.activity.rawEvent') IS 'Notification' AND COALESCE(json_extract(payload, '$.activity.rawSubtype'), '') IN (${PDA_HELD_CODES.map((c) => `'${c}'`).join(", ")}))`
      + ` AND NOT (json_extract(payload, '$.activity.rawEvent') IS 'PermissionRequest' AND json_extract(payload, '$.activity.rawSubtype') IS 'AskUserQuestion')`
      + ` AND NOT (json_extract(payload, '$.activity.rawEvent') IS 'Notification' AND COALESCE((SELECT CASE WHEN json_extract(nx.payload, '$.activity.rawEvent') = 'PostToolUse' THEN json_extract(nx.payload, '$.activity.rawSubtype') END`
      + ` FROM events nx WHERE nx.node_id = events.node_id AND nx.type = 'agent.activity' AND nx.seq > events.seq`
      + ` AND nx.created_at <= datetime(events.created_at, '+12 hours')`
      + ` AND json_valid(nx.payload) AND (json_extract(nx.payload, '$.activity.rawEvent') = 'PostToolUse' OR json_extract(nx.payload, '$.activity.state') = 'needs_input')`
      + ` AND json_extract(nx.payload, '$.sessionName') IS json_extract(events.payload, '$.sessionName')`
      + ` AND json_extract(nx.payload, '$.activity.generation') IS json_extract(events.payload, '$.activity.generation')`
      + ` ORDER BY nx.seq LIMIT 1), '') = 'AskUserQuestion')`,
    classSql: `CASE WHEN json_extract(payload, '$.activity.state') IN ${KNOWN_ACTIVITY_STATES} THEN json_extract(payload, '$.activity.state') ELSE 'other' END`,
  },
  "watchdog-failures": {
    eventType: "watchdog.evaluation_fired",
    subjectSql: `json_extract(payload, '$.jobId')`,
    universeSql: `1`,
    hitSql: `json_extract(payload, '$.deliveryStatus') = 'failed'`,
    classSql: `CASE WHEN json_extract(payload, '$.deliveryStatus') IN ${KNOWN_DELIVERY_STATUSES} THEN json_extract(payload, '$.deliveryStatus') ELSE 'other' END`,
  },
} as const;
afterEach(cleanupFixtures);

it("matches every complete grouped row against the original statements", () => {
  const f = fixture();
  f.seatNode({ seat: "chief@rig", agentRef: "team/chief-of-staff" });
  f.seatNode({ seat: "pi@rig", runtime: "pi" });
  f.activity({ seat: "alpha@rig", hoursAgo: 1, rawSubtype: "compact" });
  f.activity({ seat: "alpha@rig", hoursAgo: 2, rawSubtype: "resume" });
  f.activity({ seat: "beta@rig", hoursAgo: 3, rawEvent: "PermissionRequest", state: "needs_input" });
  f.activity({ seat: "chief@rig", hoursAgo: 1, rawEvent: "PermissionRequest", state: "needs_input" });
  f.activity({ seat: "pi@rig", hoursAgo: 1, runtime: "pi", rawEvent: "active", rawSubtype: "compaction" });
  // A prompt at 20h ago followed by an answer immediately before, at, and after the 12h boundary.
  for (const [seat, answerHours, generation] of [["before@rig", 8 + 1 / 3600, "g-before"], ["exact@rig", 8, "g-exact"],
    ["after@rig", 8 - 1 / 3600, "g-after"], ["null-generation@rig", 8, undefined]] as const) {
    f.activity({ seat, hoursAgo: 20, rawEvent: "Notification", rawSubtype: "permission_prompt", state: "needs_input", ...(generation ? { generation } : {}) });
    f.activity({ seat, hoursAgo: answerHours, rawEvent: "PostToolUse", rawSubtype: "AskUserQuestion", state: "running", ...(generation ? { generation } : {}) });
  }
  f.event("agent.activity", "{broken", stamp(1));
  f.event("agent.session_identity", "{broken", stamp(1));
  f.event("watchdog.evaluation_fired", { jobId: "job-a", deliveryStatus: "failed", rigId: "rig-a", nodeId: "node-a" }, stamp(1));
  f.event("watchdog.evaluation_fired", { jobId: "job-b", deliveryStatus: "ok", rigId: "rig-b" }, stamp(2));
  const { connection, eventFacts: facts } = f.deps();
  const db = connection.get();
  try {
    db.transaction(() => {
      for (const question of Object.keys(BASE) as Array<keyof typeof BASE>) {
        const c = BASE[question];
        const expected = db.prepare(`SELECT coalesce(${c.subjectSql}, '(unattributed)') AS k, ${c.classSql} AS cls,
        CASE WHEN ${c.hitSql} THEN 1 ELSE 0 END AS hit, count(*) AS n,
        min(seq) AS first_seq, max(seq) AS last_seq, min(created_at) AS first_seen, max(created_at) AS last_seen,
        max(json_extract(payload, '$.rigId')) AS rig_id, max(json_extract(payload, '$.nodeId')) AS node_id
      FROM events WHERE type = ? AND created_at >= ? AND json_valid(payload) AND (${c.universeSql}) GROUP BY k, cls, hit`).all(c.eventType, stamp(24));
        expect(expected.length, question).toBeGreaterThan(1);
        if (question === "permission-stalls") {
          for (const [seat, hit] of [["before@rig", 0], ["exact@rig", 0], ["after@rig", 1], ["null-generation@rig", 0]] as const) {
            expect(expected, seat).toContainEqual(expect.objectContaining({ k: seat, cls: "needs_input", hit, n: 1 }));
          }
        }
        expect(facts.groups(RSI_EVENT_POLICIES[question], stamp(24)), question).toEqual(expected);
        expect(JSON.stringify(facts.groups(RSI_EVENT_POLICIES[question], stamp(24)))).toBe(JSON.stringify(expected));
      }
      const unjudged = db.prepare("SELECT count(*) AS n, min(seq) AS first_seq, max(seq) AS last_seq FROM events WHERE type = ? AND created_at >= ? AND NOT json_valid(payload)").get("agent.activity", stamp(24));
      expect(unjudged).toMatchObject({ n: 1 });
      expect(facts.unjudged("agent.activity", stamp(24))).toEqual(unjudged);
      const hook = db.prepare("SELECT count(*) AS n FROM events WHERE type = 'agent.session_identity' AND json_valid(payload) AND json_extract(payload, '$.provenance') = 'hook' AND created_at >= ?").get(stamp(24)) as { n: number };
      expect(hook.n).toBeGreaterThan(0);
      expect(facts.hookIdentities(stamp(24), RSI_EVENT_POLICIES.compactions)).toBe(hook.n);
      const unreadable = db.prepare("SELECT count(*) AS n FROM events WHERE type = 'agent.session_identity' AND created_at >= ? AND NOT json_valid(payload)").get(stamp(24)) as { n: number };
      expect(unreadable.n).toBe(1);
      expect(facts.unreadableIdentities(stamp(24), RSI_EVENT_POLICIES.compactions)).toBe(unreadable.n);
      const exempt = db.prepare(`SELECT json_extract(payload, '$.sessionName') AS seat, count(*) AS n FROM events
        WHERE type = 'agent.activity' AND created_at >= ? AND json_valid(payload) AND json_extract(payload, '$.activity.state') = 'needs_input' AND ${COORDINATOR_NODE_SQL}
        GROUP BY seat`).all(stamp(24));
      expect(exempt).toHaveLength(1);
      expect(facts.exemptSeats(stamp(24), RSI_EVENT_POLICIES["permission-stalls"])).toEqual(exempt);
      const blind = db.prepare(`SELECT s.session_name AS name FROM nodes n JOIN rigs r ON r.id = n.rig_id
        JOIN sessions s ON s.node_id = n.id AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.created_at DESC, s2.id DESC LIMIT 1)
        WHERE r.archived_at IS NULL AND n.runtime IN ('pi', 'omp') ORDER BY s.session_name`).all();
      expect(blind).toHaveLength(1);
      expect(facts.blindSeats(RSI_EVENT_POLICIES["permission-stalls"])).toEqual(blind);
    })();
  } finally { db.close(); }
});

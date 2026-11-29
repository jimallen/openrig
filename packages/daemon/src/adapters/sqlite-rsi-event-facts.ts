import { PDA_HELD_CODES } from "../domain/runner-vocabulary.js";
import type { RsiBlindSeat, RsiEventFacts, RsiEventGroup, RsiEventQuestion, RsiExemptSeat, RsiUnjudgedEvents } from "../domain/rsi/event-facts.js";
import type { RsiReadOnlyConnection } from "../domain/rsi/finding-builder.js";

const KNOWN_SESSION_START = `('startup', 'resume', 'compact', 'clear')`;
const KNOWN_ACTIVITY_STATES = `('idle', 'running', 'needs_input', 'unknown')`;
const KNOWN_DELIVERY_STATUSES = `('ok', 'failed', 'retained')`;
const PI_COMPACTION_SQL = `(json_extract(payload, '$.activity.rawEvent') = 'active' AND json_extract(payload, '$.activity.rawSubtype') = 'compaction' AND json_extract(payload, '$.runtime') IN ('pi', 'omp'))`;
const PI_COMPACTION_CLASS = "pi-compaction";
const COORDINATOR_NODE_SQL = `EXISTS (SELECT 1 FROM nodes cn WHERE cn.id = events.node_id AND (cn.agent_ref LIKE '%/chief-of-staff' OR cn.agent_ref LIKE '%:chief-of-staff'))`;

const QUERIES = {
  'compactions': {
    eventType: "agent.activity",
    subjectSql: `json_extract(payload, '$.sessionName')`,
    universeSql: `(json_extract(payload, '$.activity.rawEvent') = 'SessionStart' OR ${PI_COMPACTION_SQL})`,
    hitSql: `(json_extract(payload, '$.activity.rawSubtype') = 'compact' OR ${PI_COMPACTION_SQL})`,
    classSql: `CASE WHEN ${PI_COMPACTION_SQL} THEN '${PI_COMPACTION_CLASS}' WHEN json_extract(payload, '$.activity.rawSubtype') IN ${KNOWN_SESSION_START} THEN json_extract(payload, '$.activity.rawSubtype') ELSE 'other' END`,
  },
  'permission-stalls': {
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
  'watchdog-failures': {
    eventType: "watchdog.evaluation_fired",
    subjectSql: `json_extract(payload, '$.jobId')`,
    universeSql: `1`,
    hitSql: `json_extract(payload, '$.deliveryStatus') = 'failed'`,
    classSql: `CASE WHEN json_extract(payload, '$.deliveryStatus') IN ${KNOWN_DELIVERY_STATUSES} THEN json_extract(payload, '$.deliveryStatus') ELSE 'other' END`,
  },
} as const;

/** The connection is the same one the finding source wraps in its read snapshot. */
export class SqliteRsiEventFacts implements RsiEventFacts {
  constructor(private readonly connection: RsiReadOnlyConnection) {}
  sharesSnapshotWith(connection: object): boolean { return this.connection === connection; }
  groups(question: RsiEventQuestion, since: string): RsiEventGroup[] {
    const c = QUERIES[question];
    return this.connection.get().prepare(`SELECT coalesce(${c.subjectSql}, '(unattributed)') AS k, ${c.classSql} AS cls,
        CASE WHEN ${c.hitSql} THEN 1 ELSE 0 END AS hit, count(*) AS n,
        min(seq) AS first_seq, max(seq) AS last_seq, min(created_at) AS first_seen, max(created_at) AS last_seen,
        max(json_extract(payload, '$.rigId')) AS rig_id, max(json_extract(payload, '$.nodeId')) AS node_id
      FROM events WHERE type = ? AND created_at >= ? AND json_valid(payload) AND (${c.universeSql}) GROUP BY k, cls, hit`).all(c.eventType, since) as RsiEventGroup[];
  }
  unjudged(type: string, since: string): RsiUnjudgedEvents {
    return this.connection.get().prepare("SELECT count(*) AS n, min(seq) AS first_seq, max(seq) AS last_seq FROM events WHERE type = ? AND created_at >= ? AND NOT json_valid(payload)").get(type, since) as RsiUnjudgedEvents;
  }
  hookIdentities(since: string): number {
    return (this.connection.get().prepare("SELECT count(*) AS n FROM events WHERE type = 'agent.session_identity' AND json_valid(payload) AND json_extract(payload, '$.provenance') = 'hook' AND created_at >= ?").get(since) as { n: number }).n;
  }
  unreadableIdentities(since: string): number {
    return (this.connection.get().prepare("SELECT count(*) AS n FROM events WHERE type = 'agent.session_identity' AND created_at >= ? AND NOT json_valid(payload)").get(since) as { n: number }).n;
  }
  exemptSeats(since: string): RsiExemptSeat[] {
    return this.connection.get().prepare(`SELECT json_extract(payload, '$.sessionName') AS seat, count(*) AS n FROM events
        WHERE type = 'agent.activity' AND created_at >= ? AND json_valid(payload) AND json_extract(payload, '$.activity.state') = 'needs_input' AND ${COORDINATOR_NODE_SQL}
        GROUP BY seat`).all(since) as RsiExemptSeat[];
  }
  blindSeats(): RsiBlindSeat[] {
    return this.connection.get().prepare(`SELECT s.session_name AS name FROM nodes n JOIN rigs r ON r.id = n.rig_id
        JOIN sessions s ON s.node_id = n.id AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.created_at DESC, s2.id DESC LIMIT 1)
        WHERE r.archived_at IS NULL AND n.runtime IN ('pi', 'omp') ORDER BY s.session_name`).all() as RsiBlindSeat[];
  }
}

import type { RsiBlindSeat, RsiEventFacts, RsiEventGroup, RsiExemptSeat, RsiUnjudgedEvents } from "../domain/rsi/event-facts.js";
import type { EventField, EventPredicate, RsiEventExemption, RsiEventPolicy } from "../domain/rsi/event-policy.js";
import type { RsiReadOnlyConnection } from "../domain/rsi/finding-builder.js";

const FIELD_PATH: Record<EventField, string> = {
  sessionName: "$.sessionName", jobId: "$.jobId", rawEvent: "$.activity.rawEvent", rawSubtype: "$.activity.rawSubtype",
  state: "$.activity.state", runtime: "$.runtime", generation: "$.activity.generation", deliveryStatus: "$.deliveryStatus",
};

/** Translate the domain's closed policy vocabulary to parameterized SQLite expressions. */
class EventPolicySql {
  readonly params: Record<string, string | number> = {};
  private next = 0;
  bind(value: string | number): string { const key = `v${this.next++}`; this.params[key] = value; return `@${key}`; }
  field(field: EventField, table = "events", fallback?: string): string {
    const raw = `json_extract(${table}.payload, '${FIELD_PATH[field]}')`;
    return fallback === undefined ? raw : `COALESCE(${raw}, ${this.bind(fallback)})`;
  }
  predicate(p: EventPredicate, table = "events"): string {
    switch (p.kind) {
      case "always": return "1";
      case "equal": case "is": return `(${this.field(p.field, table, p.fallback)} ${p.kind === "is" ? "IS" : "="} ${this.bind(p.value)})`;
      case "oneOf": return `(${this.field(p.field, table, p.fallback)} IN (${p.values.map((value) => this.bind(value)).join(", ")}))`;
      case "and": case "or": return `(${p.terms.map((term) => this.predicate(term, table)).join(p.kind === "and" ? " AND " : " OR ")})`;
      case "not": return `(NOT ${this.predicate(p.term, table)})`;
      case "nodeRefSuffix": return `EXISTS (SELECT 1 FROM nodes cn WHERE cn.id = ${table}.node_id AND (${p.suffixes.map((suffix) => `cn.agent_ref LIKE ${this.bind(`%${suffix}`)}`).join(" OR ")}))`;
      case "nextActivity": {
        const value = this.field(p.valueField, "nx");
        const when = this.predicate(p.valueWhen, "nx");
        const type = this.bind(p.eventType);
        const window = this.bind(`+${p.withinHours} hours`);
        const candidate = this.predicate(p.candidate, "nx");
        const same = p.sameFields.map((field) => ` AND ${this.field(field, "nx")} IS ${this.field(field, table)}`).join("");
        const expected = this.bind(p.equals);
        const sameNode = p.sameNode ? `nx.node_id = ${table}.node_id AND ` : "";
        return `(COALESCE((SELECT CASE WHEN ${when} THEN ${value} END FROM events nx WHERE ${sameNode}nx.type = ${type} AND nx.seq > ${table}.seq AND nx.created_at <= datetime(${table}.created_at, ${window}) AND json_valid(nx.payload) AND ${candidate}${same} ORDER BY nx.seq LIMIT 1), '') = ${expected})`;
      }
    }
  }
  classOf(policy: RsiEventPolicy): string {
    return `CASE ${policy.classes.map(({ when, label }) => `WHEN ${this.predicate(when)} THEN ${typeof label === "string" ? this.bind(label) : this.field(label.field)}`).join(" ")} ELSE ${this.bind(policy.otherwise)} END`;
  }
}

/** The connection is the same one the finding source wraps in its read snapshot. */
export class SqliteRsiEventFacts implements RsiEventFacts {
  constructor(private readonly connection: RsiReadOnlyConnection) {}
  sharesSnapshotWith(connection: object): boolean { return this.connection === connection; }
  groups(policy: RsiEventPolicy, since: string): RsiEventGroup[] {
    const sql = new EventPolicySql();
    const subject = sql.field(policy.subject);
    const cls = sql.classOf(policy);
    const hit = sql.predicate(policy.hit);
    const universe = sql.predicate(policy.universe);
    const eventType = sql.bind(policy.eventType);
    const start = sql.bind(since);
    return this.connection.get().prepare(`SELECT coalesce(${subject}, '(unattributed)') AS k, ${cls} AS cls,
        CASE WHEN ${hit} THEN 1 ELSE 0 END AS hit, count(*) AS n,
        min(seq) AS first_seq, max(seq) AS last_seq, min(created_at) AS first_seen, max(created_at) AS last_seen,
        max(json_extract(payload, '$.rigId')) AS rig_id, max(json_extract(payload, '$.nodeId')) AS node_id
      FROM events WHERE type = ${eventType} AND created_at >= ${start} AND json_valid(payload) AND (${universe}) GROUP BY k, cls, hit`).all(sql.params) as RsiEventGroup[];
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
  exemptSeats(since: string, exemption: RsiEventExemption): RsiExemptSeat[] {
    const sql = new EventPolicySql();
    const subject = sql.field(exemption.subject);
    const predicate = sql.predicate(exemption.predicate);
    const type = sql.bind(exemption.eventType);
    const start = sql.bind(since);
    return this.connection.get().prepare(`SELECT ${subject} AS seat, count(*) AS n FROM events
        WHERE type = ${type} AND created_at >= ${start} AND json_valid(payload) AND ${predicate} GROUP BY seat`).all(sql.params) as RsiExemptSeat[];
  }
  blindSeats(runtimes: readonly string[]): RsiBlindSeat[] {
    if (runtimes.length === 0) return [];
    return this.connection.get().prepare(`SELECT s.session_name AS name FROM nodes n JOIN rigs r ON r.id = n.rig_id
        JOIN sessions s ON s.node_id = n.id AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.created_at DESC, s2.id DESC LIMIT 1)
        WHERE r.archived_at IS NULL AND n.runtime IN (${runtimes.map(() => "?").join(", ")}) ORDER BY s.session_name`).all(...runtimes) as RsiBlindSeat[];
  }
}

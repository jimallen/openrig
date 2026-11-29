import type { RsiBlindSeat, RsiEventFacts, RsiEventGroup, RsiExemptSeat, RsiUnjudgedEvents } from "../domain/rsi/event-facts.js";
import { RsiUnknownEventPolicyError, type CompactionPolicy, type PermissionStallPolicy, type RsiEventPolicy, type WatchdogFailurePolicy } from "../domain/rsi/event-policy.js";
import type { RsiReadOnlyConnection } from "../domain/rsi/finding-builder.js";

/** Parameter binding for the three closed translations; no policy value is interpolated into SQL. */
class Bindings {
  readonly values: Record<string, string | number> = {};
  private next = 0;
  one(value: string | number): string { const key = `v${this.next++}`; this.values[key] = value; return `@${key}`; }
  list(values: readonly string[]): string { return values.length === 0 ? "NULL" : values.map((value) => this.one(value)).join(", "); }
}

const SHAPES = {
  compactions: { strings: ["kind", "eventType", "sessionStartEvent", "compactSubtype", "piActiveEvent", "piCompactionSubtype", "piClass", "otherClass", "identityEventType", "identityProvenance"], arrays: ["piRuntimes", "knownSessionSubtypes"], numbers: ["windowHours"] },
  "permission-stalls": { strings: ["kind", "eventType", "needsInputState", "notificationEvent", "permissionRequestEvent", "modalTool", "answerEvent", "otherClass"], arrays: ["excludedCoordinatorSuffixes", "excludedRuntimes", "heldCodes", "knownStates"], numbers: ["windowHours", "answerWindowSeconds"] },
  "watchdog-failures": { strings: ["kind", "eventType", "failureStatus", "otherClass"], arrays: ["knownStatuses"], numbers: ["windowHours"] },
} as const;

/** Reject unknown, missing and malformed policy terms before reading even an empty table. */
function validatePolicy(policy: RsiEventPolicy, shape: { readonly strings: readonly string[]; readonly arrays: readonly string[]; readonly numbers?: readonly string[] }): void {
  if (typeof policy !== "object" || policy === null) throw new RsiUnknownEventPolicyError();
  const values: object = policy;
  const read = (key: string): unknown => Reflect.get(values, key);
  const keys = [...shape.strings, ...shape.arrays, ...(shape.numbers ?? [])];
  if (Object.keys(values).length !== keys.length || Object.keys(values).some((key) => !keys.includes(key))
    || shape.strings.some((key) => typeof read(key) !== "string")
    || shape.arrays.some((key) => { const value = read(key); return !Array.isArray(value) || value.some((item: unknown) => typeof item !== "string"); })
    || (shape.numbers ?? []).some((key) => { const value = read(key); return typeof value !== "number" || !Number.isSafeInteger(value) || value < 0; })) {
    throw new RsiUnknownEventPolicyError();
  }
}

function coordinator(policy: PermissionStallPolicy, b: Bindings): string {
  if (policy.excludedCoordinatorSuffixes.length === 0) return "0";
  return `EXISTS (SELECT 1 FROM nodes cn WHERE cn.id = events.node_id AND (${policy.excludedCoordinatorSuffixes.map((suffix) => `cn.agent_ref LIKE ${b.one(`%${suffix}`)}`).join(" OR ")}))`;
}
interface GroupSql { subject: string; universe: string; hit: string; cls: string }
function compactions(policy: CompactionPolicy, b: Bindings): GroupSql {
  const rawEvent = "json_extract(payload, '$.activity.rawEvent')";
  const subtype = "json_extract(payload, '$.activity.rawSubtype')";
  const pi = `(${rawEvent} = ${b.one(policy.piActiveEvent)} AND ${subtype} = ${b.one(policy.piCompactionSubtype)} AND json_extract(payload, '$.runtime') IN (${b.list(policy.piRuntimes)}))`;
  return { subject: "json_extract(payload, '$.sessionName')", universe: `(${rawEvent} = ${b.one(policy.sessionStartEvent)} OR ${pi})`,
    hit: `(${subtype} = ${b.one(policy.compactSubtype)} OR ${pi})`,
    cls: `CASE WHEN ${pi} THEN ${b.one(policy.piClass)} WHEN ${subtype} IN (${b.list(policy.knownSessionSubtypes)}) THEN ${subtype} ELSE ${b.one(policy.otherClass)} END` };
}
function permissionStalls(policy: PermissionStallPolicy, b: Bindings): GroupSql {
  const rawEvent = "json_extract(payload, '$.activity.rawEvent')";
  const subtype = "json_extract(payload, '$.activity.rawSubtype')";
  const state = "json_extract(payload, '$.activity.state')";
  const suffix = coordinator(policy, b);
  const excluded = policy.excludedRuntimes.length === 0 ? "1" : `COALESCE(json_extract(payload, '$.runtime'), '') NOT IN (${b.list(policy.excludedRuntimes)})`;
  const held = policy.heldCodes.length === 0 ? "0" : `COALESCE(${subtype}, '') IN (${b.list(policy.heldCodes)})`;
  const notification = b.one(policy.notificationEvent);
  const needsInput = b.one(policy.needsInputState);
  const answer = b.one(policy.answerEvent);
  const modal = b.one(policy.modalTool);
  const type = b.one(policy.eventType);
  const window = b.one(`+${policy.answerWindowSeconds} seconds`);
  const next = `COALESCE((SELECT CASE WHEN json_extract(nx.payload, '$.activity.rawEvent') = ${answer} THEN json_extract(nx.payload, '$.activity.rawSubtype') END
    FROM events nx WHERE nx.node_id = events.node_id AND nx.type = ${type} AND nx.seq > events.seq AND nx.created_at <= datetime(events.created_at, ${window})
    AND json_valid(nx.payload) AND (json_extract(nx.payload, '$.activity.rawEvent') = ${answer} OR json_extract(nx.payload, '$.activity.state') = ${needsInput})
    AND json_extract(nx.payload, '$.sessionName') IS json_extract(events.payload, '$.sessionName')
    AND json_extract(nx.payload, '$.activity.generation') IS json_extract(events.payload, '$.activity.generation') ORDER BY nx.seq LIMIT 1), '') = ${modal}`;
  return { subject: "json_extract(payload, '$.sessionName')", universe: `NOT ${suffix} AND ${excluded}`,
    hit: `${state} = ${needsInput} AND NOT (${rawEvent} IS ${notification} AND ${held}) AND NOT (${rawEvent} IS ${b.one(policy.permissionRequestEvent)} AND ${subtype} IS ${modal}) AND NOT (${rawEvent} IS ${notification} AND ${next})`,
    cls: `CASE WHEN ${state} IN (${b.list(policy.knownStates)}) THEN ${state} ELSE ${b.one(policy.otherClass)} END` };
}
function watchdogFailures(policy: WatchdogFailurePolicy, b: Bindings): GroupSql {
  const status = "json_extract(payload, '$.deliveryStatus')";
  return { subject: "json_extract(payload, '$.jobId')", universe: "1", hit: `${status} = ${b.one(policy.failureStatus)}`,
    cls: `CASE WHEN ${status} IN (${b.list(policy.knownStatuses)}) THEN ${status} ELSE ${b.one(policy.otherClass)} END` };
}

/** The connection is the same one the finding source wraps in its read snapshot. */
export class SqliteRsiEventFacts implements RsiEventFacts {
  constructor(private readonly connection: RsiReadOnlyConnection) {}
  sharesSnapshotWith(connection: object): boolean { return this.connection === connection; }
  groups(policy: RsiEventPolicy, since: string): RsiEventGroup[] {
    if (typeof policy !== "object" || policy === null) throw new RsiUnknownEventPolicyError();
    const b = new Bindings();
    let c: GroupSql;
    switch (policy.kind) {
      case "compactions": validatePolicy(policy, SHAPES.compactions); c = compactions(policy, b); break;
      case "permission-stalls": validatePolicy(policy, SHAPES["permission-stalls"]); c = permissionStalls(policy, b); break;
      case "watchdog-failures": validatePolicy(policy, SHAPES["watchdog-failures"]); c = watchdogFailures(policy, b); break;
      default: throw new RsiUnknownEventPolicyError();
    }
    const type = b.one(policy.eventType); const start = b.one(since);
    return this.connection.get().prepare(`SELECT coalesce(${c.subject}, '(unattributed)') AS k, ${c.cls} AS cls,
        CASE WHEN ${c.hit} THEN 1 ELSE 0 END AS hit, count(*) AS n,
        min(seq) AS first_seq, max(seq) AS last_seq, min(created_at) AS first_seen, max(created_at) AS last_seen,
        max(json_extract(payload, '$.rigId')) AS rig_id, max(json_extract(payload, '$.nodeId')) AS node_id
      FROM events WHERE type = ${type} AND created_at >= ${start} AND json_valid(payload) AND (${c.universe}) GROUP BY k, cls, hit`).all(b.values) as RsiEventGroup[];
  }
  unjudged(type: string, since: string): RsiUnjudgedEvents {
    return this.connection.get().prepare("SELECT count(*) AS n, min(seq) AS first_seq, max(seq) AS last_seq FROM events WHERE type = ? AND created_at >= ? AND NOT json_valid(payload)").get(type, since) as RsiUnjudgedEvents;
  }
  hookIdentities(since: string, policy: CompactionPolicy): number {
    if (typeof policy !== "object" || policy === null || policy.kind !== "compactions") throw new RsiUnknownEventPolicyError();
    validatePolicy(policy, SHAPES.compactions);
    return (this.connection.get().prepare("SELECT count(*) AS n FROM events WHERE type = ? AND json_valid(payload) AND json_extract(payload, '$.provenance') = ? AND created_at >= ?").get(policy.identityEventType, policy.identityProvenance, since) as { n: number }).n;
  }
  unreadableIdentities(since: string, policy: CompactionPolicy): number {
    if (typeof policy !== "object" || policy === null || policy.kind !== "compactions") throw new RsiUnknownEventPolicyError();
    validatePolicy(policy, SHAPES.compactions);
    return (this.connection.get().prepare("SELECT count(*) AS n FROM events WHERE type = ? AND created_at >= ? AND NOT json_valid(payload)").get(policy.identityEventType, since) as { n: number }).n;
  }
  exemptSeats(since: string, policy: PermissionStallPolicy): RsiExemptSeat[] {
    if (typeof policy !== "object" || policy === null || policy.kind !== "permission-stalls") throw new RsiUnknownEventPolicyError();
    validatePolicy(policy, SHAPES["permission-stalls"]);
    const b = new Bindings(); const suffix = coordinator(policy, b); const type = b.one(policy.eventType); const start = b.one(since); const state = b.one(policy.needsInputState);
    return this.connection.get().prepare(`SELECT json_extract(payload, '$.sessionName') AS seat, count(*) AS n FROM events
        WHERE type = ${type} AND created_at >= ${start} AND json_valid(payload) AND json_extract(payload, '$.activity.state') = ${state} AND ${suffix} GROUP BY seat`).all(b.values) as RsiExemptSeat[];
  }
  blindSeats(policy: PermissionStallPolicy): RsiBlindSeat[] {
    if (typeof policy !== "object" || policy === null || policy.kind !== "permission-stalls") throw new RsiUnknownEventPolicyError();
    validatePolicy(policy, SHAPES["permission-stalls"]);
    if (policy.excludedRuntimes.length === 0) return [];
    return this.connection.get().prepare(`SELECT s.session_name AS name FROM nodes n JOIN rigs r ON r.id = n.rig_id
        JOIN sessions s ON s.node_id = n.id AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.created_at DESC, s2.id DESC LIMIT 1)
        WHERE r.archived_at IS NULL AND n.runtime IN (${policy.excludedRuntimes.map(() => "?").join(", ")}) ORDER BY s.session_name`).all(...policy.excludedRuntimes) as RsiBlindSeat[];
  }
}

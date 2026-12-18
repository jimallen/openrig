import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { SqliteStreamItems } from "../src/adapters/sqlite-stream-items.js";
// workspaces-pocg.9 U5: the SQLite adapters of the classification ports, over real SQLite. Pinned here: what the decider methods read inside their transaction (the
// facts), that a refusal writes nothing, that a decision is applied all or nothing (and a throwing decide rolls back), the SQL guards of each write
// (only an active lease expires or is reclaimed; the exhausted COALESCE; the unique active lease), eligible's anti-join and paging, and the occupant reads.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { StreamStore } from "../src/domain/stream-store.js";
import { SqliteClassifierLeases } from "../src/adapters/sqlite-classifier-leases.js";
import { SqliteClassificationAttempts } from "../src/adapters/sqlite-classification-attempts.js";
import { SqliteProjectClassifications } from "../src/adapters/sqlite-project-classifications.js";
import { SqliteClassifierOccupants } from "../src/adapters/sqlite-classifier-occupants.js";
import type { BeginFacts, FinishFacts, NewClassificationAttempt, RecordFacts } from "../src/domain/classification-ports.js";
import type { ProjectClassification } from "../src/domain/project-classifier.js";
import type { RigEvent } from "../src/domain/rig-event-types.js";
import { mintEvidenceEpoch, parseInstant, storedTimeOf, type Instant } from "../src/domain/time-values.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";

const AT = parseInstant("2026-11-23T10:00:00.000Z");
const ID = { streamItemId: "item-1", classifierVersion: "c1", taxonomyVersion: "t1", evidenceEpoch: mintEvidenceEpoch("0") };

const acquired = (leaseId: string, session: string): RigEvent => ({ type: "classifier.lease_acquired", leaseId, classifierSession: session, acquiredAt: AT, expiresAt: "2026-11-23T10:15:00.000Z" });
const lease = (leaseId: string, session: string, acquiredAt: Instant = AT) => ({ leaseId, classifierSession: session, acquiredAt, expiresAt: parseInstant("2026-11-23T10:15:00.000Z") });

const classification = (over: Partial<ProjectClassification> = {}): ProjectClassification => ({
  projectId: "proj-1", streamItemId: "item-1", classificationType: "idea", classificationUrgency: null, classificationMaturity: null, classificationConfidence: null,
  classificationDestination: "planning@rig", action: null, area: null, scopeRef: null, duplicateOfStreamItemId: null, needsHuman: null, leaseId: "L1",
  classifierVersion: "c1", taxonomyVersion: "t1", candidateSetVersion: null, classifierSession: "c@rig", tsProjected: AT, identityProvenance: null, ...over,
});

describe("classification adapters (real SQLite)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let leases: SqliteClassifierLeases;
  let attempts: SqliteClassificationAttempts;
  let classifications: SqliteProjectClassifications;
  let stream: StreamStore;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    bus = new EventBus(new SqliteRigEventLog(db));
    leases = new SqliteClassifierLeases(db, bus);
    attempts = new SqliteClassificationAttempts(db, leases);
    classifications = new SqliteProjectClassifications(db, bus, leases, attempts);
    stream = new StreamStore(new SqliteStreamItems(db, bus, nodeMonotonicClock), bus);
  });
  afterEach(() => db.close());

  const seedItem = (id: string, at?: string): void => { stream.emit({ streamItemId: id, sourceSession: "src@rig", body: `body ${id}`, ...(at ? { tsEmitted: at } : {}) }); };
  const eventTypes = (): string[] => (db.prepare("SELECT type FROM events ORDER BY seq").all() as { type: string }[]).map((r) => r.type);
  const insertDecision = (over: Partial<NewClassificationAttempt> = {}): { kind: "insert"; attempt: NewClassificationAttempt } => ({
    kind: "insert",
    attempt: { attemptId: "A1", ...ID, executionId: "E1", leaseId: "L1", classifierSession: "c@rig", at: AT, ...over },
  });
  const beginInsert = (over: Partial<NewClassificationAttempt> = {}) => attempts.begin({ ...ID, ...(over.streamItemId ? { streamItemId: over.streamItemId } : {}) }, () => insertDecision(over));

  describe("ClassifierLeases", () => {
    it("issue stores an ACTIVE lease (last heartbeat = acquired) with its event, atomically; a second active lease violates the singleton and leaves no event behind", () => {
      const persisted = leases.issue(lease("L1", "c@rig"), acquired("L1", "c@rig"));
      expect(persisted.type).toBe("classifier.lease_acquired");
      expect(leases.findActive()).toMatchObject({ leaseId: "L1", state: "active", lastHeartbeat: storedTimeOf(AT), reclaimedBySession: null, reclaimReason: null });
      expect(() => leases.issue(lease("L2", "d@rig"), acquired("L2", "d@rig"))).toThrow();
      expect(leases.findById("L2")).toBeNull();
      expect(eventTypes()).toEqual(["classifier.lease_acquired"]);
    });

    it("replaceExpired expires the old lease and issues the new one with both events in one transaction", () => {
      leases.issue(lease("L1", "c@rig"), acquired("L1", "c@rig"));
      const events = leases.replaceExpired("L1", { type: "classifier.lease_expired", leaseId: "L1", classifierSession: "c@rig", expiredAt: AT }, lease("L2", "c@rig"), acquired("L2", "c@rig"));
      expect(events.map((e) => e.type)).toEqual(["classifier.lease_expired", "classifier.lease_acquired"]);
      expect(leases.findById("L1")?.state).toBe("expired");
      expect(leases.findActive()?.leaseId).toBe("L2");
    });

    it("expire and reclaim touch only an ACTIVE lease, and reclaim records who and why", () => {
      leases.issue(lease("L1", "c@rig"), acquired("L1", "c@rig"));
      leases.reclaim("L1", "op@rig", "stuck", { type: "classifier.reclaimed", leaseId: "L1", previousClassifierSession: "c@rig", reclaimedBySession: "op@rig", reason: "stuck", reclaimedAt: AT });
      expect(leases.findById("L1")).toMatchObject({ state: "reclaimed", reclaimedBySession: "op@rig", reclaimReason: "stuck" });
      leases.expire("L1", [{ type: "classifier.lease_expired", leaseId: "L1", classifierSession: "c@rig", expiredAt: AT }]);
      expect(leases.findById("L1")?.state).toBe("reclaimed");
      leases.reclaim("L1", "other@rig", "again", { type: "classifier.reclaimed", leaseId: "L1", previousClassifierSession: "c@rig", reclaimedBySession: "other@rig", reason: "again", reclaimedAt: AT });
      expect(leases.findById("L1")).toMatchObject({ reclaimedBySession: "op@rig", reclaimReason: "stuck" });
    });

    it("extend slides the heartbeat and expiry; list is newest-acquired first, filtered by session and limited", () => {
      leases.issue(lease("L1", "a@rig", parseInstant("2026-11-23T09:00:00.000Z")), acquired("L1", "a@rig"));
      leases.expire("L1", []);
      leases.issue(lease("L2", "b@rig", parseInstant("2026-11-23T09:30:00.000Z")), acquired("L2", "b@rig"));
      leases.expire("L2", []);
      leases.issue(lease("L3", "a@rig", parseInstant("2026-11-23T10:00:00.000Z")), acquired("L3", "a@rig"));
      leases.extend("L3", parseInstant("2026-11-23T10:05:00.000Z"), parseInstant("2026-11-23T10:20:00.000Z"));
      expect(leases.findById("L3")).toMatchObject({ lastHeartbeat: storedTimeOf("2026-11-23T10:05:00.000Z"), expiresAt: storedTimeOf("2026-11-23T10:20:00.000Z") });
      expect(leases.list({ limit: 10 }).map((l) => l.leaseId)).toEqual(["L3", "L2", "L1"]);
      expect(leases.list({ classifierSession: "a@rig", limit: 10 }).map((l) => l.leaseId)).toEqual(["L3", "L1"]);
      expect(leases.list({ limit: 2 }).map((l) => l.leaseId)).toEqual(["L3", "L2"]);
    });
  });

  describe("ClassificationAttempts", () => {
    it("begin hands decide the facts read inside its transaction: the active lease, the stream item, the classification, the attempt", () => {
      let seen: BeginFacts | null = null;
      attempts.begin(ID, (facts) => { seen = facts; return { kind: "refuse", error: new Error("stop") }; });
      expect(seen).toEqual({ activeLease: null, streamItemExists: false, classifiedProjectId: null, existing: null });
      leases.issue(lease("L1", "c@rig"), acquired("L1", "c@rig"));
      seedItem("item-1");
      classifications.record({ streamItemId: "item-1" }, () => ({ kind: "insert", classification: classification(), settleAttempt: null, event: { type: "project.classified", projectId: "proj-1", streamItemId: "item-1", classifierSession: "c@rig", classificationType: "idea", classificationDestination: null } }));
      attempts.begin(ID, (facts) => { seen = facts; return { kind: "refuse", error: new Error("stop") }; });
      expect(seen).toMatchObject({ activeLease: { leaseId: "L1" }, streamItemExists: true, classifiedProjectId: "proj-1", existing: null });
    });

    it("a refusal returns the error and writes nothing; a throwing decide rolls back and propagates", () => {
      seedItem("item-1");
      const error = new Error("refused");
      expect(attempts.begin(ID, () => ({ kind: "refuse", error }))).toEqual({ kind: "refused", error });
      expect(() => attempts.begin(ID, () => { throw new Error("decide blew up"); })).toThrow("decide blew up");
      expect((db.prepare("SELECT COUNT(*) c FROM classification_attempts").get() as { c: number }).c).toBe(0);
    });

    it("insert stores an in-flight attempt, count 1; reissue is count + 1 with the new execution and lease and the retry cleared", () => {
      seedItem("item-1");
      const first = beginInsert();
      expect(first).toMatchObject({ kind: "started", attempt: { attemptId: "A1", status: "in_flight", attemptCount: 1, executionId: "E1", leaseId: "L1", retryAfter: null, reason: null, createdAt: storedTimeOf(AT), updatedAt: storedTimeOf(AT) } });
      const again = attempts.begin(ID, (facts) => {
        expect(facts.existing).toMatchObject({ attemptId: "A1", attemptCount: 1 });
        return { kind: "reissue", attemptId: "A1", executionId: "E2", leaseId: "L2", classifierSession: "d@rig", at: parseInstant("2026-11-23T10:30:00.000Z") };
      });
      expect(again).toMatchObject({ kind: "started", attempt: { attemptCount: 2, executionId: "E2", leaseId: "L2", classifierSession: "d@rig", updatedAt: storedTimeOf("2026-11-23T10:30:00.000Z"), status: "in_flight" } });
    });

    it("exhaust is terminal, clears the retry and keeps an existing reason (COALESCE), else records the given one", () => {
      seedItem("item-1");
      seedItem("item-2");
      beginInsert();
      beginInsert({ streamItemId: "item-2", attemptId: "A2", executionId: "E9" });
      attempts.finish("A1", () => ({ kind: "set", status: "error", reason: "kept", retryAfter: "2099-01-01T00:00:00.000Z", at: AT }));
      expect(attempts.begin(ID, () => ({ kind: "exhaust", attemptId: "A1", at: parseInstant("2026-11-23T11:00:00.000Z"), reasonIfNone: "fallback" }))).toEqual({ kind: "exhausted", attemptId: "A1" });
      expect(attempts.getById("A1")).toMatchObject({ status: "exhausted", retryAfter: null, reason: "kept", updatedAt: storedTimeOf("2026-11-23T11:00:00.000Z") });
      attempts.begin({ ...ID, streamItemId: "item-2" }, () => ({ kind: "exhaust", attemptId: "A2", at: AT, reasonIfNone: "fallback" }));
      expect(attempts.getById("A2")).toMatchObject({ status: "exhausted", reason: "fallback" });
    });

    it("finish hands decide the lease and the attempt, applies a set decision, and a refusal changes nothing", () => {
      seedItem("item-1");
      leases.issue(lease("L1", "c@rig"), acquired("L1", "c@rig"));
      beginInsert();
      let seen: FinishFacts | null = null;
      const refused = attempts.finish("A1", (facts) => { seen = facts; return { kind: "refuse", error: new Error("no") }; });
      expect(refused.kind).toBe("refused");
      expect(seen).toMatchObject({ activeLease: { leaseId: "L1" }, attempt: { attemptId: "A1", status: "in_flight" } });
      expect(attempts.getById("A1")?.status).toBe("in_flight");
      const done = attempts.finish("A1", () => ({ kind: "set", status: "abstained", reason: "below threshold", retryAfter: null, at: parseInstant("2026-11-23T10:45:00.000Z") }));
      expect(done).toMatchObject({ kind: "finished", attempt: { status: "abstained", reason: "below threshold", retryAfter: null, updatedAt: storedTimeOf("2026-11-23T10:45:00.000Z") } });
      attempts.finish("missing", (facts) => { expect(facts.attempt).toBeNull(); return { kind: "refuse", error: new Error("x") }; });
    });

    it("eligible: stream order, excluding classified, archived, fresh in-flight and not-yet-due errors; paged within one pass; an unknown cursor is reported", () => {
      for (const [id, at] of [["i1", "2026-11-23T08:00:00.000Z"], ["i2", "2026-11-23T08:01:00.000Z"], ["i3", "2026-11-23T08:02:00.000Z"], ["i4", "2026-11-23T08:03:00.000Z"], ["i5", "2026-11-23T08:04:00.000Z"], ["i6", "2026-11-23T08:05:00.000Z"]] as const) seedItem(id, at);
      const q = { classifierVersion: "c1", taxonomyVersion: "t1", evidenceEpoch: mintEvidenceEpoch("0"), nowIso: parseInstant("2026-11-23T12:00:00.000Z"), inFlightCutoffIso: parseInstant("2026-11-23T11:45:00.000Z"), limit: 10 };
      const attemptFor = (item: string, n: number) => attempts.begin({ ...ID, streamItemId: item }, () => ({ kind: "insert", attempt: { attemptId: `A${String(n)}`, ...ID, streamItemId: item, executionId: `E${String(n)}`, leaseId: "L1", classifierSession: "c@rig", at: parseInstant(n === 4 ? "2026-11-23T11:00:00.000Z" : "2026-11-23T11:55:00.000Z") } }));
      attemptFor("i2", 2);                                   // in flight, fresh: not eligible
      attemptFor("i3", 3);                                   // error, not due: not eligible
      attempts.finish("A3", () => ({ kind: "set", status: "error", reason: "r", retryAfter: "2026-11-23T13:00:00.000Z", at: AT }));
      attemptFor("i4", 4);                                   // in flight, stale (updated before the cutoff): eligible
      attemptFor("i5", 5);                                   // error, due: eligible
      attempts.finish("A5", () => ({ kind: "set", status: "error", reason: "r", retryAfter: "2026-11-23T11:00:00.000Z", at: AT }));
      db.prepare("UPDATE stream_items SET archived_at = ? WHERE stream_item_id = 'i6'").run(AT);
      classifications.record({ streamItemId: "i1" }, () => ({ kind: "insert", classification: classification({ streamItemId: "i1", projectId: "p-i1" }), settleAttempt: null, event: { type: "project.classified", projectId: "p-i1", streamItemId: "i1", classifierSession: "c@rig", classificationType: null, classificationDestination: null } }));
      const all = attempts.eligible(q);
      expect("kind" in all).toBe(false);
      if (!("kind" in all)) expect(all.items.map((i) => i.streamItemId)).toEqual(["i4", "i5"]);
      const first = attempts.eligible({ ...q, limit: 1 });
      expect("kind" in first ? [] : first.items).toMatchObject([{ streamItemId: "i4", sourceSession: "src@rig" }]);
      expect("kind" in first ? null : typeof first.nextAfterSortKey).toBe("string");
      if (!("kind" in first) && first.nextAfterSortKey) {
        const next = attempts.eligible({ ...q, limit: 1, afterSortKey: first.nextAfterSortKey });
        expect("kind" in next ? [] : next.items.map((i) => i.streamItemId)).toEqual(["i5"]);
      }
      expect(attempts.eligible({ ...q, afterSortKey: "no-such-key" })).toEqual({ kind: "unknown_cursor" });
      const otherEpoch = attempts.eligible({ ...q, evidenceEpoch: mintEvidenceEpoch("1") });
      expect("kind" in otherEpoch ? [] : otherEpoch.items.map((i) => i.streamItemId)).toContain("i2");
    });
  });

  describe("ProjectClassifications", () => {
    const projectEvent = (projectId: string, streamItemId: string): RigEvent => ({ type: "project.classified", projectId, streamItemId, classifierSession: "c@rig", classificationType: "idea", classificationDestination: null });

    it("record hands decide the facts: lease, stream item, duplicate-of, existing classification, attempt", () => {
      seedItem("item-1");
      seedItem("item-2");
      leases.issue(lease("L1", "c@rig"), acquired("L1", "c@rig"));
      beginInsert();
      let seen: RecordFacts | null = null;
      classifications.record({ streamItemId: "item-1", duplicateOfStreamItemId: "item-2", attemptId: "A1" }, (facts) => { seen = facts; return { kind: "refuse", error: new Error("x") }; });
      expect(seen).toMatchObject({ activeLease: { leaseId: "L1" }, streamItemExists: true, duplicateOfExists: true, existing: null, attempt: { attemptId: "A1" } });
      classifications.record({ streamItemId: "ghost", duplicateOfStreamItemId: "ghost-2" }, (facts) => { seen = facts; return { kind: "refuse", error: new Error("x") }; });
      expect(seen).toMatchObject({ streamItemExists: false, duplicateOfExists: false, attempt: null });
      classifications.record({ streamItemId: "item-1", duplicateOfStreamItemId: "ghost-2" }, (facts) => { seen = facts; return { kind: "refuse", error: new Error("x") }; });
      expect(seen).toMatchObject({ streamItemExists: true, duplicateOfExists: false });
      classifications.record({ streamItemId: "item-1" }, (facts) => { seen = facts; return { kind: "refuse", error: new Error("x") }; });
      expect(seen).toMatchObject({ duplicateOfExists: null, attempt: null, existing: null });
      classifications.record({ streamItemId: "item-1" }, () => ({ kind: "insert", classification: classification({ projectId: "proj-7" }), settleAttempt: null, event: { type: "project.classified", projectId: "proj-7", streamItemId: "item-1", classifierSession: "c@rig", classificationType: "idea", classificationDestination: null } }));
      classifications.record({ streamItemId: "item-1" }, (facts) => { seen = facts; return { kind: "refuse", error: new Error("x") }; });
      expect(seen).toMatchObject({ existing: { projectId: "proj-7", streamItemId: "item-1" } });
    });

    it("an insert decision stores the row, settles the attempt to written, and persists the event, all together; the row reads back as the domain record", () => {
      seedItem("item-1");
      beginInsert();
      const row = classification({ needsHuman: true, area: "a1", scopeRef: "s1", candidateSetVersion: "cs1", identityProvenance: "transport:v1" });
      const out = classifications.record({ streamItemId: "item-1", attemptId: "A1" }, () => ({ kind: "insert", classification: row, settleAttempt: { attemptId: "A1", at: parseInstant("2026-11-23T10:50:00.000Z") }, event: projectEvent("proj-1", "item-1") }));
      expect(out).toMatchObject({ kind: "recorded", classification: row, event: { type: "project.classified" } });
      expect(attempts.getById("A1")).toMatchObject({ status: "written", retryAfter: null, updatedAt: storedTimeOf("2026-11-23T10:50:00.000Z") });
      expect(eventTypes()).toContain("project.classified");
      expect(classifications.getByStreamItemId("item-1")).toEqual(row);
      expect(classifications.getById("proj-1")).toEqual(row);
    });

    it("a refusal, and a throwing decide, write nothing: no row, the attempt untouched, no event", () => {
      seedItem("item-1");
      beginInsert();
      const eventsBefore = eventTypes().length;
      expect(classifications.record({ streamItemId: "item-1", attemptId: "A1" }, () => ({ kind: "refuse", error: new Error("no") })).kind).toBe("refused");
      expect(() => classifications.record({ streamItemId: "item-1", attemptId: "A1" }, () => { throw new Error("blew up"); })).toThrow("blew up");
      expect(classifications.getByStreamItemId("item-1")).toBeNull();
      expect(attempts.getById("A1")?.status).toBe("in_flight");
      expect(eventTypes()).toHaveLength(eventsBefore);
    });

    it("a second row for the same stream item fails the UNIQUE guard and takes the settled attempt and the event with it (all or nothing)", () => {
      seedItem("item-1");
      beginInsert();
      const apply = (id: string) => () => ({ kind: "insert" as const, classification: classification({ projectId: id }), settleAttempt: { attemptId: "A1", at: AT }, event: projectEvent(id, "item-1") });
      classifications.record({ streamItemId: "item-1" }, apply("proj-1"));
      attempts.finish("A1", () => ({ kind: "set", status: "error", reason: "reopened", retryAfter: null, at: AT }));
      const eventsBefore = eventTypes().length;
      expect(() => classifications.record({ streamItemId: "item-1" }, apply("proj-2"))).toThrow();
      expect(attempts.getById("A1")?.status).toBe("error");
      expect(eventTypes()).toHaveLength(eventsBefore);
    });

    it("list filters by session, destination, area, scope and needs-human (true / false / unknown), newest projected first, and limits", () => {
      for (const id of ["i1", "i2", "i3", "i4"]) seedItem(id);
      const put = (n: number, over: Partial<ProjectClassification>) => classifications.record({ streamItemId: `i${String(n)}` }, () => ({ kind: "insert", classification: classification({ projectId: `p${String(n)}`, streamItemId: `i${String(n)}`, tsProjected: `2026-11-23T10:0${String(n)}:00.000Z`, ...over }), settleAttempt: null, event: projectEvent(`p${String(n)}`, `i${String(n)}`) }));
      put(1, { needsHuman: true, area: "x", classifierSession: "a@rig", classificationDestination: "d1" });
      put(2, { needsHuman: false, area: "y", classifierSession: "b@rig", classificationDestination: "d2", scopeRef: "s9" });
      put(3, { needsHuman: null, area: "x", classifierSession: "a@rig", classificationDestination: "d2" });
      put(4, {});
      const ids = (opts: Parameters<typeof classifications.list>[0]) => classifications.list(opts).map((p) => p.projectId);
      expect(ids({ limit: 10 })).toEqual(["p4", "p3", "p2", "p1"]);
      expect(ids({ limit: 2 })).toEqual(["p4", "p3"]);
      expect(ids({ limit: 10, classifierSession: "a@rig" })).toEqual(["p3", "p1"]);
      expect(ids({ limit: 10, classificationDestination: "d2" })).toEqual(["p3", "p2"]);
      expect(ids({ limit: 10, area: "x" })).toEqual(["p3", "p1"]);
      expect(ids({ limit: 10, scopeRef: "s9" })).toEqual(["p2"]);
      expect(ids({ limit: 10, needsHuman: "true" })).toEqual(["p1"]);
      expect(ids({ limit: 10, needsHuman: "false" })).toEqual(["p2"]);
      expect(ids({ limit: 10, needsHuman: "unknown" })).toEqual(["p4", "p3"]);
    });
  });

  describe("ClassifierOccupants", () => {
    const seedSeat = (nodeId: string, session: string, generations: string[], sessionStatus = "running", rigId = "rig-1") => {
      db.prepare("INSERT OR IGNORE INTO rigs (id, name, created_at, updated_at) VALUES (?,?,datetime('now'),datetime('now'))").run(rigId, rigId);
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?,?,?)").run(nodeId, rigId, `pod.${nodeId}`);
      db.prepare("INSERT INTO bindings (id, node_id, tmux_session) VALUES (?,?,?)").run(`b-${nodeId}`, nodeId, session);
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?,?,?,?)").run(`s-${nodeId}`, nodeId, session, sessionStatus);
      generations.forEach((g, i) => db.prepare("INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind) VALUES (?,?,?,?,'agent')").run(`o-${nodeId}-${String(i)}`, nodeId, i + 1, g));
    };

    it("candidatesFor answers the running session's occupant with the NEWEST generation, and nothing for a stopped or unknown session", () => {
      const occupants = new SqliteClassifierOccupants(db);
      seedSeat("n1", "seat@rig", ["old", "current"]);
      seedSeat("n2", "idle@rig", ["g"], "exited");
      expect(occupants.candidatesFor("seat@rig")).toEqual([{ nodeId: "n1", rigId: "rig-1", session: "seat@rig", generation: "current" }]);
      expect(occupants.candidatesFor("idle@rig")).toEqual([]);
      expect(occupants.candidatesFor("invented@rig")).toEqual([]);
    });

    it("rosterSessions lists a rig's bound session names sorted, only that rig's, limited", () => {
      const occupants = new SqliteClassifierOccupants(db);
      seedSeat("n1", "b@rig", ["g1"]);
      seedSeat("n2", "a@rig", ["g2"]);
      seedSeat("n3", "z@other", ["g3"], "running", "rig-2");
      expect(occupants.rosterSessions("rig-1", 10)).toEqual(["a@rig", "b@rig"]);
      expect(occupants.rosterSessions("rig-1", 1)).toEqual(["a@rig"]);
      expect(occupants.rosterSessions("rig-2", 10)).toEqual(["z@other"]);
      expect(occupants.rosterSessions("none", 10)).toEqual([]);
    });
  });

  describe("S26 (workspaces-pocg.9, U5): appendEventInTransaction boundary & SQLite rollback pins", () => {
    const collectTokens = (relPath: string): Set<string> => {
      const full = fileURLToPath(new URL(`../src/${relPath}`, import.meta.url));
      const sf = ts.createSourceFile(full, readFileSync(full, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const tokens: Set<string> = new Set();
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) || ts.isStringLiteral(node)) tokens.add(node.text);
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return tokens;
    };

    it("AST boundary: U5 classification adapters hold zero persistWithinTransaction identifiers and use appendEventInTransaction", () => {
      for (const relPath of [
        "adapters/sqlite-classifier-leases.ts",
        "adapters/sqlite-project-classifications.ts",
      ]) {
        const tokens = collectTokens(relPath);
        expect(tokens.has("persistWithinTransaction"), relPath).toBe(false);
        expect(tokens.has("appendEventInTransaction"), relPath).toBe(true);
      }
    });

    it("SQLite rollback: SqliteClassifierLeases rolls back lease writes byte-identically when event insert aborts across issue, replaceExpired, expire, and reclaim", () => {
      db.exec(`
        CREATE TRIGGER fail_lease_event_insert
        BEFORE INSERT ON events
        WHEN NEW.type LIKE 'classifier.%'
        BEGIN
          SELECT RAISE(ABORT, 'injected lease event failure');
        END;
      `);

      const beforeIssue = Buffer.from(db.serialize());
      expect(() => leases.issue(lease("L-rb", "c@rig"), acquired("L-rb", "c@rig"))).toThrow("injected lease event failure");
      expect(Buffer.from(db.serialize()).equals(beforeIssue)).toBe(true);

      db.exec("DROP TRIGGER fail_lease_event_insert;");
      leases.issue(lease("L1", "c@rig"), acquired("L1", "c@rig"));

      db.exec(`
        CREATE TRIGGER fail_lease_event_insert
        BEFORE INSERT ON events
        WHEN NEW.type LIKE 'classifier.%'
        BEGIN
          SELECT RAISE(ABORT, 'injected lease event failure');
        END;
      `);

      const beforeReplace = Buffer.from(db.serialize());
      expect(() =>
        leases.replaceExpired(
          "L1",
          { type: "classifier.lease_expired", leaseId: "L1", classifierSession: "c@rig", expiredAt: AT },
          lease("L2", "c@rig"),
          acquired("L2", "c@rig"),
        ),
      ).toThrow("injected lease event failure");
      expect(Buffer.from(db.serialize()).equals(beforeReplace)).toBe(true);

      expect(() =>
        leases.expire("L1", [{ type: "classifier.lease_expired", leaseId: "L1", classifierSession: "c@rig", expiredAt: AT }]),
      ).toThrow("injected lease event failure");
      expect(Buffer.from(db.serialize()).equals(beforeReplace)).toBe(true);

      expect(() =>
        leases.reclaim("L1", "ops@rig", "stale", {
          type: "classifier.reclaimed",
          leaseId: "L1",
          previousClassifierSession: "c@rig",
          reclaimedBySession: "ops@rig",
          reason: "stale",
          reclaimedAt: AT,
        }),
      ).toThrow("injected lease event failure");
      expect(Buffer.from(db.serialize()).equals(beforeReplace)).toBe(true);
    });

    it("SQLite rollback: SqliteProjectClassifications.record rolls back row + settled attempt byte-identically when project.classified event insert aborts", () => {
      seedItem("item-rb");
      beginInsert({ streamItemId: "item-rb" });
      db.exec(`
        CREATE TRIGGER fail_project_event_insert
        BEFORE INSERT ON events
        WHEN NEW.type = 'project.classified'
        BEGIN
          SELECT RAISE(ABORT, 'injected project event failure');
        END;
      `);

      const beforeBytes = Buffer.from(db.serialize());
      expect(() =>
        classifications.record({ streamItemId: "item-rb", attemptId: "A1" }, () => ({
          kind: "insert",
          classification: classification({ projectId: "proj-rb", streamItemId: "item-rb" }),
          settleAttempt: { attemptId: "A1", at: AT },
          event: {
            type: "project.classified",
            projectId: "proj-rb",
            streamItemId: "item-rb",
            classifierSession: "c@rig",
            classificationType: "idea",
            classificationDestination: null,
          },
        })),
      ).toThrow("injected project event failure");
      expect(Buffer.from(db.serialize()).equals(beforeBytes)).toBe(true);
      expect(classifications.getById("proj-rb")).toBeNull();
      expect(attempts.getById("A1")?.status).toBe("in_flight");
    });
  });
});

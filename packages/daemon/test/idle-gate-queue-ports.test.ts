import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { composeIdleGateQitemPolicy } from "../src/adapters/sqlite-policy-composition.js";
import { bindSqliteConnection } from "../src/adapters/sqlite-connection-identity.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { nodeId } from "../src/domain/node-id.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import type { PolicyJob } from "../src/domain/policies/types.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() { const db = createDb(); opened.push(db); return { db, items: new SqliteQueueItems(db), transitions: new SqliteQueueTransitions(db) }; }
function queueSchema(db: ReturnType<typeof createDb>) { db.exec("CREATE TABLE queue_items (qitem_id TEXT, destination_session TEXT, state TEXT, tags TEXT, tier TEXT, ts_created TEXT, blocked_on TEXT, claimed_at TEXT)"); }
function transitionSchema(db: ReturnType<typeof createDb>) { db.exec("CREATE TABLE queue_transitions (transition_id INTEGER, qitem_id TEXT, transition_note TEXT)"); }
const job: PolicyJob = { jobId: "job", policy: "idle-gate-qitem", target: { session: "seat@rig" }, intervalSeconds: 30, activeWakeIntervalSeconds: 300, scanIntervalSeconds: null, context: {}, lastEvaluationAt: null, lastFireAt: null, lastEvaluationMatchesLastFire: true, registeredBySession: "ops@rig", registeredAt: null, watchedFilePath: null, thresholdBytes: null, requiresJobId: null, lastFiredGeneration: null, occupantGeneration: null, currentGenerationTranscriptPending: false, requiredReceiptSatisfied: false, requiredReceiptDeferred: false };
const idle = { seatNodeId: nodeId("node"), activity: "idle-at-prompt" as const, needsInput: { count: 0, reason: null }, needsInputEvidence: null, decidedBy: "lifecycle-hooks" as const, seq: 1, changedAt: "2026-01-01T00:00:00Z", rungs: [], lastSwap: null };
const watchdog = (db: ReturnType<typeof createDb>) => {
  const fake = { conditionReceiptOf: () => null };
  bindSqliteConnection(fake, db);
  return fake;
};
describe("idle gate Queue ports", () => {
  it("returns pending and blocked destination candidates in instant and ID order", () => {
    const { db, items } = fixture(); queueSchema(db);
    db.exec(`INSERT INTO queue_items VALUES ('z','seat@rig','pending','["gate:guard"]',NULL,'2026-01-01T10:00:00Z',NULL,NULL),
      ('a','seat@rig','blocked',NULL,'human-gate','2026-01-01 10:00:00',NULL,NULL),('bad','seat@rig','pending',NULL,NULL,'bad',NULL,NULL),
      ('done','seat@rig','done','["gate:guard"]',NULL,'2025-01-01',NULL,NULL),('other','seat@other','pending','["gate:guard"]',NULL,'2025-01-01',NULL,NULL);`);
    expect(items.idleGateCandidates("seat@rig")).toEqual([{ qitemId: "bad", tags: null, tier: null }, { qitemId: "a", tags: null, tier: "human-gate" }, { qitemId: "z", tags: '["gate:guard"]', tier: null }]);
  });
  it("returns item and blocker material state with empty fallbacks", () => {
    const { db, items } = fixture(); queueSchema(db);
    db.exec("INSERT INTO queue_items VALUES ('q','seat','blocked',NULL,NULL,'t','b','claimed'),('b','seat','done',NULL,NULL,'t',NULL,NULL),('n','seat','pending',NULL,NULL,'t',NULL,NULL)");
    expect(items.idleGateItemFacts(qitemId("q"))).toEqual({ state: "blocked", blockedOn: "b", claimedAt: storedTimeOf("claimed"), blockerState: "done" });
    expect(items.idleGateItemFacts(qitemId("n"))).toEqual({ state: "pending", blockedOn: "", claimedAt: storedTimeOf(""), blockerState: "" });
    expect(items.idleGateItemFacts(qitemId("missing"))).toBeNull();
  });
  it("returns the latest substantive marker, excluding prefixes with SQLite LIKE behavior", () => {
    const { db, transitions } = fixture(); transitionSchema(db);
    db.exec("INSERT INTO queue_transitions VALUES (1,'q',NULL),(2,'q','normal'),(3,'q','WAKE-ATTEMPT: one'),(4,'q','idle-gate: wake'),(5,'other','normal')");
    expect(transitions.idleGateSubstantiveMarker(qitemId("q"), ["wake-attempt:", "idle-gate:"])).toBe(2);
    expect(transitions.idleGateSubstantiveMarker(qitemId("missing"), ["wake-attempt:"])).toBe(0);
    expect(transitions.idleGateSubstantiveMarker(qitemId("q"), [])).toBe(4);
  });
  it("propagates absent, malformed, dropped and newly malformed Queue stores", () => {
    const { db, items, transitions } = fixture();
    expect(() => items.idleGateCandidates("seat@rig")).toThrow(); expect(() => items.idleGateItemFacts(qitemId("q"))).toThrow();
    expect(() => transitions.idleGateSubstantiveMarker(qitemId("q"), ["wake:"])).toThrow();
    db.exec("CREATE TABLE queue_items (broken TEXT); CREATE TABLE queue_transitions (broken TEXT)");
    expect(() => items.idleGateCandidates("seat@rig")).toThrow(); expect(() => items.idleGateItemFacts(qitemId("q"))).toThrow();
    expect(() => transitions.idleGateSubstantiveMarker(qitemId("q"), ["wake:"])).toThrow();
  });
  it("uses injected candidate, item and transition facts for the fingerprint and propagates errors", async () => {
    const { db, items, transitions } = fixture();
    const candidates = vi.spyOn(items, "idleGateCandidates").mockReturnValue([{ qitemId: qitemId("q"), tags: '["gate:guard"]', tier: null }]);
    const item = vi.spyOn(items, "idleGateItemFacts").mockReturnValue({ state: "blocked", blockedOn: "b", blockerState: "done", claimedAt: storedTimeOf("claim") });
    const marker = vi.spyOn(transitions, "idleGateSubstantiveMarker").mockImplementation(id => id === "b" ? 8 : 5);
    const policy = composeIdleGateQitemPolicy({ db, queueItems: items, queueTransitions: transitions, watchdogJobs: watchdog(db), seatActivity: { getSeatStateBySession: () => idle } });
    const out = await policy.evaluate(job); expect(out.action).toBe("send");
    if (out.action !== "send") throw new Error("expected send");
    expect(out.conditionReceipt).toBe(createHash("sha256").update("q|blocked|b|done|8|claim|5").digest("hex").slice(0, 32));
    expect(candidates).toHaveBeenCalledWith("seat@rig"); expect(item).toHaveBeenCalledWith("q"); expect(marker).toHaveBeenCalledTimes(2);
    candidates.mockImplementation(() => { throw new Error("candidate failure"); }); await expect(policy.evaluate(job)).rejects.toThrow("candidate failure");
    candidates.mockReturnValue([{ qitemId: qitemId("q"), tags: '["gate:guard"]', tier: null }]); item.mockImplementation(() => { throw new Error("item failure"); }); await expect(policy.evaluate(job)).rejects.toThrow("item failure");
    item.mockReturnValue({ state: "blocked", blockedOn: "b", blockerState: "done", claimedAt: storedTimeOf("claim") }); marker.mockImplementation(() => { throw new Error("marker failure"); }); await expect(policy.evaluate(job)).rejects.toThrow("marker failure");
  });
  it("removes raw Queue reads from the policy", () => {
    const source = readFileSync(new URL("../src/domain/policies/idle-gate-qitem.ts", import.meta.url), "utf8");
    expect(source).not.toContain("FROM queue_items"); expect(source).not.toContain("FROM queue_transitions");
  });
});

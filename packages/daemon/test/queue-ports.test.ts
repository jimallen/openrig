import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// pocg.9.10 Q1: the Queue aggregate's transition and park-wake ports. The pure projections are driven with plain facts, the
// SQLite adapters over a real migrated database, and the same-connection guard with a port built over another handle.
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { SqliteQueueTransitionTelemetry } from "../src/adapters/sqlite-queue-telemetry.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { SqliteQueueWakes } from "../src/adapters/sqlite-queue-wakes.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { assertSqliteQueuePortsShare, composeQueueRepository, composeQueueRepositoryFromPorts, sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { projectRecentTransitions, storedTransitionInstant, type RecentQueueTransitionFact } from "../src/domain/queue-transition-log.js";
import { projectParkWakeStatus, timerExpiresAt, type ParkWakeFacts } from "../src/domain/queue/queue-wake-repository.js";
import { parseInstant, storedTimeOf } from "../src/domain/time-values.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";

const databases: ReturnType<typeof createDb>[] = [];
afterEach(() => { databases.splice(0).forEach((db) => db.close()); });
function database() {
  const db = createDb();
  databases.push(db);
  migrate(db, ALL_MIGRATIONS);
  return db;
}
const T0 = parseInstant("2026-11-24T10:00:00.000Z");
const T1 = parseInstant("2026-11-24T10:05:00.000Z");
const Q = mintQitemId("qi-ports");

describe("projectRecentTransitions (pure)", () => {
  const fact = (over: Partial<RecentQueueTransitionFact>): RecentQueueTransitionFact => ({
    transitionId: 1, qitemId: Q, ts: T0, tsText: T0, state: "in-progress", actorSession: "owner@rig-a", closureReason: null, closureTarget: null,
    tags: null, summary: "  a summary  ", previousState: "pending", destinationSession: "owner@rig-a", sourceSession: "sender@rig-a", ...over,
  });
  const rigs = new Set(["rig-a"]);

  it("names each change from typed fields, newest last, in the order the store reads them reversed", () => {
    const out = projectRecentTransitions([
      fact({ transitionId: 4, state: "done", closureReason: "no-follow-on", previousState: "in-progress" }),
      fact({ transitionId: 3, state: "blocked", previousState: "in-progress", closureTarget: "other@rig-a" }),
      fact({ transitionId: 2, state: "in-progress", previousState: "blocked" }),
      fact({ transitionId: 1, state: "in-progress", previousState: "pending" }),
    ], rigs);
    expect(out.map((e) => [e.transitionId, e.change])).toEqual([[1, "claimed"], [2, "resumed"], [3, "blocked on other@rig-a"], [4, "completed"]]);
    expect(out[0]?.summary).toBe("a summary");
  });

  it("drops a transition that names no change and one whose seats belong to no known rig", () => {
    const out = projectRecentTransitions([
      fact({ transitionId: 2, state: "pending", previousState: "pending" }),
      fact({ transitionId: 1, destinationSession: "x@elsewhere", sourceSession: "y@elsewhere", actorSession: "z@elsewhere" }),
    ], rigs);
    expect(out).toEqual([]);
  });

  it("targets a slice, then a mission, else the qitem, and marks an unreadable tag field", () => {
    const [slice] = projectRecentTransitions([fact({ tags: JSON.stringify(["mission:m1", "slice:s1"]) })], rigs);
    const [mission] = projectRecentTransitions([fact({ tags: JSON.stringify(["mission:m1"]) })], rigs);
    const [plain] = projectRecentTransitions([fact({ tags: null })], rigs);
    const [damaged] = projectRecentTransitions([fact({ tags: "{not json" })], rigs);
    expect([slice?.targetKind, slice?.target]).toEqual(["slice", "s1"]);
    expect([mission?.targetKind, mission?.target]).toEqual(["mission", "m1"]);
    expect([plain?.targetKind, plain?.target, plain?.unreadable]).toEqual(["qitem", Q, undefined]);
    expect([damaged?.targetKind, damaged?.unreadable]).toEqual(["qitem", ["tags"]]);
  });
});

describe("projectParkWakeStatus (pure)", () => {
  const facts = (over: Partial<ParkWakeFacts>): ParkWakeFacts => ({
    kind: "watchdog", ref: "job-1", armedTransitionId: 7, fired: undefined, rowState: "blocked", repeating: false, bindingLive: true, expiresAt: undefined, ...over,
  });

  it("an armed wake with no fired record is armed, live as its binding is, and not unconsumed", () => {
    expect(projectParkWakeStatus(facts({}))).toEqual({ kind: "watchdog", ref: "job-1", phase: "armed", live: true, deliveryStatus: null, unconsumed: false });
    expect(projectParkWakeStatus(facts({ bindingLive: false })).live).toBe(false);
  });

  it("a fired one-shot wake is no longer live, and is unconsumed only while the row is still blocked", () => {
    const blocked = projectParkWakeStatus(facts({ fired: { deliveryStatus: "delivered" } }));
    expect(blocked).toMatchObject({ phase: "fired", live: false, deliveryStatus: "delivered", unconsumed: true });
    expect(projectParkWakeStatus(facts({ fired: { deliveryStatus: "delivered" }, rowState: "in-progress" })).unconsumed).toBe(false);
    expect(projectParkWakeStatus(facts({ fired: { deliveryStatus: "delivered" }, rowState: undefined })).unconsumed).toBe(false);
  });

  it("a retained attempt does not consume a one-shot wake: the binding stays live and nothing awaits the owner", () => {
    const s = projectParkWakeStatus(facts({ fired: { deliveryStatus: "retained" } }));
    expect(s).toMatchObject({ phase: "fired", live: true, unconsumed: false, deliveryStatus: "retained" });
  });

  it("a repeating timer stays as live as its binding and names its recovery owner, fired or not", () => {
    const s = projectParkWakeStatus(facts({ kind: "timer", repeating: true, fired: { deliveryStatus: "delivered" } }));
    expect(s).toMatchObject({ live: true, recoveryOwner: "queue-stuck-sweep", unconsumed: true });
    expect(projectParkWakeStatus(facts({ kind: "timer", repeating: true, bindingLive: false, fired: { deliveryStatus: "delivered" } })).live).toBe(false);
  });

  it("carries an expiry only when one is given, and timerExpiresAt adds the interval to an Instant, and refuses a malformed interval", () => {
    const at = timerExpiresAt(parseInstant("2026-11-24T10:00:00.000Z"), 90);
    expect(at).toBe("2026-11-24T10:01:30.000Z");
    expect(projectParkWakeStatus(facts({ expiresAt: at })).expiresAt).toBe(at);
    expect(projectParkWakeStatus(facts({})).expiresAt).toBeUndefined();
    expect(timerExpiresAt(parseInstant("2026-11-24T10:00:00.000Z"), Number.NaN)).toBeUndefined();
  });
});

describe("SqliteQueueTransitions over a migrated database", () => {
  it("append mints a canonical Instant ts and returns the stored row; listForQitem reads live then archive in id order", () => {
    const db = database();
    const log = new SqliteQueueTransitions(db);
    const a = log.append({ qitemId: Q, state: "pending", actorSession: "owner@rig-a" });
    const b = log.append({ qitemId: Q, state: "in-progress", actorSession: "owner@rig-a", transitionNote: "claimed" });
    expect(a.ts).toBe(a.tsText);
    expect(parseInstant(a.tsText)).toBe(a.ts);
    expect(log.listForQitem(Q).map((t) => [t.transitionId, t.state, t.transitionNote])).toEqual([[a.transitionId, "pending", null], [b.transitionId, "in-progress", "claimed"]]);
    db.prepare(`INSERT INTO queue_transitions_archive (transition_id, qitem_id, ts, state, actor_session, archived_at) VALUES (?, ?, ?, 'done', 'owner@rig-a', ?)`).run(b.transitionId + 1, Q, T1, T1);
    expect(log.listForQitem(Q).map((t) => t.state)).toEqual(["pending", "in-progress", "done"]);
  });

  it("lastTransitionOf is the newest live transition, null for a qitem with none, and does not read the archive", () => {
    const db = database();
    const log = new SqliteQueueTransitions(db);
    expect(log.lastTransitionOf(Q)).toBeNull();
    log.append({ qitemId: Q, state: "pending", actorSession: "a@rig-a" });
    const second = log.append({ qitemId: Q, state: "blocked", actorSession: "b@rig-a", transitionNote: "waiting" });
    expect(log.lastTransitionOf(Q)).toEqual({ ts: second.ts, tsText: second.tsText, state: "blocked", transitionNote: "waiting", actorSession: "b@rig-a" });
    db.prepare(`INSERT INTO queue_transitions_archive (transition_id, qitem_id, ts, state, actor_session, archived_at) VALUES (999, ?, ?, 'done', 'c@rig-a', ?)`).run(Q, T1, T1);
    expect(log.lastTransitionOf(Q)?.state).toBe("blocked");
  });

  it("currentParkContinuation is the plan of the trailing run of blocked transitions only", () => {
    const db = database();
    const log = new SqliteQueueTransitions(db);
    log.append({ qitemId: Q, state: "blocked", actorSession: "a@rig-a", transitionNote: "continuation: first plan" });
    log.append({ qitemId: Q, state: "in-progress", actorSession: "a@rig-a" });
    expect(log.currentParkContinuation(Q)).toBeNull();
    log.append({ qitemId: Q, state: "blocked", actorSession: "a@rig-a", transitionNote: "continuation: second plan" });
    log.append({ qitemId: Q, state: "blocked", actorSession: "daemon@rig-a", transitionNote: "parked-owner episode closed" });
    expect(log.currentParkContinuation(Q)).toBe("second plan");
  });

  it("reads a stored ts as a moment in each form it can hold: canonical ISO, SQLite's UTC text, and a malformed one that still lists (null ts, raw text kept)", () => {
    const db = database();
    const log = new SqliteQueueTransitions(db);
    const ids = Array.from({ length: 3 }, () => log.append({ qitemId: Q, state: "pending", actorSession: "a@rig-a" }).transitionId); // canonical, SQLite UTC, malformed
    const set = db.prepare("UPDATE queue_transitions SET ts = ? WHERE transition_id = ?");
    set.run("2026-11-24T09:31:07.123Z", ids[0]);
    set.run("2026-11-24 09:31:07", ids[1]);
    set.run("yesterday-ish", ids[2]);
    const rows = log.listForQitem(Q);
    expect(rows.map((t) => [t.ts, t.tsText])).toEqual([
      ["2026-11-24T09:31:07.123Z", "2026-11-24T09:31:07.123Z"],
      ["2026-11-24T09:31:07.000Z", "2026-11-24 09:31:07"],
      [null, "yesterday-ish"],
    ]);
    expect(log.lastTransitionOf(Q)).toMatchObject({ ts: null, tsText: "yesterday-ish" });
    expect(() => log.listForQitemWindow(Q, T0, T1, 10)).not.toThrow();
    expect(() => log.latestOwnerNotificationForQitem(Q)).not.toThrow();
  });

  it("storedTransitionInstant: ISO-Z and SQLite UTC text mint an Instant; everything else is null and never throws", () => {
    expect(storedTransitionInstant("2026-11-24T09:31:07.123Z")).toBe("2026-11-24T09:31:07.123Z");
    expect(storedTransitionInstant("2026-11-24 09:31:07")).toBe("2026-11-24T09:31:07.000Z");
    expect(storedTransitionInstant("2026-01-01T00:00:00Z")).toBe("2026-01-01T00:00:00.000Z");
    for (const bad of ["", "yesterday-ish", "2026-09-02", "2026-01-01T00:00:00.0Z", "2026-11-24T09:31:07.123+01:00", " 2026-11-24 09:31:07", "2026-13-40 99:99:99"]) {
      expect(storedTransitionInstant(bad), bad).toBeNull();
    }
  });

  it("hasOwnerNotificationReceipt matches the exact key among a qitem's posted receipts", () => {
    const db = database();
    const log = new SqliteQueueTransitions(db);
    log.append({ qitemId: Q, state: "pending", actorSession: "a@rig-a", transitionNote: "slack-owner-notification-posted notification_key=alpha" });
    expect(log.hasOwnerNotificationReceipt(Q, "alpha")).toBe(true);
    expect(log.hasOwnerNotificationReceipt(Q, "alph")).toBe(false);
    expect(log.hasOwnerNotificationReceipt(mintQitemId("other"), "alpha")).toBe(false);
  });
});

describe("Queue activity table changes after construction", () => {
  it("returns empty when the live history is dropped after construction", () => {
    const db = database();
    const beforeDrop = new SqliteQueueTransitions(db);
    expect(beforeDrop.activityForView({ includeFixtures: false, limit: 10 })).toEqual([]);
    db.exec("DROP TABLE queue_transitions");
    expect(beforeDrop.activityForView({ includeFixtures: false, limit: 10 })).toEqual([]);
  });
  it("refuses a malformed history created after construction", () => {
    const db = database();
    db.exec("DROP TABLE queue_transitions");
    const beforeCreate = new SqliteQueueTransitions(db);
    expect(beforeCreate.activityForView({ includeFixtures: false, limit: 10 })).toEqual([]);
    db.exec("CREATE TABLE queue_transitions (transition_id INTEGER)");
    expect(() => beforeCreate.activityForView({ includeFixtures: false, limit: 10 })).toThrow();
  });
});

describe("Queue destination wake attempt times", () => {
  it("returns stored attempt times only for the selected destination and marker prefix", () => {
    const db = database(); const log = new SqliteQueueTransitions(db);
    const add = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body) VALUES (?, ?, ?, 's@r', ?, 'pending', 'body')`);
    add.run("one", T0, T0, "owner@r"); add.run("other", T0, T0, "owner@other");
    const transition = db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, 'pending', 's@r', ?)");
    transition.run("one", "2026-01-01 11:00:00", "wake-attempt: 1");
    transition.run("one", "bad-time", "WAKE-ATTEMPT: 2");
    transition.run("one", T0, "prefix wake-attempt: unrelated");
    transition.run("other", T0, "wake-attempt: 1");
    expect(log.transitionTimesForDestination("owner@r", "wake-attempt:")).toEqual([{ at: "2026-01-01T11:00:00.000Z", text: "2026-01-01 11:00:00" }, { at: null, text: "bad-time" }]);
    expect(log.transitionTimesForDestination("missing@r", "wake-attempt:")).toEqual([]);
    db.exec("DROP TABLE queue_transitions");
    expect(() => log.transitionTimesForDestination("owner@r", "wake-attempt:")).toThrow();
  });
  it("keeps destination attempt reads behind QueueTransitions", () => {
    const source = readFileSync(new URL("../src/domain/queue-wake-ladder.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT t.ts FROM queue_transitions t JOIN queue_items q ON q.qitem_id = t.qitem_id");
  });
});

describe("Queue retired prompt recovery", () => {
  it("requires exact item, valid tag, source actor and transition note, and propagates store failures", () => {
    const db = database(); const items = new SqliteQueueItems(db);
    const add = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, tags, body) VALUES (?, ?, ?, 'source@rig', 'dest@rig', 'done', ?, 'body')`);
    add.run("matching", T0, T0, '["prompt-tag"]'); add.run("wrong-tag", T0, T0, '["prompt-tag-extra"]');
    add.run("bad-tags", T0, T0, '["prompt-tag",'); add.run("null-tags", T0, T0, null);
    const transition = db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, 'done', ?, ?)");
    for (const id of ["wrong-tag", "bad-tags", "null-tags"]) transition.run(id, T0, "source@rig", "retired");
    transition.run("matching", T0, "other@rig", "retired"); transition.run("matching", T0, "source@rig", "retired extra");
    const query = (id: string) => items.isRetiredPromptRecovery(mintQitemId(id), "prompt-tag", "retired");
    for (const id of ["matching", "wrong-tag", "bad-tags", "null-tags", "missing"]) expect(query(id)).toBe(false);
    transition.run("matching", T0, "source@rig", "retired");
    expect(query("matching")).toBe(true);
    db.exec("DROP TABLE queue_transitions"); expect(() => query("matching")).toThrow();
    db.exec("CREATE TABLE queue_transitions (transition_id INTEGER)"); expect(() => query("matching")).toThrow();
    db.exec("DROP TABLE queue_items"); expect(() => query("matching")).toThrow();
  });
  it("keeps retired prompt recovery lookup behind QueueItems", () => {
    const source = readFileSync(new URL("../src/domain/queue-wake-ladder.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT 1 FROM queue_items q WHERE q.qitem_id = ?");
  });
});

describe("Queue recovery disposition", () => {
  it("returns exact destination and raw tags, distinguishes missing items and propagates store failures", () => {
    const db = database(); const items = new SqliteQueueItems(db);
    const add = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, tags, body) VALUES (?, ?, ?, 's@r', ?, 'pending', ?, 'body')`);
    add.run("broken", T0, T0, "owner@rig", '{"broken"');
    add.run("null-tags", T0, T0, "other@rig", null);
    expect(items.recoveryDispositionOf(mintQitemId("broken"))).toEqual({ destinationSession: "owner@rig", tags: '{"broken"' });
    expect(items.recoveryDispositionOf(mintQitemId("null-tags"))).toEqual({ destinationSession: "other@rig", tags: null });
    expect(items.recoveryDispositionOf(mintQitemId("missing"))).toBeNull();
    db.exec("DROP TABLE queue_items");
    expect(() => items.recoveryDispositionOf(mintQitemId("broken"))).toThrow();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT)");
    expect(() => items.recoveryDispositionOf(mintQitemId("broken"))).toThrow();
  });
  it("keeps recovery disposition selection behind QueueItems", () => {
    const source = readFileSync(new URL("../src/domain/queue-wake-ladder.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT destination_session, tags FROM queue_items WHERE qitem_id = ?");
  });
});

describe("Queue wake backstop item", () => {
  it("returns the selected item facts with lossless nullable times and propagates store failures", () => {
    const db = database(); const items = new SqliteQueueItems(db);
    db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body, claimed_at, handed_off_from, last_heartbeat, last_nudge_result, last_nudge_attempt) VALUES (?, ?, ?, 's@r', 'd@r', 'pending', 'body', ?, ?, ?, ?, ?)`).run("source", "bad-created", T0, "bad-claim", "parent", null, "failed:offline", "2026-01-01 01:02:03");
    expect(items.wakeBackstopItemOf(mintQitemId("source"))).toEqual({ qitemId: "source", state: "pending", sourceSession: "s@r", destinationSession: "d@r", claimedAt: { text: "bad-claim", at: null }, handedOffFrom: "parent", lastHeartbeat: null, lastNudgeResult: "failed:offline", lastNudgeAttempt: { text: "2026-01-01 01:02:03", at: "2026-01-01T01:02:03.000Z" }, tsCreated: { text: "bad-created", at: null } });
    db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body, claimed_at, last_heartbeat) VALUES ('empty', ?, ?, 's@r', 'd@r', 'pending', 'body', '', '')`).run(T0, T0);
    expect(items.wakeBackstopItemOf(mintQitemId("empty"))).toMatchObject({ claimedAt: { text: "", at: null }, lastHeartbeat: { text: "", at: null }, lastNudgeAttempt: null });
    expect(items.wakeBackstopItemOf(mintQitemId("missing"))).toBeNull();
    db.exec("DROP TABLE queue_items");
    expect(() => items.wakeBackstopItemOf(mintQitemId("source"))).toThrow();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT)");
    expect(() => items.wakeBackstopItemOf(mintQitemId("source"))).toThrow();
  });
  it("keeps backstop item selection behind QueueItems", () => {
    const source = readFileSync(new URL("../src/domain/queue-wake-ladder.ts", import.meta.url), "utf8");
    expect(source).not.toContain("last_nudge_attempt AS lastNudgeAttempt, ts_created AS tsCreated FROM queue_items");
  });
});

describe("Queue handed-off wake candidates", () => {
  it("returns pending unclaimed handed-off items in store order and propagates store errors", () => {
    const db = database(); const items = new SqliteQueueItems(db);
    const add = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body, claimed_at, handed_off_from) VALUES (?, ?, ?, 's@r', 'd@r', ?, 'body', ?, ?)`);
    for (const [id, state, claim, handoff] of [
      ["z-first", "pending", null, "source"], ["a-second", "pending", null, ""],
      ["claimed", "pending", T0, "source"], ["not-handoff", "pending", null, null],
      ["active", "in-progress", null, "source"], ["blocked", "blocked", null, "source"], ["done", "done", null, "source"],
    ]) add.run(id, T0, T0, state, claim, handoff);
    expect(items.pendingHandedOffWakeCandidates()).toEqual([mintQitemId("z-first"), mintQitemId("a-second")]);
    db.exec("DROP TABLE queue_items");
    expect(() => items.pendingHandedOffWakeCandidates()).toThrow();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT)");
    expect(() => items.pendingHandedOffWakeCandidates()).toThrow();
  });
  it("keeps handed-off scheduler candidate selection behind QueueItems", () => {
    const source = readFileSync(new URL("../src/domain/queue-wake-ladder.ts", import.meta.url), "utf8");
    expect(source).not.toContain("WHERE state = 'pending' AND claimed_at IS NULL AND handed_off_from IS NOT NULL");
  });
});

describe("Queue parked-owner wake candidates", () => {
  it("selects only claimed in-progress failed items with a matching origin, once each, and preserves failures", () => {
    const db = database();
    const items = new SqliteQueueItems(db);
    const add = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body, claimed_at, last_nudge_result) VALUES (?, ?, ?, 's@r', 'd@r', ?, 'body', ?, ?)`);
    for (const [id, state, claim, result] of [
      ["eligible", "in-progress", T0, "failed:tmux"], ["case", "in-progress", T0, "FAILED:tmux"],
      ["no-claim", "in-progress", null, "failed:tmux"], ["pending", "pending", T0, "failed:tmux"],
      ["retained", "in-progress", T0, "retained:typing"], ["no-origin", "in-progress", T0, "failed:tmux"],
    ]) add.run(id, T0, T0, state, claim, result);
    const transition = db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, 'in-progress', 's@r', ?)");
    for (const id of ["eligible", "eligible", "no-claim", "pending", "retained"]) transition.run(id, T0, "parked-owner wake delivery failed: refused");
    transition.run("case", T0, "PARKED-OWNER WAKE DELIVERY FAILED: refused");
    transition.run("no-origin", T0, "prefix parked-owner wake delivery failed: unrelated");
    expect(items.parkedOwnerWakeFailureCandidates()).toEqual([mintQitemId("eligible"), mintQitemId("case")]);
    db.exec("DROP TABLE queue_transitions");
    expect(() => items.parkedOwnerWakeFailureCandidates()).toThrow();
    db.exec("CREATE TABLE queue_transitions (transition_id INTEGER)");
    expect(() => items.parkedOwnerWakeFailureCandidates()).toThrow();
    db.exec("DROP TABLE queue_items");
    expect(() => items.parkedOwnerWakeFailureCandidates()).toThrow();
  });
  it("keeps scheduler candidate selection behind QueueItems", () => {
    const source = readFileSync(new URL("../src/domain/queue-wake-ladder.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT q.qitem_id FROM queue_items q\n          WHERE q.state = 'in-progress'");
  });
});

describe("Queue parked-owner wake failure", () => {
  it("matches the wake-failure prefix for the exact item and distinguishes absent from damaged history", () => {
    const db = database();
    const log = new SqliteQueueTransitions(db);
    const add = db.prepare("INSERT INTO queue_transitions (transition_id, qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, ?, 'pending', 'a@rig', ?)");
    add.run(1, "other", T0, "parked-owner wake delivery failed: refused");
    add.run(2, "mine", T0, "earlier parked-owner wake delivery failed: unrelated");
    expect(log.hasParkedOwnerWakeFailure(mintQitemId("mine"))).toBe(false);
    expect(log.hasParkedOwnerWakeFailure(mintQitemId("other"))).toBe(true);
    add.run(3, "mine", T0, "PARKED-OWNER WAKE DELIVERY FAILED: refused");
    expect(log.hasParkedOwnerWakeFailure(mintQitemId("mine"))).toBe(true);
    db.exec("DROP TABLE queue_transitions");
    expect(() => log.hasParkedOwnerWakeFailure(mintQitemId("mine"))).toThrow();
    db.exec("CREATE TABLE queue_transitions (transition_id INTEGER)");
    expect(() => log.hasParkedOwnerWakeFailure(mintQitemId("mine"))).toThrow();
  });
  it("keeps parked-owner failure lookups behind QueueTransitions", () => {
    const source = readFileSync(new URL("../src/domain/queue-wake-ladder.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT 1 FROM queue_transitions WHERE qitem_id = ? AND transition_note LIKE 'parked-owner wake delivery failed:%' LIMIT 1");
  });
});

describe("Queue pickup transition notes", () => {
  it("returns only the selected item's complete live notes and distinguishes missing from damaged history", () => {
    const db = database();
    const log = new SqliteQueueTransitions(db);
    const add = db.prepare("INSERT INTO queue_transitions (transition_id, qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, ?, 'pending', 'a@rig', ?)");
    add.run(-1, "mine", T0, null);
    add.run(0, "mine", T0, "");
    add.run(1, "other", T0, "excluded");
    add.run(2, "mine", T0, "created");
    expect(log.pickupNotesOf(mintQitemId("mine"))).toEqual([null, "", "created"]);
    expect(log.pickupNotesOf(mintQitemId("missing"))).toEqual([]);
    db.exec("DROP TABLE queue_transitions");
    expect(log.pickupNotesOf(mintQitemId("mine"))).toEqual([]);
    db.exec("CREATE TABLE queue_transitions (transition_id INTEGER)");
    expect(() => log.pickupNotesOf(mintQitemId("mine"))).toThrow();
  });
  it("keeps pickup transition reads behind QueueTransitions", () => {
    const source = readFileSync(new URL("../src/domain/queue-wake-ladder.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT transition_note FROM queue_transitions WHERE qitem_id = ?");
  });
});

describe("Queue wake ladder transition history", () => {
  it("returns only selected rows after the exclusive cutoff in transition order and retains stored time", () => {
    const db = database();
    const log = new SqliteQueueTransitions(db);
    const add = db.prepare("INSERT INTO queue_transitions (transition_id, qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, ?, 'pending', 'a@rig', ?)");
    add.run(2, "mine", "bad-time", "wake-attempt: 1");
    add.run(3, "other", T0, "excluded");
    add.run(4, "mine", "2026-01-01 11:00:00", "ladder-exhausted: yes");
    expect(log.ladderHistoryAfter(mintQitemId("mine"), 2)).toEqual([{ ts: { at: "2026-01-01T11:00:00.000Z", text: "2026-01-01 11:00:00" }, note: "ladder-exhausted: yes" }]);
    expect(log.ladderHistoryAfter(mintQitemId("mine"), 0).map(r => r.ts.text)).toEqual(["bad-time", "2026-01-01 11:00:00"]);
    expect(log.ladderHistoryAfter(mintQitemId("missing"), 0)).toEqual([]);
    db.exec("DROP TABLE queue_transitions");
    expect(log.ladderHistoryAfter(mintQitemId("mine"), 0)).toEqual([]);
    db.exec("CREATE TABLE queue_transitions (transition_id INTEGER)");
    expect(() => log.ladderHistoryAfter(mintQitemId("mine"), 0)).toThrow();
  });
  it("keeps ladder episode reads behind QueueTransitions", () => {
    const source = readFileSync(new URL("../src/domain/queue-wake-ladder.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT ts, transition_note FROM queue_transitions WHERE qitem_id = ? AND transition_id > ? ORDER BY transition_id");
  });
});

describe("Queue wake lookup when the table changes after construction", () => {
  it("returns empty when the wake table is dropped after construction", () => {
    const db = database();
    const wakes = new SqliteQueueWakes(db);
    expect(wakes.newestArmedQitemForRef("job")).toBeNull();
    db.exec("DROP TABLE queue_transition_wakes");
    expect(wakes.newestArmedQitemForRef("job")).toBeNull();
  });
  it("refuses a malformed wake table created after construction", () => {
    const db = database();
    db.exec("DROP TABLE queue_transition_wakes");
    const wakes = new SqliteQueueWakes(db);
    expect(wakes.newestArmedQitemForRef("job")).toBeNull();
    db.exec("CREATE TABLE queue_transition_wakes (transition_id INTEGER)");
    expect(() => wakes.newestArmedQitemForRef("job")).toThrow();
  });
});

describe("Queue wake lookup for a reminder", () => {
  it("returns the newest armed qitem for the exact ref, and names broken history", () => {
    const db = database();
    const wakes = new SqliteQueueWakes(db);
    const put = db.prepare("INSERT INTO queue_transition_wakes (transition_id, qitem_id, phase, wake_kind, wake_ref) VALUES (?, ?, ?, 'watchdog', ?)");
    put.run(1, "old", "armed", "job");
    put.run(2, "other", "armed", "other-job");
    put.run(3, "new", "armed", "job");
    put.run(4, "fired", "fired", "job");
    expect(wakes.newestArmedQitemForRef("job")).toBe("new");
    expect(wakes.newestArmedQitemForRef("other-job")).toBe("other");
    expect(wakes.newestArmedQitemForRef("absent")).toBeNull();
    db.exec("DROP TABLE queue_transition_wakes");
    expect(new SqliteQueueWakes(db).newestArmedQitemForRef("job")).toBeNull();
    db.exec("CREATE TABLE queue_transition_wakes (transition_id INTEGER)");
    expect(() => new SqliteQueueWakes(db).newestArmedQitemForRef("job")).toThrow();
  });
  it("stuck sweep obtains the reminder binding through QueueWakes", () => {
    const source = readFileSync(new URL("../src/domain/queue/queue-stuck-sweep.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT qitem_id FROM queue_transition_wakes");
  });
});

describe("Queue activity view facts", () => {
  it("filters literal rigs and fixtures, orders stored instants and IDs, and distinguishes missing from broken history", () => {
    const db = database();
    const insert = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body) VALUES (?, ?, ?, ?, ?, 'pending', 'body')`);
    const transition = db.prepare(`INSERT INTO queue_transitions (qitem_id, ts, state, actor_session) VALUES (?, ?, 'pending', 'a@rig')`);
    for (const [id, source, destination, ts] of [
      ["old", "a@rig%_", "b@else", "2026-01-01T10:00:00.000Z"],
      ["new", "a@else", "b@rig%_", "2026-01-01 11:00:00"],
      ["fixture", "a@test-one", "b@rig%_", "2026-01-01T12:00:00.000Z"],
      ["wildcard", "a@rigZZ", "b@else", "2026-01-01T13:00:00.000Z"],
    ]) { insert.run(id, T0, T0, source, destination); transition.run(id, ts); }
    const read = new SqliteQueueTransitions(db);
    expect(read.activityForView({ rig: "rig%_", includeFixtures: false, limit: 1 }).map(r => r.qitemId)).toEqual(["new"]);
    expect(read.activityForView({ rig: "rig%_", includeFixtures: true, limit: 10 }).map(r => r.qitemId)).toEqual(["fixture", "new", "old"]);
    expect(read.activityForView({ rig: "rig%_", includeFixtures: false, limit: 10 })[0]?.ts).toEqual({ at: "2026-01-01T11:00:00.000Z", text: "2026-01-01 11:00:00" });
    db.exec("DROP TABLE queue_transitions");
    expect(new SqliteQueueTransitions(db).activityForView({ includeFixtures: false, limit: 10 })).toEqual([]);
    db.exec("CREATE TABLE queue_transitions (transition_id INTEGER)");
    expect(() => new SqliteQueueTransitions(db).activityForView({ includeFixtures: false, limit: 10 })).toThrow();
  });
});

describe("Queue item posture context", () => {
  it("returns raw tags and destination for exactly the requested item and refuses an unavailable store", () => {
    const db = database();
    const items = new SqliteQueueItems(db);
    const insert = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body, tags) VALUES (?, ?, ?, 's@r', ?, 'pending', 'body', ?)`);
    insert.run("raw", T0, T0, "owner@r", "{bad");
    insert.run("null", T0, T0, "other@r", null);
    expect(items.postureContextOf(mintQitemId("raw"))).toEqual({ tags: "{bad", destinationSession: "owner@r" });
    expect(items.postureContextOf(mintQitemId("null"))).toEqual({ tags: null, destinationSession: "other@r" });
    expect(items.postureContextOf(mintQitemId("missing"))).toBeNull();
    db.exec("DROP TABLE queue_items");
    expect(() => items.postureContextOf(mintQitemId("raw"))).toThrow(/no such table/);
  });
  it("keeps posture context reads behind the Queue port", () => {
    const source = readFileSync(new URL("../src/domain/rig-mode/operating-posture.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT tags, destination_session FROM queue_items");
  });
});

describe("Queue item story snapshots", () => {
  it("preserves selected facts, raw damaged time and authored or absent summaries across schemas", () => {
    const db = database();
    const items = new SqliteQueueItems(db);
    expect(items.storySnapshotsOf([])).toEqual([]);
    const insert = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, tier, body, summary)
      VALUES (?, ?, ?, 'sender@rig-a', 'owner@rig-a', 'pending', 'human-gate', ?, ?)`);
    insert.run("one", "bad-created", T0, "first", "authored");
    insert.run("two", T0, T0, "second", null);
    insert.run("empty", T0, T0, "empty", "");
    insert.run("other", T0, T0, "other", "excluded");
    const rows = items.storySnapshotsOf([mintQitemId("one"), mintQitemId("two"), mintQitemId("empty"), mintQitemId("missing")]);
    expect(rows.map(r => r.qitemId).sort()).toEqual(["empty", "one", "two"]);
    expect(rows.find(r => r.qitemId === "one")).toMatchObject({ createdAt: { at: null, text: "bad-created" }, sourceSession: "sender@rig-a", destinationSession: "owner@rig-a", state: "pending", tier: "human-gate", body: "first", summary: "authored" });
    expect(rows.find(r => r.qitemId === "two")?.summary).toBeNull();
    expect(rows.find(r => r.qitemId === "empty")?.summary).toBe("");
    db.exec("DROP TABLE queue_items; CREATE TABLE queue_items (qitem_id TEXT, ts_created TEXT, source_session TEXT, destination_session TEXT, state TEXT, body TEXT, tier TEXT)");
    db.prepare("INSERT INTO queue_items VALUES (?, ?, ?, ?, ?, ?, ?)").run("old", "2026-01-01 01:02:03", "s@r", "d@r", "pending", "legacy body", null);
    expect(items.storySnapshotsOf([mintQitemId("old")])[0]).toMatchObject({ summary: null, body: "legacy body", createdAt: { text: "2026-01-01 01:02:03", at: "2026-01-01T01:02:03.000Z" } });
    db.exec("DROP TABLE queue_items");
    expect(() => items.storySnapshotsOf([mintQitemId("one")])).toThrow(/no such table: queue_items/);
    expect(items.storySnapshotsOf([])).toEqual([]);
  });

  it("keeps Slice Detail story reads behind the Queue port", () => {
    const source = readFileSync(new URL("../src/domain/slices/slice-detail-projector.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT * FROM queue_items");
  });
});

describe("Queue item session pairs", () => {
  it("returns distinct source/destination pairs for the requested IDs and no others", () => {
    const db = database();
    const items = new SqliteQueueItems(db);
    expect(items.sessionPairsOf([])).toEqual([]);
    const insert = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body)
      VALUES (?, ?, ?, ?, ?, 'pending', 'body')`);
    insert.run("one", T0, T0, "author@one", "worker@two");
    insert.run("two", T0, T0, "author@one", "worker@two");
    insert.run("other", T0, T0, "unrelated@other", "other@other");
    expect(items.sessionPairsOf([mintQitemId("one"), mintQitemId("two"), mintQitemId("missing")])).toEqual([
      { sourceSession: "author@one", destinationSession: "worker@two" },
    ]);
    expect(items.sessionPairsOf([mintQitemId("missing")])).toEqual([]);
    db.exec("DROP TABLE queue_items");
    expect(() => items.sessionPairsOf([mintQitemId("one")])).toThrow(/no such table: queue_items/);
    expect(items.sessionPairsOf([])).toEqual([]);
  });

  it("keeps topology's Queue participant read behind the port", () => {
    const source = readFileSync(new URL("../src/domain/slices/slice-detail-projector.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT DISTINCT source_session, destination_session");
  });
});

describe("Queue item message facts", () => {
  it("returns the persisted message facts for one ID, or null when absent", () => {
    const db = database();
    const items = new SqliteQueueItems(db);
    expect(items.messageOf(Q)).toBeNull();
    db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, tier, body)
      VALUES (?, ?, ?, 'sender@rig-a', 'owner@rig-a', 'pending', 'human-gate', 'message body')`).run(Q, T0, T0);
    expect(items.messageOf(Q)).toEqual({ qitemId: Q, sourceSession: "sender@rig-a", destinationSession: "owner@rig-a", tier: "human-gate", body: "message body" });
    expect(items.messageOf(mintQitemId("another"))).toBeNull();
    db.prepare("UPDATE queue_items SET tier = NULL WHERE qitem_id = ?").run(Q);
    expect(items.messageOf(Q)?.tier).toBeNull();
    db.exec("DROP TABLE queue_items");
    expect(() => items.messageOf(Q)).toThrow(/no such table: queue_items/);
  });

  it("keeps Mission Control notification logic independent of SQLite and Queue tables", () => {
    const source = readFileSync(new URL("../src/domain/mission-control/notification-dispatcher.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/better-sqlite3|\bqueue_items\b|\.prepare\(/);
  });
});

describe("Queue item active-id selection", () => {
  it("returns only active IDs ordered by stored instant then ID, with malformed times last and a caller limit", () => {
    const db = database();
    const items = new SqliteQueueItems(db);
    expect(items.activeIdsNewestFirst(10)).toEqual([]);
    const insert = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body)
      VALUES (?, ?, ?, 'sender@rig-a', 'owner@rig-a', ?, 'body')`);
    for (const [id, at, state] of [
      ["a", "2026-01-02T00:00:00.000Z", "pending"], ["b", "2026-01-02 00:00:00", "blocked"],
      ["c", "2026-01-01T00:00:00.000Z", "in-progress"], ["damaged", "bad-time", "pending"],
      ["closed", "2026-01-03T00:00:00.000Z", "done"],
    ]) insert.run(id, at, at, state);
    expect(items.activeIdsNewestFirst(10)).toEqual(["b", "a", "c", "damaged"]);
    expect(items.activeIdsNewestFirst(2)).toEqual(["b", "a"]);
    db.prepare("UPDATE queue_items SET state = 'done'").run();
    expect(items.activeIdsNewestFirst(10)).toEqual([]);
  });

  it("surfaces an unavailable queue item store", () => {
    const db = database();
    const items = new SqliteQueueItems(db);
    db.exec("DROP TABLE queue_items");
    expect(() => items.activeIdsNewestFirst(10)).toThrow(/no such table: queue_items/);
  });

  it("keeps the Slack gateway from reading the Queue table or repository database directly", () => {
    const source = readFileSync(new URL("../src/domain/gateway/slack/queue-access.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/queueRepo\.db|\bqueue_items\b/);
  });
});

describe("SqliteQueueWakes over a migrated database", () => {
  function seedBlocked(db: ReturnType<typeof createDb>, id: string, tags: string | null = null) {
    db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, tags)
      VALUES (?, ?, ?, 'sender@rig-a', 'owner@rig-a', 'blocked', 'routine', 'b', ?)`).run(id, T0, T0, tags);
  }

  it("wait reminder domain delegates queue persistence rather than reading the tables or a SQLite handle", () => {
    const source = readFileSync(new URL("../src/domain/queue/queue-wait-backoff.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/better-sqlite3|\bqueue_items\b|\bqueue_transition_wakes\b/);
  });

  it("wait reminder disposition reads the matching park and any historical watchdog attachment", () => {
    const db = database();
    const wakes = new SqliteQueueWakes(db);
    seedBlocked(db, "qi-ports");
    expect(wakes.waitReminderDisposition(Q, null, "job-9")).toBe("waiting");
    db.prepare("UPDATE queue_items SET blocked_on = 'dependency' WHERE qitem_id = ?").run(Q);
    expect(wakes.waitReminderDisposition(Q, "dependency", "job-9")).toBe("waiting");
    expect(wakes.waitReminderDisposition(Q, "other", "job-9")).toBe("ended");
    db.prepare("UPDATE queue_items SET blocked_on = NULL WHERE qitem_id = ?").run(Q);
    expect(wakes.waitReminderDisposition(mintQitemId("missing"), null, "job-9")).toBe("ended");
    db.prepare("INSERT INTO queue_transition_wakes (transition_id, qitem_id, phase, wake_kind, wake_ref) VALUES (1, 'another', 'fired', 'watchdog', 'job-9')").run();
    expect(wakes.waitReminderDisposition(Q, "other", "job-9")).toBe("attached");
    expect(wakes.waitReminderDisposition(Q, "other", "different-job")).toBe("ended");
    db.prepare("INSERT INTO queue_transition_wakes (transition_id, qitem_id, phase, wake_kind, wake_ref) VALUES (2, 'another', 'armed', 'timer', 'different-job')").run();
    expect(wakes.waitReminderDisposition(Q, "other", "different-job")).toBe("ended");
    expect(wakes.waitReminderDisposition(mintQitemId("missing"), null, "job-9")).toBe("attached");
    expect(wakes.waitReminderDisposition(Q, null, "job-9")).toBe("waiting");
    db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = ?").run(Q);
    expect(wakes.waitReminderDisposition(Q, null, "different-job")).toBe("ended");
  });

  it("wait reminder disposition needs the wake table only when the park no longer matches", () => {
    const db = database();
    const wakes = new SqliteQueueWakes(db);
    seedBlocked(db, "qi-ports");
    db.exec("DROP TABLE queue_transition_wakes");
    expect(wakes.waitReminderDisposition(Q, null, "job-9")).toBe("waiting");
    expect(() => wakes.waitReminderDisposition(Q, "other", "job-9")).toThrow();
  });

  it("record then getForTransition round-trips; armedWakeOf names the armed ref and ignores a fired one", () => {
    const db = database();
    const log = new SqliteQueueTransitions(db);
    const wakes = new SqliteQueueWakes(db);
    seedBlocked(db, "qi-ports");
    const armed = log.append({ qitemId: Q, state: "blocked", actorSession: "o@rig-a" });
    expect(wakes.armedWakeOf(Q)).toBeNull();
    wakes.record({ transitionId: armed.transitionId, qitemId: Q, phase: "armed", kind: "watchdog", ref: "job-9", deliveryStatus: null });
    expect(wakes.getForTransition(armed.transitionId)).toMatchObject({ qitemId: Q, phase: "armed", kind: "watchdog", ref: "job-9", deliveryStatus: null });
    expect(wakes.armedWakeOf(Q)).toEqual({ ref: "job-9" });
    const fired = log.append({ qitemId: Q, state: "blocked", actorSession: "o@rig-a" });
    wakes.record({ transitionId: fired.transitionId, qitemId: Q, phase: "fired", kind: "watchdog", ref: "job-9", deliveryStatus: "delivered" });
    expect(wakes.armedWakeOf(Q)).toEqual({ ref: "job-9" });
    expect(wakes.armedWakeOf(mintQitemId("never-armed"))).toBeNull();
    const onlyFired = mintQitemId("only-fired");
    const lone = log.append({ qitemId: onlyFired, state: "blocked", actorSession: "o@rig-a" });
    wakes.record({ transitionId: lone.transitionId, qitemId: onlyFired, phase: "fired", kind: "watchdog", ref: "job-x", deliveryStatus: "delivered" });
    expect(wakes.armedWakeOf(onlyFired)).toBeNull();
  });

  it("refuses an unsafe stored armed transition id", () => {
    const db = database();
    seedBlocked(db, "qi-ports");
    db.prepare("INSERT INTO queue_transition_wakes (transition_id, qitem_id, phase, wake_kind, wake_ref) VALUES (?, ?, 'armed', 'watchdog', 'job-9')")
      .run(9007199254740993n, Q);
    expect(() => new SqliteQueueWakes(db).getStatus(Q)).toThrow("stored_numeric_unavailable");
  });

  it("findBlockedQitemsByWatchdog refuses unsafe armed transition_id instead of rounding two parks together", () => {
    const controlDb = database();
    seedBlocked(controlDb, "qi-ports");
    const insertControl = controlDb.prepare(
      "INSERT INTO queue_transition_wakes (transition_id, qitem_id, phase, wake_kind, wake_ref, delivery_status) VALUES (?, ?, ?, 'watchdog', 'job-9', ?)",
    );
    insertControl.run(101, Q, "armed", null);
    insertControl.run(102, Q, "fired", "delivered");
    insertControl.run(103, Q, "armed", null);
    expect(new SqliteQueueWakes(controlDb).findBlockedQitemsByWatchdog("job-9")).toEqual([{ qitemId: Q, kind: "watchdog" }]);

    const db = database();
    seedBlocked(db, "qi-ports");
    const insert = db.prepare(
      "INSERT INTO queue_transition_wakes (transition_id, qitem_id, phase, wake_kind, wake_ref, delivery_status) VALUES (?, ?, ?, 'watchdog', 'job-9', ?)",
    );
    insert.run(9007199254740995n, Q, "armed", null);
    expect(() => new SqliteQueueWakes(db).findBlockedQitemsByWatchdog("job-9")).toThrow("stored_numeric_unavailable");
    insert.run(9007199254740996n, Q, "fired", "delivered");
    insert.run(9007199254740997n, Q, "armed", null);
    expect(() => new SqliteQueueWakes(db).findBlockedQitemsByWatchdog("job-9")).toThrow("stored_numeric_unavailable");
  });

  it("findBlockedQitemsByWatchdog refuses unsafe fired transition_id when armed transition_id is safe", () => {
    const db = database();
    seedBlocked(db, "qi-ports");
    const insert = db.prepare(
      "INSERT INTO queue_transition_wakes (transition_id, qitem_id, phase, wake_kind, wake_ref, delivery_status) VALUES (?, ?, ?, 'watchdog', 'job-9', ?)",
    );
    insert.run(101, Q, "armed", null);
    insert.run(9007199254740993n, Q, "fired", "delivered");
    expect(() => new SqliteQueueWakes(db).findBlockedQitemsByWatchdog("job-9")).toThrow("stored_numeric_unavailable");
  });

  it("findLiveQitemsByAttachedWatchdog refuses unsafe armed transition_id", () => {
    const controlDb = database();
    seedBlocked(controlDb, "qi-ports");
    controlDb.prepare(
      "INSERT INTO queue_transition_wakes (transition_id, qitem_id, phase, wake_kind, wake_ref, delivery_status) VALUES (?, ?, 'armed', 'watchdog', 'job-9', NULL)",
    ).run(101, Q);
    expect(new SqliteQueueWakes(controlDb).findLiveQitemsByAttachedWatchdog("job-9")).toEqual([{ qitemId: Q, state: "blocked" }]);

    const db = database();
    seedBlocked(db, "qi-ports");
    db.prepare(
      "INSERT INTO queue_transition_wakes (transition_id, qitem_id, phase, wake_kind, wake_ref, delivery_status) VALUES (?, ?, 'armed', 'watchdog', 'job-9', NULL)",
    ).run(9007199254740995n, Q);
    expect(() => new SqliteQueueWakes(db).findLiveQitemsByAttachedWatchdog("job-9")).toThrow("stored_numeric_unavailable");
  });

  it("findLiveQitemsByAttachedWatchdog refuses unsafe fired transition_id when armed transition_id is safe", () => {
    const db = database();
    seedBlocked(db, "qi-ports");
    const insert = db.prepare(
      "INSERT INTO queue_transition_wakes (transition_id, qitem_id, phase, wake_kind, wake_ref, delivery_status) VALUES (?, ?, ?, 'watchdog', 'job-9', ?)",
    );
    insert.run(101, Q, "armed", null);
    insert.run(9007199254740993n, Q, "fired", "delivered");
    expect(() => new SqliteQueueWakes(db).findLiveQitemsByAttachedWatchdog("job-9")).toThrow("stored_numeric_unavailable");
  });

  it("getStatus reads the armed and fired records and the row state into the projected status", () => {
    const db = database();
    const log = new SqliteQueueTransitions(db);
    const wakes = new SqliteQueueWakes(db);
    seedBlocked(db, "qi-ports");
    expect(wakes.getStatus(Q)).toBeNull();
    const armed = log.append({ qitemId: Q, state: "blocked", actorSession: "o@rig-a" });
    wakes.record({ transitionId: armed.transitionId, qitemId: Q, phase: "armed", kind: "blocker", ref: "qi-blocker", deliveryStatus: null });
    seedBlocked(db, "qi-blocker");
    expect(wakes.getStatus(Q)).toMatchObject({ kind: "blocker", ref: "qi-blocker", phase: "armed", live: true, unconsumed: false });
    const fired = log.append({ qitemId: Q, state: "blocked", actorSession: "o@rig-a" });
    wakes.record({ transitionId: fired.transitionId, qitemId: Q, phase: "fired", kind: "blocker", ref: "qi-blocker", deliveryStatus: "delivered" });
    expect(wakes.getStatus(Q)).toMatchObject({ phase: "fired", live: false, unconsumed: true, deliveryStatus: "delivered" });
  });

  it("a database without the wake table answers every question as nothing, not an error", () => {
    const db = createDb();
    databases.push(db);
    const wakes = new SqliteQueueWakes(db);
    expect(wakes.armedWakeOf(Q)).toBeNull();
    expect(wakes.getStatus(Q)).toBeNull();
    expect(wakes.currentParkTimerIds()).toEqual([]);
    expect(() => { wakes.record({ transitionId: 1, qitemId: Q, phase: "armed", kind: "timer", ref: "j", deliveryStatus: null }); }).not.toThrow();
  });
});

describe("the queue ports' same-connection guard", () => {
  it("each port reports sharing only its own handle", () => {
    const a = database();
    const b = database();
    const ports = sqliteQueuePorts(a);
    expect(sqliteConnectionOf(ports.transitions).sharesConnectionWith(a)).toBe(true);
    expect(sqliteConnectionOf(ports.transitions).sharesConnectionWith(b)).toBe(false);
    expect(sqliteConnectionOf(ports.wakes).sharesConnectionWith(a)).toBe(true);
    expect(sqliteConnectionOf(ports.wakes).sharesConnectionWith(b)).toBe(false);
  });

  it("assertSqliteQueuePortsShare and composeQueueRepositoryFromPorts refuse a port built over another handle, naming which", () => {
    const a = database();
    const b = database();
    const queuePortsMixedTransitions = { ...sqliteQueuePorts(a), items: new SqliteQueueItems(a), transitions: new SqliteQueueTransitions(b), wakes: new SqliteQueueWakes(a), seats: new SqliteSeatReader(a) };
    const queuePortsMixedWakes = { ...sqliteQueuePorts(a), items: new SqliteQueueItems(a), transitions: new SqliteQueueTransitions(a), wakes: new SqliteQueueWakes(b), seats: new SqliteSeatReader(a) };
    const queuePortsMixedItems = { ...sqliteQueuePorts(a), items: new SqliteQueueItems(b), transitions: new SqliteQueueTransitions(a), wakes: new SqliteQueueWakes(a), seats: new SqliteSeatReader(a) };
    const queuePortsMixedWatchdog = { ...sqliteQueuePorts(a), watchdogJobs: sqliteQueuePorts(b).watchdogJobs };
    const queuePortsMixedNames = { ...sqliteQueuePorts(a), sessionNames: sqliteQueuePorts(b).sessionNames };
    expect(() => { assertSqliteQueuePortsShare(a, queuePortsMixedTransitions); }).toThrow("queuePorts.transitions must share the repository's database connection");
    expect(() => { assertSqliteQueuePortsShare(a, queuePortsMixedWakes); }).toThrow("queuePorts.wakes must share the repository's database connection");
    expect(() => { assertSqliteQueuePortsShare(a, queuePortsMixedItems); }).toThrow("queuePorts.items must share the repository's database connection");
    expect(() => { assertSqliteQueuePortsShare(a, queuePortsMixedWatchdog); }).toThrow("watchdog jobs must use the same database connection as db");
    expect(() => { assertSqliteQueuePortsShare(a, queuePortsMixedNames); }).toThrow("queuePorts.sessionNames must share the repository's database connection");
    const bus = new EventBus(new SqliteRigEventLog(a));
    const own = composeQueueRepository(a, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    expect(() => { own.attachWatchdogJobsRepository(sqliteQueuePorts(b).watchdogJobs); }).toThrow("watchdog jobs must use the same database connection as db");
    expect(() => composeQueueRepositoryFromPorts(a, bus, queuePortsMixedTransitions, { clock: systemClock, monotonicClock: nodeMonotonicClock })).toThrow("queuePorts.transitions");
    expect(() => composeQueueRepositoryFromPorts(a, bus, queuePortsMixedWakes, { clock: systemClock, monotonicClock: nodeMonotonicClock })).toThrow("queuePorts.wakes");
    expect(() => composeQueueRepositoryFromPorts(a, bus, queuePortsMixedItems, { clock: systemClock, monotonicClock: nodeMonotonicClock })).toThrow("queuePorts.items");
    expect(() => composeQueueRepository(a, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock })).not.toThrow();
  });

  it("Q2c-1: the production bundle carries the telemetry reader over the repository's own connection, the repository exposes it, and a reader over another handle is refused", () => {
    const a = database();
    const b = database();
    const bus = new EventBus(new SqliteRigEventLog(a));
    const production = composeQueueRepository(a, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    expect(production.transitionTelemetry).toBeInstanceOf(SqliteQueueTransitionTelemetry);
    expect(production.transitionTelemetry && sqliteConnectionOf(production.transitionTelemetry).sharesConnectionWith(a)).toBe(true);
    const bare = sqliteQueuePorts(a);
    expect(composeQueueRepositoryFromPorts(a, bus, { ...bare, telemetry: undefined }, { clock: systemClock, monotonicClock: nodeMonotonicClock }).transitionTelemetry).toBeUndefined();
    const mixed = { ...sqliteQueuePorts(a), telemetry: new SqliteQueueTransitionTelemetry(b) };
    expect(() => { assertSqliteQueuePortsShare(a, mixed); }).toThrow("queuePorts.telemetry must share the repository's database connection");
    expect(() => composeQueueRepositoryFromPorts(a, bus, mixed, { clock: systemClock, monotonicClock: nodeMonotonicClock })).toThrow("queuePorts.telemetry");
  });
});

describe("a usage-limit timer's expiry is a moment read as UTC, whatever the host's zone (CoS ruling B2, verify-qa's case)", () => {
  // The rows bite only where local time differs from UTC, so the describe sets its own zone and proves it took (verify-screen N1).
  const originalTz = process.env["TZ"];
  beforeAll(() => { process.env["TZ"] = "Europe/Berlin"; });
  afterAll(() => { if (originalTz === undefined) delete process.env["TZ"]; else process.env["TZ"] = originalTz; });
  it("positive control: the host zone is not UTC while these rows run", () => {
    expect(new Date("2026-01-01T00:00:00").getTimezoneOffset()).not.toBe(0);
  });

  function parkedWithTimer(registeredAt: string, intervalSeconds: number) {
    const db = database();
    const log = new SqliteQueueTransitions(db);
    const wakes = new SqliteQueueWakes(db);
    db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, tags)
      VALUES (?, ?, ?, 'sender@rig-a', 'owner@rig-a', 'blocked', 'routine', 'b', ?)`).run("qi-ports", T0, T0, JSON.stringify(["usage-limit-blocker"]));
    db.prepare(`INSERT INTO watchdog_jobs (job_id, policy, spec_yaml, target_session, interval_seconds, registered_by_session, registered_at)
      VALUES ('timer-1', 'workflow-keepalive', 'x', 'owner@rig-a', ?, 'o@rig-a', ?)`).run(intervalSeconds, registeredAt);
    const armed = log.append({ qitemId: Q, state: "blocked", actorSession: "o@rig-a" });
    wakes.record({ transitionId: armed.transitionId, qitemId: Q, phase: "armed", kind: "timer", ref: "timer-1", deliveryStatus: null });
    return wakes;
  }

  it("SQLite's UTC datetime text plus 90 s is 00:01:30Z (under the describe's TZ=Europe/Berlin a local-time parse gives 23:01:30Z the day before)", () => {
    expect(parkedWithTimer("2026-01-01 00:00:00", 90).getStatus(Q)?.expiresAt).toBe("2026-01-01T00:01:30.000Z");
  });

  it("canonical ISO text gives the same answer; text that is no moment gives no expiry", () => {
    expect(parkedWithTimer("2026-01-01T00:00:00.000Z", 90).getStatus(Q)?.expiresAt).toBe("2026-01-01T00:01:30.000Z");
    expect(parkedWithTimer("not a time", 90).getStatus(Q)?.expiresAt).toBeUndefined();
  });

  it("reports a fractional stored interval as unavailable instead of projecting an expiry", () => {
    expect(parkedWithTimer("2026-01-01T00:00:00.000Z", 1.5).getStatus(Q))
      .toMatchObject({ expiryUnavailableReason: "stored_numeric_unavailable" });
    expect(parkedWithTimer("2026-01-01T00:00:00.000Z", 1.5).getStatus(Q)?.expiresAt).toBeUndefined();
  });
});

describe("Q2c-1: the transition-log readers answer through QueueTransitions, not a raw handle", () => {
  const A = mintQitemId("qi-a");
  const B = mintQitemId("qi-b");
  const at = (text: string) => parseInstant(text);
  function seeded() {
    const db = database();
    const log = new SqliteQueueTransitions(db);
    const put = (qitem: string, ts: string, state = "pending") =>
      db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, actor_session) VALUES (?, ?, ?, 'o@rig-a')").run(qitem, ts, state);
    return { db, log, put };
  }

  it("touchedQitemsInWindow counts live transitions per qitem inside the closed window, ordered by qitem id and capped", () => {
    const { log, put, db } = seeded();
    put("qi-b", "2026-11-24T10:00:00.000Z"); put("qi-b", "2026-11-24T10:05:00.000Z"); put("qi-a", "2026-11-24T10:02:00.000Z");
    put("qi-c", "2026-11-24T09:59:59.999Z"); put("qi-c", "2026-11-24T10:05:00.001Z");
    db.prepare("INSERT INTO queue_transitions_archive (transition_id, qitem_id, ts, state, actor_session, archived_at) VALUES (900, 'qi-z', '2026-11-24T10:01:00.000Z', 'done', 'o@rig-a', '2026-11-24T10:01:00.000Z')").run();
    expect(log.touchedQitemsInWindow(at("2026-11-24T10:00:00.000Z"), at("2026-11-24T10:05:00.000Z"), 10)).toEqual([{ qitemId: A, count: 1 }, { qitemId: B, count: 2 }]);
    expect(log.touchedQitemsInWindow(at("2026-11-24T10:00:00.000Z"), at("2026-11-24T10:05:00.000Z"), 1)).toEqual([{ qitemId: A, count: 1 }]);
    expect(log.touchedQitemsInWindow(at("2030-01-01T00:00:00.000Z"), at("2030-01-02T00:00:00.000Z"), 10)).toEqual([]);
    expect(() => log.touchedQitemsInWindow(T0, T1, 0)).toThrow("Invalid transition window limit");
  });

  it("firstTransitionOf is the lowest transition id (not the earliest time), carries the stored text, and is null for none or only-archive qitems", () => {
    const { log, put, db } = seeded();
    put("qi-a", "2026-11-24T11:00:00.000Z"); put("qi-a", "2026-11-24T10:00:00.000Z");
    put("qi-b", "2026-01-01 00:00:00"); put("qi-c", "not a time");
    db.prepare("INSERT INTO queue_transitions_archive (transition_id, qitem_id, ts, state, actor_session, archived_at) VALUES (901, 'qi-z', '2026-11-24T10:01:00.000Z', 'done', 'o@rig-a', '2026-11-24T10:01:00.000Z')").run();
    expect(log.firstTransitionOf(A)).toEqual({ ts: at("2026-11-24T11:00:00.000Z"), tsText: "2026-11-24T11:00:00.000Z" });
    expect(log.firstTransitionOf(B)).toEqual({ ts: at("2026-01-01T00:00:00.000Z"), tsText: "2026-01-01 00:00:00" });
    expect(log.firstTransitionOf(mintQitemId("qi-c"))).toEqual({ ts: null, tsText: "not a time" });
    expect(log.firstTransitionOf(mintQitemId("qi-z"))).toBeNull();
    expect(log.firstTransitionOf(mintQitemId("qi-none"))).toBeNull();
  });

  it("the telemetry adapter shares only its own connection", () => {
    const a = database(); const b = database();
    expect(sqliteConnectionOf(new SqliteQueueTransitionTelemetry(a)).sharesConnectionWith(a)).toBe(true);
    expect(sqliteConnectionOf(new SqliteQueueTransitionTelemetry(a)).sharesConnectionWith(b)).toBe(false);
  });

  it("census: neither reader names a queue table in code any more (positive control: the adapters do)", () => {
    const code = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    const TABLE = /queue_transitions|queue_items|queue_transition_wakes/;
    expect(TABLE.test(code("domain/finite-telemetry.ts")), "finite-telemetry names a queue table").toBe(false);
    expect(code("domain/health/health-passive-ceremony.ts").includes('queue_transitions'), "health-passive-ceremony names queue_transitions").toBe(false);
    expect(code("adapters/sqlite-queue-telemetry.ts").includes('queue_transitions')).toBe(true);
    expect(code("adapters/sqlite-queue-transitions.ts").includes('queue_transitions')).toBe(true);
  });
});

// workspaces-b5qy: the read-model reads of the transition log (the mission views and the slice story) answer through the port. A store without the
// table answers empty (an ordinary empty); a table that exists but cannot be read throws, so the caller can name the failure.
describe("SqliteQueueTransitions read-model reads (workspaces-b5qy)", () => {
  const Q2 = mintQitemId("qi-ports-2");
  const EPOCH = parseInstant("1970-01-01T00:00:00.000Z");

  it("lastMeaningfulOf is the newest change a person or a state change made, not daemon bookkeeping in the same state", () => {
    const db = database();
    const log = new SqliteQueueTransitions(db);
    expect(log.lastMeaningfulOf(Q)).toBeNull();
    log.append({ qitemId: Q, state: "pending", actorSession: "a@rig-a" });
    const moved = log.append({ qitemId: Q, state: "in-progress", actorSession: "owner@rig-a" });
    log.append({ qitemId: Q, state: "in-progress", actorSession: "watchdog@system", transitionNote: "tick" });
    expect(log.lastMeaningfulOf(Q)).toEqual({ id: moved.transitionId, at: storedTimeOf(moved.tsText) });
  });

  // workspaces-yill: a fired wake receipt is known by its reserved actor, not by a join through queue_transition_wakes, so the read holds with that table broken.
  it("a blocker wake attempt (queue@system, same state) is not a meaningful change, and a broken wake table does not fail the read", () => {
    const db = database();
    db.exec("DROP TABLE IF EXISTS queue_transition_wakes");
    db.exec("CREATE TABLE queue_transition_wakes (transition_id INTEGER)");
    const log = new SqliteQueueTransitions(db);
    log.append({ qitemId: Q, state: "pending", actorSession: "a@rig-a" });
    const moved = log.append({ qitemId: Q, state: "blocked", actorSession: "owner@rig-a" });
    log.append({ qitemId: Q, state: "blocked", actorSession: "queue@system", transitionNote: "blocker qi-x wake attempted; delivery=delivered" });
    expect(log.lastMeaningfulOf(Q)).toEqual({ id: moved.transitionId, at: storedTimeOf(moved.tsText) });
  });

  it("motionAfterClaim counts the transitions after the claim, never the claim note itself", () => {
    const db = database();
    const log = new SqliteQueueTransitions(db);
    expect(log.motionAfterClaim(Q, EPOCH)).toBe(0);
    log.append({ qitemId: Q, state: "in-progress", actorSession: "owner@rig-a", transitionNote: "claimed" });
    log.append({ qitemId: Q, state: "in-progress", actorSession: "owner@rig-a", transitionNote: "progress" });
    log.append({ qitemId: Q, state: "in-progress", actorSession: "owner@rig-a", transitionNote: "more" });
    expect(log.motionAfterClaim(Q, EPOCH)).toBe(2);
    expect(log.motionAfterClaim(Q, parseInstant("2999-01-01T00:00:00.000Z"))).toBe(0);
    expect(log.motionAfterClaim(Q2, EPOCH)).toBe(0);
    const later = log.append({ qitemId: Q, state: "in-progress", actorSession: "owner@rig-a", transitionNote: "after" });
    expect(log.motionAfterClaim(Q, parseInstant(later.tsText)), "a transition AT the claim time is not after it").toBe(0);
  });

  it("listForStory is every named qitem's transitions in time then id order, with the note and the closure reason", () => {
    const db = database();
    const log = new SqliteQueueTransitions(db);
    const a = log.append({ qitemId: Q, state: "pending", actorSession: "a@rig-a" });
    const b = log.append({ qitemId: Q2, state: "done", actorSession: "b@rig-a", transitionNote: "finished", closureReason: "no-follow-on" });
    log.append({ qitemId: mintQitemId("qi-other"), state: "pending", actorSession: "c@rig-a" });
    expect(log.listForStory([Q, Q2]).map((t) => [t.qitemId, t.state, t.transitionNote, t.actorSession, t.closureReason])).toEqual([
      [Q, "pending", null, "a@rig-a", null],
      [Q2, "done", "finished", "b@rig-a", "no-follow-on"],
    ]);
    expect(a.transitionId).toBeLessThan(b.transitionId);
    expect(log.listForStory([])).toEqual([]);
  });

  it("orders story transitions by instant across SQLite and ISO spellings", () => {
    const db = database();
    const log = new SqliteQueueTransitions(db);
    const later = log.append({ qitemId: Q, state: "pending", actorSession: "a@rig-a" });
    const earlier = log.append({ qitemId: Q2, state: "pending", actorSession: "b@rig-a" });
    const setTime = db.prepare("UPDATE queue_transitions SET ts = ? WHERE transition_id = ?");
    setTime.run("2026-11-24 12:00:00", later.transitionId);
    setTime.run("2026-11-24T11:00:00.000Z", earlier.transitionId);
    expect(log.listForStory([Q, Q2]).map((row) => row.qitemId)).toEqual([Q2, Q]);
  });

  it("selects the latest transition by instant before applying the recent feed limit", () => {
    const db = database();
    const log = new SqliteQueueTransitions(db);
    const insert = db.prepare(`INSERT INTO queue_items
      (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body)
      VALUES (?, ?, ?, 'sender@rig-a', 'owner@rig-a', 'in-progress', 'ordering')`);
    for (const [id, time] of [[Q, "2026-11-24T11:00:00.000Z"], [Q2, "2026-11-24 12:00:00"]] as const) {
      insert.run(id, time, time);
      log.append({ qitemId: id, state: "pending", actorSession: "sender@rig-a" });
      const claim = log.append({ qitemId: id, state: "in-progress", actorSession: "owner@rig-a" });
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE transition_id = ?").run(time, claim.transitionId);
    }
    expect(log.listRecent({ kind: "rig", rig: "rig-a" }, 1).map((row) => row.qitemId)).toEqual([Q2]);
    expect(log.listRecent({ kind: "rig", rig: "rig-a" }, 2).map((row) => row.qitemId)).toEqual([Q, Q2]);
  });

  it.each(["whoami", "delivered"] as const)("orders %s queue rows by stored instant before the limit", (view) => {
    const db = database();
    const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const insert = db.prepare(`INSERT INTO queue_items
      (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body, human_intent)
      VALUES (?, ?, ?, 'sender@rig-a', 'human@kernel', 'pending', 'ordering', 'update')`);
    for (const [id, time] of [[Q, "2026-11-24T11:00:00.000Z"], [Q2, "2026-11-24 12:00:00"]] as const) {
      insert.run(id, time, time);
      const receipt = sqliteQueuePorts(db).transitions.append({ qitemId: id, state: "pending", actorSession: "sender@rig-a", transitionNote: "slack-owner-notification-posted receipt" });
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE transition_id = ?").run(time, receipt.transitionId);
    }
    const rows = view === "whoami" ? repo.whoami("human@kernel", { recentLimit: 1 }).asDestination.recent : repo.listDeliveredHumanUpdates({ limit: 1 });
    expect(rows.map((row) => row.qitemId)).toEqual([Q2]);
  });

  it("a store without the transition table answers empty, whether the table went before the port was built or after", () => {
    const db = database();
    const early = new SqliteQueueTransitions(db);
    db.exec("DROP TABLE queue_transitions");
    const late = new SqliteQueueTransitions(db);
    for (const log of [early, late]) {
      expect(log.lastMeaningfulOf(Q)).toBeNull();
      expect(log.motionAfterClaim(Q, EPOCH)).toBe(0);
      expect(log.listForStory([Q])).toEqual([]);
    }
  });

  it("a transition table that exists but cannot be read throws, so a caller can name the failure", () => {
    const db = database();
    db.exec("DROP TABLE queue_transitions");
    db.exec("CREATE TABLE queue_transitions (transition_id INTEGER)");
    const log = new SqliteQueueTransitions(db);
    expect(() => log.lastMeaningfulOf(Q)).toThrow(/no such column/);
    expect(() => log.motionAfterClaim(Q, EPOCH)).toThrow(/no such column/);
    expect(() => log.listForStory([Q])).toThrow(/no such column/);
  });
});

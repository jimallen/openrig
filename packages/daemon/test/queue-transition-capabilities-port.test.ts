import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { outboxTargetNodeSchema } from "../src/db/migrations/135_outbox_target_node.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeQueueRepositoryFromPorts, sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach((db) => { if (db.open) db.close(); }); });

const humanRegistry = {
  ok: true as const,
  entities: [
    {
      entityId: "human-founder",
      class: "human" as const,
      displayName: "Founder",
      address: "human-founder@external",
      connectorBindings: [
        {
          kind: "slack" as const,
          connectorRef: "primary",
          secretsRef: "env:SLACK_BOT_TOKEN",
          role: "primary" as const,
          handle: "UFOUNDER",
        },
      ],
      prefs: { deliveryClass: "A" as const },
    },
  ],
};

function makeSchemaDb(kind: "pre-transition" | "pre-provenance" | "current") {
  const db = createDb();
  opened.push(db);
  const migrations = [
    coreSchema,
    eventsSchema,
    queueItemsSchema,
    ...(kind === "pre-transition" ? [] : [queueTransitionsSchema]),
    outboxEntriesSchema,
    outboxTargetNodeSchema,
  ];
  migrate(db, migrations);
  if (kind === "current") {
    db.exec(`
      ALTER TABLE queue_transitions ADD COLUMN identity_provenance TEXT;
      ALTER TABLE queue_transitions ADD COLUMN owner_notification_kind TEXT;
      ALTER TABLE queue_transitions ADD COLUMN owner_notification_level TEXT;
    `);
  }
  const bus = new EventBus(new SqliteRigEventLog(db));
  const ports = sqliteQueuePorts(db);
  const repo = composeQueueRepositoryFromPorts(db, bus, ports, { clock: systemClock, monotonicClock: nodeMonotonicClock, loadHumanRegistry: () => humanRegistry });
  return { db, bus, ports, repo };
}

describe("Queue transition features (workspaces-qbgv / 5xjn)", () => {
  it("keeps transition schema facts off the domain port and out of QueueRepository", () => {
    const port = readFileSync(new URL("../src/domain/queue-transition-log.ts", import.meta.url), "utf8");
    const repo = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");

    expect(port.split("\n").length).toBeGreaterThan(0);
    expect(repo.split("\n").length).toBeGreaterThan(0);

    expect(port).not.toContain("constructionCapabilities");
    expect(port).not.toContain("TransitionConstructionCapabilities");
    expect(port).toContain("offers(feature: QueueTransitionFeature): boolean");
    expect(port).toContain("hasReplyThreadChoice(note: string, actor: string): boolean");
    expect(port).not.toContain("requireNoProvenance");

    expect(repo).not.toContain("constructionCapabilities");
    expect(repo).not.toContain("hasQueueTransitionsTable");
    expect(repo).not.toContain("hasTransitionProvenanceColumn");
    expect(repo).not.toContain("hasOwnerNotificationColumns");
    expect(repo).not.toMatch(/PRAGMA\s+table_info\(queue_transitions\)/i);
    expect(repo).toContain("this.transitionLog.offers(");
  });

  it("caches transition-history from exactly one construction probe and propagates probe failures", () => {
    const absentDb = createDb();
    opened.push(absentDb);
    const absentPrepare = vi.spyOn(absentDb, "prepare");
    const absent = new SqliteQueueTransitions(absentDb);
    expect(absentPrepare.mock.calls.filter(([sql]) => sql === "PRAGMA table_info(queue_transitions)")).toHaveLength(1);
    expect(absent.offers("transition-history")).toBe(false);
    absentDb.exec("CREATE TABLE queue_transitions (transition_id INTEGER)");
    expect(absent.offers("transition-history")).toBe(false);
    expect(absentPrepare.mock.calls.filter(([sql]) => sql === "PRAGMA table_info(queue_transitions)")).toHaveLength(1);

    const presentDb = createDb();
    opened.push(presentDb);
    presentDb.exec("CREATE TABLE queue_transitions (transition_id INTEGER, identity_provenance TEXT, owner_notification_kind TEXT, owner_notification_level TEXT)");
    const presentPrepare = vi.spyOn(presentDb, "prepare");
    const present = new SqliteQueueTransitions(presentDb);
    expect(presentPrepare.mock.calls.filter(([sql]) => sql === "PRAGMA table_info(queue_transitions)")).toHaveLength(1);
    expect(present.offers("transition-history")).toBe(true);
    presentDb.exec("DROP TABLE queue_transitions");
    expect(present.offers("transition-history")).toBe(true);
    expect(presentPrepare.mock.calls.filter(([sql]) => sql === "PRAGMA table_info(queue_transitions)")).toHaveLength(1);

    const failingDb = createDb();
    opened.push(failingDb);
    const failPrepare = vi.spyOn(failingDb, "prepare").mockImplementation(() => {
      throw new Error("transition probe failed");
    });
    expect(() => new SqliteQueueTransitions(failingDb)).toThrow("transition probe failed");
    failPrepare.mockRestore();
    failingDb.close();
    expect(() => new SqliteQueueTransitions(failingDb)).toThrow();
  });

  it("never asks transitionLog.offers during QueueRepository construction", () => {
    const db = createDb();
    opened.push(db);
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, outboxEntriesSchema, outboxTargetNodeSchema]);
    const bus = new EventBus(new SqliteRigEventLog(db));
    const ports = sqliteQueuePorts(db);
    const offersSpy = vi.spyOn(ports.transitions, "offers");
    composeQueueRepositoryFromPorts(db, bus, ports, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    expect(offersSpy).not.toHaveBeenCalled();
  });

  it("preserves byte-identical isReplyToThread outcomes across pre-transition, pre-provenance, and current schemas", () => {
    const preTransition = makeSchemaDb("pre-transition");
    expect(preTransition.repo.isReplyToThread("1.1")).toBe(false);

    const preProvenance = makeSchemaDb("pre-provenance");
    const insertLegacy = preProvenance.db.prepare(
      "INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, ?, ?, ?)",
    );
    insertLegacy.run("q1", "2026-01-01T00:00:00.000Z", "pending", "daemon@kernel", "slack-reply-to-choice kind=thread thread_ts=1.1");
    insertLegacy.run("q2", "2026-01-01T00:00:00.000Z", "pending", "daemon@kernel", "slack-reply-to-choice kind=thread thread_ts=2.2 channel=C1");
    insertLegacy.run("q3", "2026-01-01T00:00:00.000Z", "pending", "other@rig", "slack-reply-to-choice kind=thread thread_ts=3.3");
    expect(preProvenance.repo.isReplyToThread("1.1")).toBe(true);
    expect(preProvenance.repo.isReplyToThread("2.2")).toBe(true);
    expect(preProvenance.repo.isReplyToThread("2.20")).toBe(false);
    expect(preProvenance.repo.isReplyToThread("3.3")).toBe(false);

    const current = makeSchemaDb("current");
    const insertCurrent = current.db.prepare(
      "INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, transition_note, identity_provenance) VALUES (?, ?, ?, ?, ?, ?)",
    );
    insertCurrent.run("q1", "2026-01-01T00:00:00.000Z", "pending", "daemon@kernel", "slack-reply-to-choice kind=thread thread_ts=1.1", null);
    insertCurrent.run("q2", "2026-01-01T00:00:00.000Z", "pending", "daemon@kernel", "slack-reply-to-choice kind=thread thread_ts=2.2 channel=C1", null);
    insertCurrent.run("q3", "2026-01-01T00:00:00.000Z", "pending", "daemon@kernel", "slack-reply-to-choice kind=thread thread_ts=4.4", "transport:v1");
    expect(current.repo.isReplyToThread("1.1")).toBe(true);
    expect(current.repo.isReplyToThread("2.2")).toBe(true);
    expect(current.repo.isReplyToThread("2.20")).toBe(false);
    expect(current.repo.isReplyToThread("4.4")).toBe(false);
  });

  it("preserves byte-identical deliveryOutcomeFor and humanNotificationPostedThisEpisode outcomes across schemas", () => {
    const oldTs = "2020-01-01T00:00:00.000Z";
    const id = mintQitemId("qitem-delivery-matrix");

    const preTransition = makeSchemaDb("pre-transition");
    preTransition.db.prepare(`
      INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, last_nudge_result)
      VALUES (?, ?, ?, 'alice@rig', 'human-founder@external', 'pending', 'routine', 'hello', 'gateway-owned:slack')
    `).run(id, oldTs, oldTs);
    const preItemSpy = vi.spyOn(preTransition.ports.items, "itemById");
    expect(preTransition.repo.deliveryOutcomeFor(id)).toBeNull();
    expect(preItemSpy).not.toHaveBeenCalled();
    expect(preTransition.repo.humanNotificationPostedThisEpisode(id)).toBe(false);

    const preProvenance = makeSchemaDb("pre-provenance");
    preProvenance.db.prepare(`
      INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, last_nudge_result)
      VALUES (?, ?, ?, 'alice@rig', 'human-founder@external', 'pending', 'routine', 'hello', 'gateway-owned:slack')
    `).run(id, oldTs, oldTs);
    expect(preProvenance.repo.humanNotificationPostedThisEpisode(id)).toBe(false);
    expect(preProvenance.repo.deliveryOutcomeFor(id)).toMatchObject({ outcome: "never-posted" });

    const current = makeSchemaDb("current");
    current.db.prepare(`
      INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, last_nudge_result)
      VALUES (?, ?, ?, 'alice@rig', 'human-founder@external', 'pending', 'routine', 'hello', 'gateway-owned:slack')
    `).run(id, oldTs, oldTs);
    expect(current.repo.deliveryOutcomeFor(id)).toMatchObject({ outcome: "never-posted" });
    expect(current.repo.humanNotificationPostedThisEpisode(id)).toBe(false);

    const ownerInfo = current.db.prepare(`
      INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, transition_note, owner_notification_kind, owner_notification_level)
      VALUES (?, ?, 'pending', 'alice@rig', 'created', 'human-required', 'OWNER')
    `).run(id, oldTs);
    const ownerId = Number(ownerInfo.lastInsertRowid);
    current.db.prepare(`
      INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, transition_note)
      VALUES (?, ?, 'pending', 'gateway@kernel', ?)
    `).run(id, oldTs, `slack-owner-notification-posted notification_key=${id}:${String(ownerId)}`);
    expect(current.repo.deliveryOutcomeFor(id)).toMatchObject({ outcome: "posted" });
    expect(current.repo.humanNotificationPostedThisEpisode(id)).toBe(true);
  });

  it("preserves byte-identical recordClosureOverdue strategy across pre-transition and current schemas", () => {
    const id = mintQitemId("qitem-overdue-matrix");
    const realNow = Date.now();
    const utcDayStart = Date.parse(`${new Date(realNow).toISOString().slice(0, 10)}T00:00:00.000Z`);
    const claimTime = new Date(Math.max(utcDayStart, realNow - 5 * 60_000)).toISOString();
    const createdTime = new Date(Date.parse(claimTime) - 60_000).toISOString();
    const overdueNow = new Date(realNow).toISOString();

    const preTransition = makeSchemaDb("pre-transition");
    preTransition.db.prepare(`
      INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, closure_required_at, claimed_at)
      VALUES (?, ?, ?, 'alice@rig', 'bob@rig', 'in-progress', 'routine', 'work', ?, ?)
    `).run(id, createdTime, createdTime, claimTime, claimTime);
    const preAppend = vi.spyOn(preTransition.ports.transitions, "append");
    const preOverdue = vi.spyOn(preTransition.ports.transitions, "closureOverdueTimesOf");
    expect(preTransition.repo.recordClosureOverdue(id, { now: overdueNow })?.type).toBe("qitem.closure_overdue");
    expect(preTransition.repo.recordClosureOverdue(id, { now: overdueNow })).toBeNull();
    expect(preAppend).not.toHaveBeenCalled();
    expect(preOverdue).not.toHaveBeenCalled();

    const current = makeSchemaDb("current");
    current.db.prepare(`
      INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, closure_required_at, claimed_at)
      VALUES (?, ?, ?, 'alice@rig', 'bob@rig', 'in-progress', 'routine', 'work', ?, ?)
    `).run(id, createdTime, createdTime, claimTime, claimTime);
    const currentAppend = vi.spyOn(current.ports.transitions, "append");
    const currentLegacy = vi.spyOn(current.ports.transitions, "hasLegacyClosureOverdue");
    expect(current.repo.recordClosureOverdue(id, { now: overdueNow })?.type).toBe("qitem.closure_overdue");
    expect(currentAppend).toHaveBeenCalledOnce();
    expect(current.repo.recordClosureOverdue(id, { now: overdueNow })).toBeNull();
    expect(currentAppend).toHaveBeenCalledOnce();
    expect(currentLegacy).not.toHaveBeenCalled();
  });
});

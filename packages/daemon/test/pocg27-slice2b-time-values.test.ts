import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { nodeExecutionViewFiles } from "../src/adapters/node-execution-view-files.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";
import { SqliteCustomViews, SqliteViewChangeEventSink } from "../src/adapters/sqlite-custom-views.js";
import { SqliteExecutionViewSessions } from "../src/adapters/sqlite-execution-view-sessions.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { sqliteQueuePorts, composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { EventBus } from "../src/domain/event-bus.js";
import { buildExecutionView } from "../src/domain/execution-view.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { readWaitingView, type WaitingSources } from "../src/domain/queue/queue-waiting.js";
import { ViewProjector } from "../src/domain/view-projector.js";
import { WorkflowSpecCache } from "../src/domain/workflow/workflow-spec-cache.js";
import { InvalidTimeValueError, parseInstant, storedTimeOf } from "../src/domain/time-values.js";
import { DEFAULT_SETTINGS } from "../src/domain/user-settings/settings-store.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) if (db.open) db.close();
});

function readPortMethod(relPath: string, interfaceName: string, methodName: string): {
  params: Record<string, string>;
  returnType: string;
} {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true);
  let found: { params: Record<string, string>; returnType: string } | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === interfaceName) {
      for (const member of node.members) {
        if (ts.isMethodSignature(member) && ts.isIdentifier(member.name) && member.name.text === methodName) {
          const params: Record<string, string> = {};
          for (const p of member.parameters) {
            if (ts.isIdentifier(p.name) && p.type) params[p.name.text] = p.type.getText(sf);
          }
          found = { params, returnType: member.type ? member.type.getText(sf) : "" };
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!found) throw new Error(`${interfaceName}.${methodName} not found in ${relPath}`);
  return found;
}

describe("workspaces-pocg.27 Slice 2b: QueueTransitions time value objects", () => {
  it("pins all 3 QueueTransitions time types to StoredTime / Instant", () => {
    const file = "../src/domain/queue-transition-log.ts";
    expect(readPortMethod(file, "QueueTransitions", "lastMeaningfulOf").returnType).toBe("{ id: number; at: StoredTime } | null");
    expect(readPortMethod(file, "QueueTransitions", "motionAfterClaim").params["claimedAt"]).toBe("Instant");
    expect(readPortMethod(file, "QueueTransitions", "hasLegacyClosureOverdue").params["since"]).toBe("Instant");
  });

  it("negative controls: parseInstant rejects missing, unparseable, and non-canonical strings", () => {
    for (const bad of ["", "not-a-date", "2026-05-04T10:04:00Z", "2026-05-04 10:04:00", "2026-05-04T12:04:00+02:00"]) {
      expect(() => parseInstant(bad), bad).toThrow(InvalidTimeValueError);
    }
  });

  it("SqliteQueueTransitions.lastMeaningfulOf returns StoredTime across canonical, non-canonical, and damaged ts rows", () => {
    const db = createDb();
    opened.push(db);
    db.exec(`CREATE TABLE queue_transitions (
      transition_id INTEGER PRIMARY KEY AUTOINCREMENT,
      qitem_id TEXT NOT NULL,
      ts TEXT NOT NULL,
      state TEXT NOT NULL,
      transition_note TEXT,
      actor_session TEXT NOT NULL
    );`);
    const insert = db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, actor_session) VALUES (?, ?, 'in-progress', 'worker@rig')");
    const cases: [string, string, string | null][] = [
      ["q-canon", "2026-05-04T10:04:00.250Z", "2026-05-04T10:04:00.250Z"],
      ["q-noms", "2026-05-04T10:04:00Z", "2026-05-04T10:04:00.000Z"],
      ["q-sqlite", "2026-05-04 10:04:00", "2026-05-04T10:04:00.000Z"],
      ["q-empty", "", null],
      ["q-bad", "not-a-date", null],
      ["q-offset", "2026-05-04T12:04:00+02:00", null],
    ];
    const log = new SqliteQueueTransitions(db);
    expect(log.lastMeaningfulOf(qitemId("q-missing"))).toBeNull();
    for (const [id, rawTs, expectedAt] of cases) {
      const info = insert.run(id, rawTs);
      expect(log.lastMeaningfulOf(qitemId(id)), id).toEqual({
        id: Number(info.lastInsertRowid),
        at: { at: expectedAt === null ? null : parseInstant(expectedAt), text: rawTs },
      });
    }
  });

  it("SqliteQueueTransitions.motionAfterClaim compares canonical Instant against stored transition times", () => {
    const db = createDb();
    opened.push(db);
    db.exec(`CREATE TABLE queue_transitions (
      transition_id INTEGER PRIMARY KEY AUTOINCREMENT,
      qitem_id TEXT NOT NULL,
      ts TEXT NOT NULL,
      state TEXT NOT NULL,
      transition_note TEXT,
      actor_session TEXT NOT NULL
    );`);
    const insert = db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, transition_note, actor_session) VALUES (?, ?, 'in-progress', ?, 'worker@rig')");
    insert.run("q-1", "2026-05-04T10:00:00.000Z", "claimed");
    insert.run("q-1", "2026-05-04T10:00:00.000Z", "at-claim");
    insert.run("q-1", "2026-05-04T10:05:00.000Z", "after-canon");
    insert.run("q-1", "2026-05-04T10:06:00Z", "after-noms");
    insert.run("q-1", "2026-05-04 10:07:00", "after-sqlite");
    insert.run("q-1", "not-a-date", "damaged");
    insert.run("q-1", "2026-05-04T09:59:59.999Z", "before");

    const log = new SqliteQueueTransitions(db);
    expect(log.motionAfterClaim(qitemId("q-1"), parseInstant("2026-05-04T10:00:00.000Z"))).toBe(3);
    expect(log.motionAfterClaim(qitemId("q-1"), parseInstant("2026-05-04T10:07:00.000Z"))).toBe(0);
  });

  it("QueueRepository.recordClosureOverdue on legacy schema normalizes canonical, no-ms, SQLite-UTC, and UTC-offset claimSince (one record across repeated ticks) and skips empty/unparseable inputs", () => {
    const cases: { label: string; claimedAt: string; expectedQuery: string | null; expectedDeduped: boolean }[] = [
      { label: "canonical", claimedAt: "2026-01-01T09:30:00.000Z", expectedQuery: "2026-01-01T09:30:00.000Z", expectedDeduped: true },
      { label: "no-ms ISO", claimedAt: "2026-01-01T09:30:00Z", expectedQuery: "2026-01-01T09:30:00.000Z", expectedDeduped: true },
      { label: "SQLite UTC", claimedAt: "2026-01-01 09:30:00", expectedQuery: "2026-01-01T09:30:00.000Z", expectedDeduped: true },
      { label: "offset +02:00", claimedAt: "2026-01-01T11:30:00+02:00", expectedQuery: "2026-01-01T09:30:00.000Z", expectedDeduped: true },
      { label: "offset -05:00 with ms", claimedAt: "2026-01-01T04:30:00.500-05:00", expectedQuery: "2026-01-01T09:30:00.500Z", expectedDeduped: true },
      { label: "empty", claimedAt: "", expectedQuery: null, expectedDeduped: false },
      { label: "unparseable", claimedAt: "not-a-date", expectedQuery: null, expectedDeduped: false },
      { label: "impossible calendar offset", claimedAt: "2026-02-30T11:30:00+02:00", expectedQuery: null, expectedDeduped: false },
    ];

    for (const tc of cases) {
      const db = createDb();
      opened.push(db);
      migrate(db, ALL_MIGRATIONS);
      db.exec("DROP TABLE queue_transitions;");
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const repo = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const id = qitemId("qitem-legacy-s2b");
      db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, claimed_at, closure_required_at)
        VALUES (?, '2026-01-01T09:00:00.000Z', '2026-01-01T09:00:00.000Z', 'a@r', 'b@r', 'in-progress', 'normal', 'work', ?, '2026-01-01T09:45:00.000Z')`)
        .run(id, tc.claimedAt);
      db.prepare("INSERT INTO events (type, payload, created_at) VALUES ('qitem.closure_overdue', ?, '2026-01-01 10:00:00')")
        .run(JSON.stringify({ qitemId: id }));

      const spy = vi.spyOn(repo.transitionLog, "hasLegacyClosureOverdue");
      const emitted = repo.recordClosureOverdue(id, { now: "2026-01-01T10:30:00.000Z" });
      if (tc.expectedQuery === null) {
        expect(spy, tc.label).not.toHaveBeenCalled();
      } else {
        expect(spy, tc.label).toHaveBeenCalledWith(id, tc.expectedQuery);
      }
      expect(emitted === null, tc.label).toBe(tc.expectedDeduped);
    }

    // Repeated stuck-sweep ticks on a legacy DB with UTC-offset claimSince emit exactly ONE qitem.closure_overdue record.
    const db = createDb();
    opened.push(db);
    migrate(db, ALL_MIGRATIONS);
    db.exec("DROP TABLE queue_transitions;");
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const repo = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const id = qitemId("qitem-legacy-offset-ticks");
    db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, claimed_at, closure_required_at)
      VALUES (?, '2026-01-01T09:00:00.000Z', '2026-01-01T09:00:00.000Z', 'a@r', 'b@r', 'in-progress', 'normal', 'work', '2026-01-01T11:30:00+02:00', '2026-01-01T09:45:00.000Z')`)
      .run(id);
    const first = repo.recordClosureOverdue(id, { now: "2026-01-01T10:30:00.000Z" });
    const second = repo.recordClosureOverdue(id, { now: "2026-01-01T10:35:00.000Z" });
    expect(first).not.toBeNull();
    expect(second).toBeNull();
    const countRow = db.prepare("SELECT count(*) AS n FROM events WHERE type = 'qitem.closure_overdue'").get();
    expect(countRow).toEqual({ n: 1 });
  });

  it("buildExecutionView skips motionAfterClaim and treats post-claim motion as 0 when claimed_at is null or unreadable", async () => {
    const db = createDb();
    opened.push(db);
    migrate(db, ALL_MIGRATIONS);
    const ports = sqliteQueuePorts(db);
    const insertItem = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tags, body, claimed_at)
      VALUES (?, '2026-05-04T09:00:00.000Z', '2026-05-04T09:00:00.000Z', 'cos@r', 'impl@r', 'in-progress', 'normal', '["mission:m1","slice:s1"]', 'work', ?)`);
    insertItem.run("qitem-ev-null", null);
    insertItem.run("qitem-ev-bad", "not-a-date");
    const insertTrans = db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, transition_note, actor_session) VALUES (?, '2026-05-04T10:00:00.000Z', 'in-progress', 'progress', 'impl@r')");
    insertTrans.run("qitem-ev-null");
    insertTrans.run("qitem-ev-bad");

    const motionSpy = vi.spyOn(ports.transitions, "motionAfterClaim");
    const doc = await buildExecutionView({
      repository: createNodeWorkspaceRepository(),
      sessions: new SqliteExecutionViewSessions(db),
      files: nodeExecutionViewFiles,
      watchdogJobs: ports.watchdogJobs,
      queueItems: ports.items,
      queueWakes: ports.wakes,
      queueTransitions: ports.transitions,
      workflowInstances: new SqliteWorkflowInstances(db),
      specCache: new WorkflowSpecCache(new SqliteWorkflowSpecs(db), nodeLifecycleFiles, clockFrom(() => new Date())),
      slicesRoot: () => null,
      rigsRoot: () => "/nonexistent",
      clock: queueClock(() => new Date("2026-05-04T10:30:00.000Z")),
    }, { mission: "m1" });

    expect(motionSpy).not.toHaveBeenCalled();
    expect(Array.isArray(doc["q1_lanes"]) ? doc["q1_lanes"].length : 0).toBe(2);
  });

  it("ViewProjector pickup view skips motionAfterClaim and reports post_claim_motion=0 when claimed_at is null or unreadable", () => {
    const db = createDb();
    opened.push(db);
    migrate(db, ALL_MIGRATIONS);
    const ports = sqliteQueuePorts(db);
    db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, claimed_at)
      VALUES ('qitem-vp-bad', '2026-05-04T09:00:00.000Z', '2026-05-04T09:00:00.000Z', 'cos@r', 'impl@r', 'in-progress', 'normal', 'work', 'not-a-date')`).run();
    db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, transition_note, actor_session) VALUES ('qitem-vp-bad', '2026-05-04T10:00:00.000Z', 'in-progress', 'progress', 'impl@r')").run();

    const motionSpy = vi.spyOn(ports.transitions, "motionAfterClaim");
    const projector = new ViewProjector(new SqliteCustomViews(db), ports.transitions, ports.items, new SqliteViewChangeEventSink(db), {
      clock: { now: () => parseInstant("2026-05-04T10:30:00.000Z") },
    });
    const res = projector.show("pickup");
    expect(motionSpy).not.toHaveBeenCalled();
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toMatchObject({ qitem_id: "qitem-vp-bad", post_claim_motion: 0 });

    // Also cover a pickup row whose claimedAt.at is null from empty/missing stored text.
    vi.spyOn(ports.items, "pickupQueueItemsForView").mockReturnValueOnce([{
      qitemId: qitemId("qitem-vp-empty"),
      sourceSession: "cos@r",
      destinationSession: "impl@r",
      state: "in-progress",
      claimedAt: storedTimeOf(""),
      lastHeartbeat: null,
      updatedAt: storedTimeOf("2026-05-04T09:00:00.000Z"),
    }]);
    db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, transition_note, actor_session) VALUES ('qitem-vp-empty', '2026-05-04T10:00:00.000Z', 'in-progress', 'progress', 'impl@r')").run();
    const resEmpty = projector.show("pickup");
    expect(motionSpy).not.toHaveBeenCalled();
    expect(resEmpty.rows).toHaveLength(1);
    expect(resEmpty.rows[0]).toMatchObject({ qitem_id: "qitem-vp-empty", post_claim_motion: 0 });
  });

  it("readWaitingView keeps lastMeaningfulChange.at byte-identical for canonical and damaged StoredTime", () => {
    const id = qitemId("qitem-wait-s2b");
    const makeSources = (rawAt: string): WaitingSources => ({ clock: queueClock(() => new Date()),
      items: {
        waitingItemOf: () => ({
          qitemId: id, sourceSession: "lead@rig", destinationSession: "impl@rig",
          state: "in-progress", blockedOn: null, closureRequiredAt: null,
          tsCreated: storedTimeOf("2026-05-04T09:00:00.000Z"),
        }),
      },
      transitions: {
        lastMeaningfulOf: () => ({ id: 42, at: storedTimeOf(rawAt) }),
        lastReturnToPendingOf: () => null,
      },
      wakes: { armedWakeRefsOf: () => [] },
      jobs: { getById: () => null },
      recoveryOwner: () => null,
    });

    const canonView = readWaitingView(makeSources("2026-05-04T10:04:00.250Z"), id, undefined, DEFAULT_SETTINGS);
    expect(canonView?.lastMeaningfulChange).toEqual({ id: 42, at: "2026-05-04T10:04:00.250Z" });

    const damagedView = readWaitingView(makeSources("not-a-date"), id, undefined, DEFAULT_SETTINGS);
    expect(damagedView?.lastMeaningfulChange).toEqual({ id: 42, at: "not-a-date" });
  });
});

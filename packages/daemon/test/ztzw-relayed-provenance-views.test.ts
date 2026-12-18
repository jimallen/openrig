import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
import { clockReading } from "./helpers/clock-reading.js";
// workspaces-ztzw: Mission Control action & queue transition view models carry identityProvenance so CLI and TUI
// surfaces distinguish relayed (relay:v1, asserted one hop away and never verified here) from local actions.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { missionControlActionsSchema } from "../src/db/migrations/037_mission_control_actions.js";
import { rigArchiveSchema } from "../src/db/migrations/042_rig_archive.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { SqliteMissionControlActionStore } from "../src/adapters/sqlite-mission-control-action-store.js";
import { SqliteMissionControlAuditSearch } from "../src/adapters/sqlite-mission-control-audit-search.js";
import { SqliteMissionControlWriteStore } from "../src/adapters/sqlite-mission-control-write-store.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { sqliteQueuePorts, composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSliceDetailRigs } from "../src/adapters/sqlite-slice-detail-rigs.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { SqliteWorkflowStepTrails } from "../src/adapters/sqlite-workflow-step-trails.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";
import { nodeReviewFiles } from "../src/adapters/node-review-files.js";
import { nodeSliceIndexerFiles } from "../src/adapters/node-slice-indexer-files.js";
import { EventBus } from "../src/domain/event-bus.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { SliceDetailProjector } from "../src/domain/slices/slice-detail-projector.js";
import { WorkflowSpecCache } from "../src/domain/workflow/workflow-spec-cache.js";
import { projectRecentTransitions, type RecentQueueTransitionFact } from "../src/domain/queue-transition-log.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { parseInstant } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

const dbs: Database.Database[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fullDb(): Database.Database {
  const db = createDb();
  dbs.push(db);
  migrate(db, ALL_MIGRATIONS);
  return db;
}

function preProvenanceDb(): Database.Database {
  const db = createDb();
  dbs.push(db);
  migrate(db, [
    coreSchema,
    eventsSchema,
    queueItemsSchema,
    queueTransitionsSchema,
    missionControlActionsSchema,
    rigArchiveSchema,
    queueItemSummarySchema,
  ]);
  return db;
}

describe("workspaces-ztzw: daemon view models carry identityProvenance", () => {
  it("SqliteMissionControlAuditSearch.actionsOn carries relay:v1 and transport:v1 and omits NULL; degrades cleanly on pre-065 DB", () => {
    const db = fullDb();
    db.pragma("foreign_keys = OFF");
    const insert = db.prepare(
      `INSERT INTO mission_control_actions
         (action_id, action_verb, qitem_id, actor_session, acted_at, reason, identity_provenance)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run("act-local", "annotate", "q-ztzw", "local-op@rig-a", "2026-12-06T10:00:00.000Z", "local note", "transport:v1");
    insert.run("act-relayed", "approve", "q-ztzw", "peer-op@peer-rig@sparky", "2026-12-06T10:01:00.000Z", "relayed sign-off", "relay:v1");
    insert.run("act-null", "annotate", "q-ztzw", "legacy-op@rig-a", "2026-12-06T10:02:00.000Z", "legacy", null);

    const search = new SqliteMissionControlAuditSearch(db);
    const oldest = search.actionsOnQitemsOldestFirst(["q-ztzw"]);
    expect(oldest.map((r) => [r.actionId, r.identityProvenance])).toEqual([
      ["act-local", "transport:v1"],
      ["act-relayed", "relay:v1"],
      ["act-null", undefined],
    ]);
    expect("identityProvenance" in must(oldest[2])).toBe(false);

    const newest = search.actionsOnQitemsNewestFirst(["q-ztzw"]);
    expect(newest.map((r) => [r.actionId, r.identityProvenance])).toEqual([
      ["act-null", undefined],
      ["act-relayed", "relay:v1"],
      ["act-local", "transport:v1"],
    ]);

    const legacy = preProvenanceDb();
    legacy.pragma("foreign_keys = OFF");
    legacy.prepare(
      `INSERT INTO mission_control_actions (action_id, action_verb, qitem_id, actor_session, acted_at, reason)
       VALUES ('act-old', 'annotate', 'q-old', 'op@rig-a', '2026-12-06T10:00:00.000Z', 'old')`,
    ).run();
    const legacyRows = new SqliteMissionControlAuditSearch(legacy).actionsOnQitemsOldestFirst(["q-old"]);
    expect(legacyRows).toHaveLength(1);
    expect("identityProvenance" in must(legacyRows[0])).toBe(false);
  });

  it("SqliteQueueTransitions.listForStory carries relay:v1 and transport:v1 and omits NULL; degrades cleanly on pre-067 DB", () => {
    const db = fullDb();
    db.pragma("foreign_keys = OFF");
    const q = mintQitemId("q-story-ztzw");
    const insert = db.prepare(
      `INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, identity_provenance)
       VALUES (?, ?, ?, ?, ?)`,
    );
    insert.run(q, "2026-12-06T10:00:00.000Z", "pending", "local-op@rig-a", "transport:v1");
    insert.run(q, "2026-12-06T10:01:00.000Z", "handed-off", "peer-op@peer-rig@sparky", "relay:v1");
    insert.run(q, "2026-12-06T10:02:00.000Z", "done", "legacy@rig-a", null);

    const log = new SqliteQueueTransitions(db);
    const story = log.listForStory([q]);
    expect(story.map((r) => [r.actorSession, r.identityProvenance])).toEqual([
      ["local-op@rig-a", "transport:v1"],
      ["peer-op@peer-rig@sparky", "relay:v1"],
      ["legacy@rig-a", undefined],
    ]);
    expect("identityProvenance" in must(story[2])).toBe(false);

    const legacy = preProvenanceDb();
    legacy.pragma("foreign_keys = OFF");
    legacy.prepare(
      `INSERT INTO queue_transitions (qitem_id, ts, state, actor_session)
       VALUES (?, '2026-12-06T10:00:00.000Z', 'pending', 'op@rig-a')`,
    ).run(q);
    const legacyStory = new SqliteQueueTransitions(legacy).listForStory([q]);
    expect(legacyStory).toHaveLength(1);
    expect("identityProvenance" in must(legacyStory[0])).toBe(false);
  });

  it("SliceDetailProjector carries identityProvenance onto decisions.rows and story.events (both mission_control.* and transition.*)", () => {
    const db = fullDb();
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig-a')`).run();
    const root = mkdtempSync(join(tmpdir(), "ztzw-slice-"));
    dirs.push(root);
    const slicesRoot = join(root, "slices");
    const sliceDir = join(slicesRoot, "ztzw-slice");
    mkdirSync(sliceDir, { recursive: true });
    writeFileSync(join(sliceDir, "README.md"), "---\nslice: ztzw-slice\n---\n# ztzw-slice\n");

    db.prepare(
      `INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body)
       VALUES ('q-slice-ztzw', '2026-12-06T10:00:00.000Z', '2026-12-06T10:02:00.000Z', 'src@rig-a', 'dst@rig-a', 'in-progress', 'routine', 'ztzw-slice work')`,
    ).run();
    db.prepare(
      `INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, identity_provenance)
       VALUES ('q-slice-ztzw', '2026-12-06T10:00:30.000Z', 'in-progress', 'local-op@rig-a', 'transport:v1'),
              ('q-slice-ztzw', '2026-12-06T10:01:00.000Z', 'done', 'peer-op@peer-rig@sparky', 'relay:v1')`,
    ).run();
    db.prepare(
      `INSERT INTO mission_control_actions
         (action_id, action_verb, qitem_id, actor_session, acted_at, reason, identity_provenance)
       VALUES ('act-1', 'annotate', 'q-slice-ztzw', 'local-op@rig-a', '2026-12-06T10:01:30.000Z', 'local note', 'transport:v1'),
              ('act-2', 'approve', 'q-slice-ztzw', 'peer-op@peer-rig@sparky', '2026-12-06T10:02:00.000Z', 'relayed approval', 'relay:v1')`,
    ).run();

    const indexer = new SliceIndexer({ files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(db), slicesRoot, dogfoodEvidenceRoot: null, clock: nodeMonotonicClock });
    const ports = sqliteQueuePorts(db);
    const projector = new SliceDetailProjector({
      reviewFiles: nodeReviewFiles,
      rigs: new SqliteSliceDetailRigs(db),
      items: ports.items,
      transitions: ports.transitions,
      workflowInstances: new SqliteWorkflowInstances(db),
      workflowStepTrails: new SqliteWorkflowStepTrails(db),
      actionQuestions: new SqliteMissionControlAuditSearch(db),
      indexer,
      workflowSpecCache: new WorkflowSpecCache(new SqliteWorkflowSpecs(db), nodeLifecycleFiles, clockFrom(() => new Date())),
    });
    const detail = projector.project(must(indexer.get("ztzw-slice")));

    expect(detail.decisions.rows.map((r) => [r.actionId, r.actor, r.identityProvenance])).toEqual([
      ["act-2", "peer-op@peer-rig@sparky", "relay:v1"],
      ["act-1", "local-op@rig-a", "transport:v1"],
    ]);

    const relayedMc = detail.story.events.find((e) => e.kind === "mission_control.approve");
    const localMc = detail.story.events.find((e) => e.kind === "mission_control.annotate");
    const relayedTr = detail.story.events.find((e) => e.kind === "transition.done");
    const localTr = detail.story.events.find((e) => e.kind === "transition.in-progress");
    expect(relayedMc?.identityProvenance).toBe("relay:v1");
    expect(localMc?.identityProvenance).toBe("transport:v1");
    expect(relayedTr?.identityProvenance).toBe("relay:v1");
    expect(localTr?.identityProvenance).toBe("transport:v1");
  });

  it("SqliteQueueTransitions.listRecent and projectRecentTransitions carry identityProvenance (and degrade cleanly on pre-067 DB)", () => {
    const db = fullDb();
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig-a')`).run();
    db.prepare(
      `INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, summary, body)
       VALUES ('q-recent-ztzw', '2026-12-06T10:00:00.000Z', '2026-12-06T10:02:00.000Z', 'src@rig-a', 'dst@rig-a', 'handed-off', 'routine', 'Recent item', 'body')`,
    ).run();
    db.prepare(
      `INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, closure_reason, closure_target, identity_provenance)
       VALUES ('q-recent-ztzw', '2026-12-06T10:00:00.000Z', 'pending', 'src@rig-a', NULL, NULL, 'transport:v1'),
              ('q-recent-ztzw', '2026-12-06T10:01:00.000Z', 'in-progress', 'dst@rig-a', NULL, NULL, 'transport:v1'),
              ('q-recent-ztzw', '2026-12-06T10:02:00.000Z', 'handed-off', 'peer-op@peer-rig@sparky', 'handed_off_to', 'next@rig-a', 'relay:v1')`,
    ).run();

    const log = new SqliteQueueTransitions(db);
    const recent = log.listRecent({ kind: "rig", rig: "rig-a" }, 20);
    expect(recent.map((r) => [r.actorSession, r.change, r.identityProvenance])).toEqual([
      ["dst@rig-a", "claimed", "transport:v1"],
      ["peer-op@peer-rig@sparky", "handed off to next@rig-a", "relay:v1"],
    ]);

    const t0 = parseInstant("2026-12-06T10:00:00.000Z");
    const pureFact: RecentQueueTransitionFact = {
      transitionId: 7,
      qitemId: mintQitemId("q-pure"),
      ts: t0,
      tsText: t0,
      state: "done",
      actorSession: "peer-op@peer-rig@sparky",
      closureReason: "no-follow-on",
      closureTarget: null,
      tags: null,
      summary: "Done",
      previousState: "in-progress",
      destinationSession: "dst@rig-a",
      sourceSession: "src@rig-a",
      identityProvenance: "relay:v1",
    };
    const [projected] = projectRecentTransitions([pureFact], new Set(["rig-a"]));
    expect(projected?.identityProvenance).toBe("relay:v1");

    const [withoutProv] = projectRecentTransitions([{ ...pureFact, identityProvenance: null }], new Set(["rig-a"]));
    expect("identityProvenance" in must(withoutProv)).toBe(false);

    const legacy = preProvenanceDb();
    legacy.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig-a')`).run();
    legacy.prepare(
      `INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, summary, body)
       VALUES ('q-leg', '2026-12-06T10:00:00.000Z', '2026-12-06T10:01:00.000Z', 'src@rig-a', 'dst@rig-a', 'in-progress', 'routine', 'Legacy', 'body')`,
    ).run();
    legacy.prepare(
      `INSERT INTO queue_transitions (qitem_id, ts, state, actor_session)
       VALUES ('q-leg', '2026-12-06T10:00:00.000Z', 'pending', 'src@rig-a'),
              ('q-leg', '2026-12-06T10:01:00.000Z', 'in-progress', 'dst@rig-a')`,
    ).run();
    const legacyRecent = new SqliteQueueTransitions(legacy).listRecent({ kind: "rig", rig: "rig-a" }, 20);
    expect(legacyRecent).toHaveLength(1);
    expect("identityProvenance" in must(legacyRecent[0])).toBe(false);
  });

  it("relayed Mission Control approve/handoff/resolve stamp relay:v1 onto their queue transitions (not only the audit row)", async () => {
    const db = fullDb();
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig-a')`).run();
    const bus = new EventBus(new SqliteRigEventLog(db));
    const queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const actionLog = new MissionControlActionLog(new SqliteMissionControlActionStore(db));
    const writeContract = new MissionControlWriteContract({ clock: clockReading(() => new Date()),
      store: new SqliteMissionControlWriteStore({ db, eventBus: bus, queueRepo, actionLog }),
      queueRepo,
    });
    const transitions = new SqliteQueueTransitions(db);

    // 1. Relayed approve -> source 'done' transition carries relay:v1
    const approvedItem = await queueRepo.create({
      sourceSession: "src@rig-a",
      destinationSession: "dst@rig-a",
      body: "approve work",
      summary: "Approve item",
      identityProvenance: "transport:v1",
      nudge: false,
    });
    await writeContract.act({
      verb: "approve",
      qitemId: approvedItem.qitemId,
      actorSession: "peer-op@peer-rig@sparky",
      identityProvenance: "relay:v1",
      reason: "relayed sign-off",
    });
    const approveTransitions = transitions.listForQitem(approvedItem.qitemId);
    const doneRow = approveTransitions.find((t) => t.state === "done");
    expect(doneRow?.actorSession).toBe("peer-op@peer-rig@sparky");
    expect(doneRow?.identityProvenance).toBe("relay:v1");
    const approveRecent = transitions.listRecent({ kind: "rig", rig: "rig-a" }, 20)
      .find((r) => r.qitemId === approvedItem.qitemId);
    expect(approveRecent?.identityProvenance).toBe("relay:v1");

    // 2. Relayed handoff -> BOTH source 'handed-off' transition and successor 'created' transition carry relay:v1
    const handoffItem = await queueRepo.create({
      sourceSession: "src@rig-a",
      destinationSession: "dst@rig-a",
      body: "handoff work",
      summary: "Handoff item",
      identityProvenance: "transport:v1",
      nudge: false,
    });
    const handoffResult = await writeContract.act({
      verb: "handoff",
      qitemId: handoffItem.qitemId,
      actorSession: "peer-op@peer-rig@sparky",
      identityProvenance: "relay:v1",
      destinationSession: "next@rig-a",
      notify: false,
    });
    expect(handoffResult.createdQitemId).not.toBeNull();
    const sourceHandoffRow = transitions.listForQitem(handoffItem.qitemId).find((t) => t.state === "handed-off");
    expect(sourceHandoffRow?.identityProvenance).toBe("relay:v1");
    const successorCreatedRow = transitions.listForQitem(must(handoffResult.createdQitemId)).find((t) => t.state === "pending");
    expect(successorCreatedRow?.identityProvenance).toBe("relay:v1");

    // 3. Relayed resolve on leg-1 parked item -> 'in-progress' unpark transition carries relay:v1
    const parkedItem = await queueRepo.create({
      sourceSession: "src@rig-a",
      destinationSession: "dst@rig-a",
      body: "parked work",
      summary: "Parked item",
      evidenceRef: "proof/parked-evidence.md",
      identityProvenance: "transport:v1",
      nudge: false,
    });
    queueRepo.update({
      qitemId: parkedItem.qitemId,
      actorSession: "dst@rig-a",
      state: "blocked",
      blockedOn: "human@kernel",
      closureReason: "blocked_on",
      closureTarget: "human@kernel",
      transitionNote: "waiting on human",
      identityProvenance: "transport:v1",
    });
    await writeContract.act({
      verb: "resolve",
      qitemId: parkedItem.qitemId,
      actorSession: "peer-op@peer-rig@sparky",
      identityProvenance: "relay:v1",
      decision: "proceed with option A",
    });
    const resolvedRow = transitions.listForQitem(parkedItem.qitemId).find((t) => t.state === "in-progress");
    expect(resolvedRow?.actorSession).toBe("peer-op@peer-rig@sparky");
    expect(resolvedRow?.identityProvenance).toBe("relay:v1");

    // 3b. Local resolve on a parked item -> 'in-progress' unpark transition carries transport:v1, never relay:v1 (kills S5)
    const localParkedItem = await queueRepo.create({
      sourceSession: "src@rig-a",
      destinationSession: "dst@rig-a",
      body: "local parked work",
      summary: "Local parked item",
      evidenceRef: "proof/local-parked-evidence.md",
      identityProvenance: "transport:v1",
      nudge: false,
    });
    queueRepo.update({
      qitemId: localParkedItem.qitemId,
      actorSession: "dst@rig-a",
      state: "blocked",
      blockedOn: "human@kernel",
      closureReason: "blocked_on",
      closureTarget: "human@kernel",
      transitionNote: "waiting on local human",
      identityProvenance: "transport:v1",
    });
    await writeContract.act({
      verb: "resolve",
      qitemId: localParkedItem.qitemId,
      actorSession: "local-op@rig-a",
      identityProvenance: "transport:v1",
      decision: "proceed locally",
    });
    const localResolvedRow = transitions.listForQitem(localParkedItem.qitemId).find((t) => t.state === "in-progress");
    expect(localResolvedRow?.actorSession).toBe("local-op@rig-a");
    expect(localResolvedRow?.identityProvenance).toBe("transport:v1");
    expect(localResolvedRow?.identityProvenance).not.toBe("relay:v1");

    // 4. Local transport:v1 and null provenance stay exact (never fabricated or dropped)
    const localItem = await queueRepo.create({
      sourceSession: "src@rig-a",
      destinationSession: "dst@rig-a",
      body: "local work",
      summary: "Local item",
      identityProvenance: "transport:v1",
      nudge: false,
    });
    await writeContract.act({
      verb: "approve",
      qitemId: localItem.qitemId,
      actorSession: "local-op@rig-a",
      identityProvenance: "transport:v1",
      reason: "local sign-off",
    });
    expect(transitions.listForQitem(localItem.qitemId).find((t) => t.state === "done")?.identityProvenance).toBe("transport:v1");

    const legacyItem = await queueRepo.create({
      sourceSession: "src@rig-a",
      destinationSession: "dst@rig-a",
      body: "legacy work",
      summary: "Legacy item",
      nudge: false,
    });
    await writeContract.act({
      verb: "approve",
      qitemId: legacyItem.qitemId,
      actorSession: "legacy-op@rig-a",
      reason: "legacy sign-off",
    });
    expect(transitions.listForQitem(legacyItem.qitemId).find((t) => t.state === "done")?.identityProvenance).toBeNull();
  });
});

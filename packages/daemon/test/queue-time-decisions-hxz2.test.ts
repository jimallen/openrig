import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { nodeReviewFiles } from "../src/adapters/node-review-files.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { createDb } from "../src/db/connection.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
// workspaces-hxz2 (split from workspaces-8vpk): the remaining time decisions on stored queue times read the Instant (storedTimeOf), not
// the text. A store may hold a time as SQLite's own UTC datetime text ("2026-11-26 11:00:00"). Compared with an ISO bound as text, a
// space sorts before "T", so such a time reads as earlier than any ISO time on its day; parsed with Date.parse it reads as LOCAL time.
// The zone is pinned to America/New_York (UTC-5 in November), so the local-time misreading shows on any host. Sites S17..S22 are
// numbered as in the census (.workspaces/build-arch/evidence/8vpk/census-classified.md and the hxz2 bead).
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";

import { SqliteWatchdogJobs as WatchdogJobsRepository } from "../src/adapters/sqlite-watchdog-jobs.js";
import { runStuckSweep } from "../src/domain/queue/queue-stuck-sweep.js";
import { recoveryTag } from "../src/domain/queue/queue-recovery.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReviewGatherer } from "../src/domain/review/gather.js";
import { SqliteReviewRecords } from "../src/adapters/sqlite-review-records.js";
import { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { nodeSliceIndexerFiles } from "../src/adapters/node-slice-indexer-files.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { SqliteMissionControlAuditSearch } from "../src/adapters/sqlite-mission-control-audit-search.js";
import { instantOf } from "../src/domain/time-values.js";
import type { QitemId } from "../src/domain/qitem-id.js";
import { archiveAgedTerminalTransitions, countArchivableTransitions } from "../src/adapters/sqlite-storage-retention.js";
import { must } from "./helpers/must.js";

const NOW = "2026-11-26T12:30:00.000Z";

describe("workspaces-hxz2: the remaining queue time decisions read the stored time's Instant", () => {
  let db: Database.Database;
  let queue: ComposedQueueRepository;
  let zone: string | undefined;
  let stop: () => void;
  beforeEach(() => {
    zone = process.env["TZ"];
    process.env["TZ"] = "America/New_York";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-11-26T10:00:00.000Z");
    vi.stubEnv("OPENRIG_QUEUE_PICKUP_STALL_THRESHOLD_MINUTES", "3");
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    db.prepare("INSERT INTO rigs (id,name) VALUES ('r','rig')").run();
    const bus = new EventBus(new SqliteRigEventLog(db));
    queue = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, settings: openSettingsStore(), validateRig: () => true,
      transport: { send: () => Promise.resolve({ ok: true, verified: true }) } });
    queue.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    queue.attachActivityReader(() => ({ activity: "unknown", needsInput: { count: 0, reason: null }, decidedBy: "lifecycle-hooks" }));
    queue.attachWatchdogJobsRepository(new WatchdogJobsRepository(db, systemClock));
    stop = queue.startWaitReminders();
  });
  afterEach(() => {
    stop();
    db.close();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    if (zone === undefined) delete process.env["TZ"];
    else process.env["TZ"] = zone;
  });

  it("control: the pinned zone is not UTC, so SQLite's UTC text read as local time is a different moment", () => {
    expect(new Date(Date.parse("2026-11-26 11:00:00")).toISOString()).not.toBe("2026-11-26T11:00:00.000Z");
  });

  describe("S22 stuck sweep: an owner response after the wait notice (queue-stuck-sweep unconsumed-wait)", () => {
    /** A parked waiter whose wait job carries a notice at `noticeAt`, and whose last meaningful transition is stored as `responseAt`. */
    async function waiterWithNotice(noticeAt: string, responseAt: string, withBlocker = true): Promise<QitemId> {
      const blocker = await queue.create({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "Produce the result", nudge: false });
      queue.claim({ qitemId: blocker.qitemId, destinationSession: "worker@rig" });
      const waiter = await queue.create({ sourceSession: "owner@rig", destinationSession: "owner@rig", body: "Wait for the result", nudge: false });
      queue.update({ qitemId: waiter.qitemId, actorSession: "owner@rig", state: "blocked", ...(withBlocker ? { blockedOn: blocker.qitemId } : {}),
        wakeAfterSeconds: 300, wakeMaxSeconds: 2400, wakeMessage: waiter.body });
      const job = must(queue.getParkWakeStatus(waiter.qitemId)).ref;
      const row = db.prepare("SELECT spec_yaml FROM watchdog_jobs WHERE job_id = ?").get(job) as { spec_yaml: string };
      const spec = JSON.parse(row.spec_yaml) as { context: { queue_wait: Record<string, unknown> } };
      spec.context.queue_wait["notice"] = { transition: spec.context.queue_wait["blockerTransition"], attentionRevision: spec.context.queue_wait["attentionRevision"],
        at: noticeAt, deliveryStatus: "failed" };
      db.prepare("UPDATE watchdog_jobs SET spec_yaml = ? WHERE job_id = ?").run(JSON.stringify(spec), job);
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(responseAt, waiter.qitemId);
      return waiter.qitemId;
    }
    const sweep = () => runStuckSweep({ settings: openSettingsStore(), hostRegistryPath: testHostRegistryPath, loopYield: nodeLoopYield, credentialFiles: NO_CREDENTIAL_FILES,
      queueRepo: queue, clock: queueClock(new Date(NOW)), unclaimedAgeMinutes: 60, resolveOrchestrator: () => "orch@rig", isRegisteredHost: () => false });
    const findings = (waiter: QitemId): number => queue.list({ tag: recoveryTag(waiter), limit: 100 }).length;

    it("sweep uses the guarded Queue wake read and reports a failed read", async () => {
      const waiter = await waiterWithNotice("2026-11-26T12:00:00.000Z", "2026-11-26 11:00:00");
      const read = vi.fn(() => null);
      Reflect.set(queue, "wakeReads", { newestArmedQitemForRef: read });
      const skipped = await sweep();
      expect(skipped.outcome).not.toBe("failed");
      expect(read).toHaveBeenCalled();
      expect(findings(waiter)).toBe(0);
      read.mockImplementation(() => { throw new Error("wake lookup failed"); });
      expect(await sweep()).toMatchObject({ outcome: "failed", error: "wake lookup failed" });
    });

    it("S22: an owner response an hour before the notice, stored as SQLite text, does not consume it", async () => {
      const waiter = await waiterWithNotice("2026-11-26T12:00:00.000Z", "2026-11-26 11:00:00");
      const blocker = queue.getById(waiter)?.blockedOn;
      expect(blocker).toBeTruthy();
      if (typeof blocker !== "string") throw new Error("expected an exact blocker");
      await sweep();
      expect(findings(waiter)).toBe(1);
      expect(queue.list({ tag: recoveryTag(waiter), limit: 100 })[0]?.body).toContain(`inspect exact blocker ${blocker}`);
    });

    it("says when an unconsumed wait has no recorded exact blocker", async () => {
      const waiter = await waiterWithNotice("2026-11-26T12:00:00.000Z", "2026-11-26 11:00:00", false);
      expect(queue.getById(waiter)?.blockedOn).toBeNull();
      await sweep();
      expect(findings(waiter)).toBe(1);
      expect(queue.list({ tag: recoveryTag(waiter), limit: 100 })[0]?.body).toContain("no exact blocker is recorded");
    });

    it("S22: an owner response after the notice, stored as SQLite text, consumes it", async () => {
      const waiter = await waiterWithNotice("2026-11-26T12:00:00.000Z", "2026-11-26 12:10:00");
      await sweep();
      expect(findings(waiter)).toBe(0);
    });
    it("BDAH no-ms: S22: an owner response after the notice, stored as ISO-Z seconds, consumes it", async () => {
      const waiter = await waiterWithNotice("2026-11-26T12:00:00.000Z", "2026-11-26T12:10:00Z");
      await sweep();
      expect(findings(waiter)).toBe(0);
    });

    it("S22 control: an owner response an hour before the notice, stored as ISO, does not consume it", async () => {
      const waiter = await waiterWithNotice("2026-11-26T12:00:00.000Z", "2026-11-26T11:00:00.000Z");
      await sweep();
      expect(findings(waiter)).toBe(1);
    });
  });

  describe("S17-S18 review gather (composeRig: overdue work, the recent roster, today's handoffs)", () => {
    let slices: string;
    beforeEach(() => { slices = mkdtempSync(join(tmpdir(), "hxz2-slices-")); });
    afterEach(() => { rmSync(slices, { recursive: true, force: true }); });
    const composeRig = () => new ReviewGatherer({ files: nodeReviewFiles, queueTransitions: new SqliteQueueTransitions(db), queueItems: new SqliteQueueItems(db), repository: createNodeWorkspaceRepository(), records: new SqliteReviewRecords(db), actionQuestions: new SqliteMissionControlAuditSearch(db),
      indexer: new SliceIndexer({ files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(db), slicesRoot: slices, dogfoodEvidenceRoot: null, clock: nodeMonotonicClock }), gitRepoPath: null, clock: { now: () => instantOf(new Date(NOW)) } }).composeRig();
    const health = () => composeRig().agents.coordinationHealth;
    /** A slice-tagged row for worker@rig in `state`, with the given stored columns. */
    async function sliceRow(state: string, columns: Record<string, string>): Promise<QitemId> {
      const row = await queue.create({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "slice work", nudge: false, tags: ["slice:demo"] });
      db.prepare("UPDATE queue_items SET state = ? WHERE qitem_id = ?").run(state, row.qitemId);
      for (const [column, value] of Object.entries(columns)) db.prepare(`UPDATE queue_items SET ${column} = ? WHERE qitem_id = ?`).run(value, row.qitemId);
      return row.qitemId;
    }

    it("S17: in-progress work due in half an hour, the deadline stored as SQLite text, is not overdue", async () => {
      await sliceRow("in-progress", { closure_required_at: "2026-11-26 13:00:00" });
      expect(health()).toContain("· 0 overdue");
    });

    it("S17 control: in-progress work due an hour and a half ago, stored as SQLite text, is overdue", async () => {
      await sliceRow("in-progress", { closure_required_at: "2026-11-26 11:00:00" });
      expect(health()).toContain("· 1 overdue");
    });
    it("BDAH no-ms: S17 control: in-progress work due an hour and a half ago, stored as ISO-Z seconds, is overdue", async () => {
      await sliceRow("in-progress", { closure_required_at: "2026-11-26T11:00:00Z" });
      expect(health()).toContain("· 1 overdue");
    });

    it("S18: a slice row finished this morning, its update stored as SQLite text, keeps its worker on today's roster", async () => {
      await sliceRow("done", { ts_updated: "2026-11-26 05:00:00" });
      expect(JSON.stringify(composeRig().agents.rows)).toContain("worker@rig");
    });
    it("BDAH no-ms: S18: a slice row finished this morning, its update stored as ISO-Z seconds, keeps its worker on today's roster", async () => {
      await sliceRow("done", { ts_updated: "2026-11-26T05:00:00Z" });
      expect(JSON.stringify(composeRig().agents.rows)).toContain("worker@rig");
    });

    it("S18 control: a slice row finished this morning, stored as ISO, keeps its worker on today's roster", async () => {
      await sliceRow("done", { ts_updated: "2026-11-26T05:00:00.000Z" });
      expect(JSON.stringify(composeRig().agents.rows)).toContain("worker@rig");
    });

    /** Run `body` with the zone east of UTC, where SQLite's UTC text read as local time moves EARLIER, out of today's first hours. */
    async function inTokyo(body: () => Promise<void>): Promise<void> {
      const pinned = process.env["TZ"];
      process.env["TZ"] = "Asia/Tokyo";
      try { await body(); } finally { process.env["TZ"] = pinned; }
    }

    it("S18: east of UTC, a slice row finished at 05:00 today, stored as SQLite text, keeps its worker on today's roster", async () => {
      await inTokyo(async () => {
        expect(new Date(Date.parse("2026-11-26 05:00:00")).toISOString()).toBe("2026-11-25T20:00:00.000Z");
        await sliceRow("done", { ts_updated: "2026-11-26 05:00:00" });
        expect(JSON.stringify(composeRig().agents.rows)).toContain("worker@rig");
      });
    });

    it("S18: a slice row whose update the mint cannot read (no zone marker) is not on today's roster", async () => {
      await sliceRow("done", { ts_updated: "2026-11-26T05:00:00" });
      expect(JSON.stringify(composeRig().agents.rows)).not.toContain("worker@rig");
    });

    it("S18 control: a slice row finished yesterday, stored as SQLite text, does not", async () => {
      await sliceRow("done", { ts_updated: "2026-11-25 23:00:00" });
      expect(JSON.stringify(composeRig().agents.rows)).not.toContain("worker@rig");
    });

    it("S18: a handoff this morning, stored as SQLite text, counts among today's handoffs", async () => {
      const id = await sliceRow("done", {});
      db.prepare("UPDATE queue_transitions SET closure_reason = 'handed_off_to', closure_target = 'next@rig', ts = ? WHERE qitem_id = ?").run("2026-11-26 05:00:00", id);
      expect(health()).toMatch(/^1 handoffs today/);
    });
    it("BDAH no-ms: S18: a handoff this morning, stored as ISO-Z seconds, counts among today's handoffs", async () => {
      const id = await sliceRow("done", {});
      db.prepare("UPDATE queue_transitions SET closure_reason = 'handed_off_to', closure_target = 'next@rig', ts = ? WHERE qitem_id = ?").run("2026-11-26T05:00:00Z", id);
      expect(health()).toMatch(/^1 handoffs today/);
    });

    it("S18 control: a handoff this morning, stored as ISO, counts among today's handoffs", async () => {
      const id = await sliceRow("done", {});
      db.prepare("UPDATE queue_transitions SET closure_reason = 'handed_off_to', closure_target = 'next@rig', ts = ? WHERE qitem_id = ?").run("2026-11-26T05:00:00.000Z", id);
      expect(health()).toMatch(/^1 handoffs today/);
    });

    it("S18: the worker's last transition is its newest update by Instant, a SQLite-text 05:00 over an ISO 04:00", async () => {
      await sliceRow("done", { ts_updated: "2026-11-26T04:00:00.000Z" });
      await sliceRow("done", { ts_updated: "2026-11-26 05:00:00" });
      const row = JSON.stringify(composeRig().agents.rows);
      expect(row).toContain("2026-11-26 05:00:00");
      expect(row).not.toContain("2026-11-26T04:00:00.000Z");
    });
    it("BDAH no-ms: S18: the worker's last transition is its newest update by Instant, a ISO-Z-seconds 05:00 over an ISO 04:00", async () => {
      await sliceRow("done", { ts_updated: "2026-11-26T04:00:00.000Z" });
      await sliceRow("done", { ts_updated: "2026-11-26T05:00:00Z" });
      const row = JSON.stringify(composeRig().agents.rows);
      expect(row).toContain("2026-11-26T05:00:00Z");
      expect(row).not.toContain("2026-11-26T04:00:00.000Z");
    });

    it("S18 control: an ISO 05:00 over an ISO 04:00 is the worker's last transition", async () => {
      await sliceRow("done", { ts_updated: "2026-11-26T04:00:00.000Z" });
      await sliceRow("done", { ts_updated: "2026-11-26T05:00:00.000Z" });
      const row = JSON.stringify(composeRig().agents.rows);
      expect(row).toContain("2026-11-26T05:00:00.000Z");
      expect(row).not.toContain("2026-11-26T04:00:00.000Z");
    });

    // DDD re-review F001 at 63bfd2979: the holders' latest and parked rows were picked by comparing ts_updated as text. A holder's
    // `doing` is its parked row's summary, else its latest row's, and its last transition is that row's update.
    const holderRow = () => new ReviewGatherer({ files: nodeReviewFiles, queueTransitions: new SqliteQueueTransitions(db), queueItems: new SqliteQueueItems(db), repository: createNodeWorkspaceRepository(), records: new SqliteReviewRecords(db), actionQuestions: new SqliteMissionControlAuditSearch(db),
      indexer: new SliceIndexer({ files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(db), slicesRoot: slices, dogfoodEvidenceRoot: null, clock: nodeMonotonicClock }), gitRepoPath: null, clock: { now: () => instantOf(new Date(NOW)) } }).composeAgents("rig")?.rows[0];
    it("S18 F001: a holder's latest active row is the newest by Instant, a SQLite-text 05:00 over an ISO 04:00", async () => {
      await sliceRow("in-progress", { ts_updated: "2026-11-26T04:00:00.000Z", summary: "older work" });
      await sliceRow("in-progress", { ts_updated: "2026-11-26 05:00:00", summary: "newer work" });
      expect(holderRow()).toMatchObject({ doing: "newer work", lastTransitionIso: "2026-11-26 05:00:00" });
    });
    it("BDAH no-ms: S18 F001: a holder's latest active row is the newest by Instant, a ISO-Z-seconds 05:00 over an ISO 04:00", async () => {
      await sliceRow("in-progress", { ts_updated: "2026-11-26T04:00:00.000Z", summary: "older work" });
      await sliceRow("in-progress", { ts_updated: "2026-11-26T05:00:00Z", summary: "newer work" });
      expect(holderRow()).toMatchObject({ doing: "newer work", lastTransitionIso: "2026-11-26T05:00:00Z" });
    });
    it("S18 F001: a holder parked on two rows is parked on the newer by Instant, a SQLite-text 05:00 over an ISO 04:00", async () => {
      await sliceRow("in-progress", { ts_updated: "2026-11-26T03:00:00.000Z", summary: "active work" });
      await sliceRow("blocked", { ts_updated: "2026-11-26T04:00:00.000Z", blocked_on: "w", summary: "older wait" });
      await sliceRow("blocked", { ts_updated: "2026-11-26 05:00:00", blocked_on: "w", summary: "newer wait" });
      expect(holderRow()).toMatchObject({ doing: "newer wait", lastTransitionIso: "2026-11-26 05:00:00" });
    });
    it("BDAH no-ms: S18 F001: a holder parked on two rows is parked on the newer by Instant, a ISO-Z-seconds 05:00 over an ISO 04:00", async () => {
      await sliceRow("in-progress", { ts_updated: "2026-11-26T03:00:00.000Z", summary: "active work" });
      await sliceRow("blocked", { ts_updated: "2026-11-26T04:00:00.000Z", blocked_on: "w", summary: "older wait" });
      await sliceRow("blocked", { ts_updated: "2026-11-26T05:00:00Z", blocked_on: "w", summary: "newer wait" });
      expect(holderRow()).toMatchObject({ doing: "newer wait", lastTransitionIso: "2026-11-26T05:00:00Z" });
    });
    it("S18 F001 control: ISO 05:00 over ISO 04:00, active and parked", async () => {
      await sliceRow("in-progress", { ts_updated: "2026-11-26T04:00:00.000Z", summary: "older work" });
      await sliceRow("in-progress", { ts_updated: "2026-11-26T05:00:00.000Z", summary: "newer work" });
      expect(holderRow()).toMatchObject({ doing: "newer work", lastTransitionIso: "2026-11-26T05:00:00.000Z" });
      await sliceRow("blocked", { ts_updated: "2026-11-26T01:00:00.000Z", blocked_on: "w", summary: "older wait" });
      await sliceRow("blocked", { ts_updated: "2026-11-26T02:00:00.000Z", blocked_on: "w", summary: "newer wait" });
      expect(holderRow()).toMatchObject({ doing: "newer wait", lastTransitionIso: "2026-11-26T02:00:00.000Z" });
    });
    it("S18 F001: a holder row whose update the mint cannot read is never its newest", async () => {
      await sliceRow("in-progress", { ts_updated: "2026-11-26T04:00:00.000Z", summary: "readable work" });
      await sliceRow("in-progress", { ts_updated: "2026-11-26T09:00:00", summary: "unreadable work" });
      expect(holderRow()).toMatchObject({ doing: "readable work", lastTransitionIso: "2026-11-26T04:00:00.000Z" });
    });

    it("S18 F001: a readable update after an unreadable one is the newest, whichever row comes first", async () => {
      await sliceRow("in-progress", { ts_updated: "2026-11-26T09:00:00", summary: "unreadable work" });
      await sliceRow("in-progress", { ts_updated: "2026-11-26T04:00:00.000Z", summary: "readable work" });
      expect(holderRow()).toMatchObject({ doing: "readable work", lastTransitionIso: "2026-11-26T04:00:00.000Z" });
    });

    // DDD re-review F001 (gatherWorkflowExceptions): a workflow instance's open exception item was the newest by ts_created as text.
    async function exceptionItem(ts: string): Promise<QitemId> {
      const row = await queue.create({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "exception", nudge: false,
        tags: ["instance:wf-1", "workflow-exception"] });
      db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(ts, row.qitemId);
      return row.qitemId;
    }
    const composedWithInstance = () => {
      db.prepare(`INSERT OR IGNORE INTO workflow_instances (instance_id, workflow_name, workflow_version, created_by_session, created_at, status)
        VALUES ('wf-1','demo','1','owner@rig','2026-11-26T00:00:00.000Z','failed')`).run();
      return JSON.stringify(composeRig());
    };
    it("S17 F001: a failed instance's open exception item is its newest by Instant, a SQLite-text 05:00 over an ISO 04:00", async () => {
      const older = await exceptionItem("2026-11-26T04:00:00.000Z");
      const newer = await exceptionItem("2026-11-26 05:00:00");
      const composed = composedWithInstance();
      expect(composed).toContain(`exception item ${newer}`);
      expect(composed).not.toContain(older);
    });
    it("BDAH no-ms: S17 F001: a failed instance's open exception item is its newest by Instant, a ISO-Z-seconds 05:00 over an ISO 04:00", async () => {
      const older = await exceptionItem("2026-11-26T04:00:00.000Z");
      const newer = await exceptionItem("2026-11-26T05:00:00Z");
      const composed = composedWithInstance();
      expect(composed).toContain(`exception item ${newer}`);
      expect(composed).not.toContain(older);
    });
    it("S17 F001 control: an ISO 05:00 over an ISO 04:00", async () => {
      const older = await exceptionItem("2026-11-26T04:00:00.000Z");
      const newer = await exceptionItem("2026-11-26T05:00:00.000Z");
      const composed = composedWithInstance();
      expect(composed).toContain(`exception item ${newer}`);
      expect(composed).not.toContain(older);
    });
    it("S17 F001: an exception item whose creation time the mint cannot read is never the newest", async () => {
      const readable = await exceptionItem("2026-11-26T04:00:00.000Z");
      const unreadable = await exceptionItem("2026-11-26T09:00:00");
      const composed = composedWithInstance();
      expect(composed).toContain(`exception item ${readable}`);
      expect(composed).not.toContain(unreadable);
    });

    /** Today's handoffs, newest first, as qitem ids. */
    const settledIds = () => composeRig().settled.map((r) => r.qitemId);
    async function handoffAt(ts: string): Promise<QitemId> {
      const id = await sliceRow("done", {});
      db.prepare("UPDATE queue_transitions SET closure_reason = 'handed_off_to', closure_target = 'next@rig', ts = ? WHERE qitem_id = ?").run(ts, id);
      return id;
    }

    it("S18: today's handoffs list newest first by Instant, a SQLite-text 05:00 before an ISO 04:00", async () => {
      const iso = await handoffAt("2026-11-26T04:00:00.000Z");
      const text = await handoffAt("2026-11-26 05:00:00");
      expect(settledIds()).toEqual([text, iso]);
    });
    it("BDAH no-ms: S18: today's handoffs list newest first by Instant, a ISO-Z-seconds 05:00 before an ISO 04:00", async () => {
      const iso = await handoffAt("2026-11-26T04:00:00.000Z");
      const text = await handoffAt("2026-11-26T05:00:00Z");
      expect(settledIds()).toEqual([text, iso]);
    });

    it("S18 control: an ISO 05:00 lists before an ISO 04:00", async () => {
      const early = await handoffAt("2026-11-26T04:00:00.000Z");
      const late = await handoffAt("2026-11-26T05:00:00.000Z");
      expect(settledIds()).toEqual([late, early]);
    });

    it("S18: east of UTC, a handoff at 05:00 today, stored as SQLite text, counts among today's handoffs", async () => {
      await inTokyo(async () => {
        const id = await sliceRow("done", {});
        db.prepare("UPDATE queue_transitions SET closure_reason = 'handed_off_to', closure_target = 'next@rig', ts = ? WHERE qitem_id = ?").run("2026-11-26 05:00:00", id);
        expect(health()).toMatch(/^1 handoffs today/);
      });
    });

    it("S18: a handoff whose time the mint cannot read (no zone marker) does not count among today's handoffs", async () => {
      const id = await sliceRow("done", {});
      db.prepare("UPDATE queue_transitions SET closure_reason = 'handed_off_to', closure_target = 'next@rig', ts = ? WHERE qitem_id = ?").run("2026-11-26T05:00:00", id);
      expect(health()).toMatch(/^0 handoffs today/);
    });

    it("S18 control: a handoff yesterday, stored as SQLite text, does not", async () => {
      const id = await sliceRow("done", {});
      db.prepare("UPDATE queue_transitions SET closure_reason = 'handed_off_to', closure_target = 'next@rig', ts = ? WHERE qitem_id = ?").run("2026-11-25 23:00:00", id);
      expect(health()).toMatch(/^0 handoffs today/);
    });
  });

  describe("S19 transition windows (queue transition log)", () => {
    const START = instantOf(new Date("2026-11-26T11:00:00.000Z"));
    const END = instantOf(new Date("2026-11-26T13:00:00.000Z"));
    /** A row whose one transition is stored as `ts`. */
    async function rowAt(ts: string): Promise<QitemId> {
      const row = await queue.create({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "work", nudge: false });
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(ts, row.qitemId);
      db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run("2026-11-26T10:00:00.000Z", row.qitemId);
      return row.qitemId;
    }
    const log = () => queue.transitionLog;

    it("S19: a transition at noon, stored as SQLite text, is inside the 11:00-13:00 row window", async () => {
      const id = await rowAt("2026-11-26 12:00:00");
      expect(log().listForQitemWindow(id, START, END, 100)).toHaveLength(1);
    });
    it("BDAH no-ms: S19: a transition at noon, stored as ISO-Z seconds, is inside the 11:00-13:00 row window", async () => {
      const id = await rowAt("2026-11-26T12:00:00Z");
      expect(log().listForQitemWindow(id, START, END, 100)).toHaveLength(1);
    });

    it("BDAH no-ms: a transition at an inclusive window end remains visible", async () => {
      const id = await rowAt("2026-11-26T12:00:00Z");
      const end = instantOf(new Date("2026-11-26T12:00:00.000Z"));
      expect(log().listForQitemWindow(id, START, end, 100)).toHaveLength(1);
    });

    it("S19: a transition at 14:00, stored as SQLite text, is outside the row window", async () => {
      const id = await rowAt("2026-11-26 14:00:00");
      expect(log().listForQitemWindow(id, START, END, 100)).toHaveLength(0);
    });

    it("3gvk: lineage excludes a SQLite handoff created after the endpoint", async () => {
      const root = await rowAt("2026-11-26T11:30:00.000Z");
      const child = await rowAt("2026-11-26T12:30:00.000Z");
      db.prepare("UPDATE queue_items SET handed_off_from = ?, ts_created = ? WHERE qitem_id = ?").run(root, "2026-11-26 14:00:00", child);
      expect(log().listForHandoffWindow(root, START, END, 100).map(t => t.qitemId)).not.toContain(child);
    });

    it("S19: a transition at noon, stored as SQLite text, is inside the handoff window", async () => {
      const id = await rowAt("2026-11-26 12:00:00");
      expect(log().listForHandoffWindow(id, START, END, 100)).toHaveLength(1);
    });
    it("BDAH no-ms: S19: a transition at noon, stored as ISO-Z seconds, is inside the handoff window", async () => {
      const id = await rowAt("2026-11-26T12:00:00Z");
      expect(log().listForHandoffWindow(id, START, END, 100)).toHaveLength(1);
    });

    it("S19: a transition at noon, stored as SQLite text, touches its row in the window", async () => {
      const id = await rowAt("2026-11-26 12:00:00");
      expect(log().touchedQitemsInWindow(START, END, 100).map((t) => t.qitemId)).toContain(id);
    });
    it("BDAH no-ms: S19: a transition at noon, stored as ISO-Z seconds, touches its row in the window", async () => {
      const id = await rowAt("2026-11-26T12:00:00Z");
      expect(log().touchedQitemsInWindow(START, END, 100).map((t) => t.qitemId)).toContain(id);
    });

    it("S19: a transition at 14:00, stored as SQLite text, does not touch its row in the window", async () => {
      const id = await rowAt("2026-11-26 14:00:00");
      expect(log().touchedQitemsInWindow(START, END, 100).map((t) => t.qitemId)).not.toContain(id);
    });

    it("S19: the limit counts only transitions in the window, so a SQLite-text 14:00 before an ISO noon does not use it up", async () => {
      const id = await rowAt("2026-11-26 14:00:00");
      db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, actor_session) VALUES (?, ?, 'pending', 'worker@rig')").run(id, "2026-11-26T12:00:00.000Z");
      expect(log().listForQitemWindow(id, START, END, 1).map((t) => t.tsText)).toEqual(["2026-11-26T12:00:00.000Z"]);
      expect(log().listForHandoffWindow(id, START, END, 1).map((t) => t.tsText)).toEqual(["2026-11-26T12:00:00.000Z"]);
    });

    it("S19: the touched limit counts only rows touched in the window, so a row touched only at 14:00 does not use it up", async () => {
      const [first, second] = [await rowAt("2026-11-26 14:00:00"), await rowAt("2026-11-26 14:00:00")].sort();
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run("2026-11-26 12:00:00", must(second));
      expect(log().touchedQitemsInWindow(START, END, 1)).toEqual([{ qitemId: second, count: 1 }]);
      expect(first).not.toBe(second);
    });

    it("S19: a transition whose time the mint cannot read is admitted by its text, and outside the window when its text is", async () => {
      const id = await rowAt("2026-11-26 12:00:00 garbage");
      expect(log().listForQitemWindow(id, START, END, 100)).toHaveLength(0);
      expect(log().touchedQitemsInWindow(START, END, 100).map((t) => t.qitemId)).not.toContain(id);
    });

    it("S19: a transition whose time the mint cannot read, its text inside the window, still lists with no Instant (pocg.9.10, b7px)", async () => {
      const id = await rowAt("2026-11-26T12:00:00.000");
      expect(log().listForQitemWindow(id, START, END, 100).map((t) => [t.ts, t.tsText])).toEqual([[null, "2026-11-26T12:00:00.000"]]);
      expect(log().touchedQitemsInWindow(START, END, 100).map((t) => t.qitemId)).toContain(id);
    });

    it("S19 control: a transition at noon, stored as ISO, is inside every window", async () => {
      const id = await rowAt("2026-11-26T12:00:00.000Z");
      expect(log().listForQitemWindow(id, START, END, 100)).toHaveLength(1);
      expect(log().listForHandoffWindow(id, START, END, 100)).toHaveLength(1);
      expect(log().touchedQitemsInWindow(START, END, 100).map((t) => t.qitemId)).toContain(id);
    });
  });

  describe("S20 transition retention (archive eligibility: the newest transition older than the cutoff)", () => {
    const OPTS = { nowIso: NOW, transitionsRetentionDays: 1 }; // cutoff 2026-11-25T12:30:00.000Z
    /** A done row whose transitions are stored as the given texts, oldest first. */
    async function doneRow(...ts: string[]): Promise<QitemId> {
      const row = await queue.create({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "work", nudge: false });
      db.prepare("DELETE FROM queue_transitions WHERE qitem_id = ?").run(row.qitemId);
      for (const t of ts) db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, actor_session) VALUES (?, ?, 'done', 'worker@rig')").run(row.qitemId, t);
      db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = ?").run(row.qitemId);
      return row.qitemId;
    }
    const kept = (id: QitemId): number => (db.prepare("SELECT COUNT(*) AS n FROM queue_transitions WHERE qitem_id = ?").get(id) as { n: number }).n;

    it("S20: a row whose only transition is half an hour inside retention, stored as SQLite text, is not archivable", async () => {
      await doneRow("2026-11-25 13:00:00");
      expect(countArchivableTransitions(db, OPTS, new SqliteQueueTransitions(db)).stale).toBe(0);
    });

    it("S20: a row whose newest transition is inside retention, stored as SQLite text beside an older ISO one, is kept", async () => {
      const id = await doneRow("2026-11-25T10:00:00.000Z", "2026-11-25 13:00:00");
      archiveAgedTerminalTransitions(db, OPTS, new SqliteQueueTransitions(db));
      expect(kept(id)).toBe(2);
    });

    it("S20: a transition time the mint cannot read keeps its row, in the count and the sweep", async () => {
      const id = await doneRow("2026-11-24T10:00:00.000Z", "2026-11-24 garbage");
      expect(countArchivableTransitions(db, OPTS, new SqliteQueueTransitions(db)).stale).toBe(0);
      archiveAgedTerminalTransitions(db, OPTS, new SqliteQueueTransitions(db));
      expect(kept(id)).toBe(2);
    });

    it("S20: the batch counts only rows that aged out, so candidates still inside retention do not use it up", async () => {
      const recent = [await doneRow("2026-11-25 13:00:00"), await doneRow("2026-11-25 13:00:00"), await doneRow("2026-11-25 13:00:00")];
      const aged = await doneRow("2026-11-24 11:00:00");
      expect(archiveAgedTerminalTransitions(db, { ...OPTS, batchSize: 1 }, new SqliteQueueTransitions(db))).toEqual({ archivedQitems: 1, archivedRows: 1 });
      expect(kept(aged)).toBe(0);
      for (const id of recent) expect(kept(id)).toBe(1);
    });

    it("S20: the count's first and last seen are the earliest and latest by Instant, shown as stored", async () => {
      await doneRow("2026-11-24T10:00:00.000Z", "2026-11-24 11:00:00");
      expect(countArchivableTransitions(db, OPTS, new SqliteQueueTransitions(db))).toMatchObject({ stale: 2, firstSeen: "2026-11-24T10:00:00.000Z", lastSeen: "2026-11-24 11:00:00" });
    });

    it("S20 control: a row whose newest transition is two days old, stored as SQLite text, is archived", async () => {
      const id = await doneRow("2026-11-24T10:00:00.000Z", "2026-11-24 11:00:00");
      expect(countArchivableTransitions(db, OPTS, new SqliteQueueTransitions(db)).stale).toBe(2);
      archiveAgedTerminalTransitions(db, OPTS, new SqliteQueueTransitions(db));
      expect(kept(id)).toBe(0);
    });
    it("BDAH no-ms: S20 control: a row whose newest transition is two days old, stored as ISO-Z seconds, is archived", async () => {
      const id = await doneRow("2026-11-24T10:00:00.000Z", "2026-11-24T11:00:00Z");
      expect(countArchivableTransitions(db, OPTS, new SqliteQueueTransitions(db)).stale).toBe(2);
      archiveAgedTerminalTransitions(db, OPTS, new SqliteQueueTransitions(db));
      expect(kept(id)).toBe(0);
    });
  });
});

import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { nodeReviewFiles } from "../src/adapters/node-review-files.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
// workspaces-laqq: storedDayCeiling on the last four-digit day. Its next day's text, "+010000-01", sorts before every four-digit stored
// time ("+" is 0x2B, below every digit), so a window or cutoff ending 9999-12-31 selected nothing at all. storedDayCeiling now clamps to
// LAST_STORED_DAY_CEILING, which sorts after every stored text on that day. RED first by verify-qa3 (6 failed / 5 passed at 38be078c8,
// and again at release-7 9c932559c); every production caller has a row here, through its own code.
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { instantOf } from "../src/domain/time-values.js";
import { LAST_STORED_DAY_CEILING, storedDayCeiling } from "../src/domain/sqlite-time.js";
import { ReviewGatherer } from "../src/domain/review/gather.js";
import { SqliteReviewRecords } from "../src/adapters/sqlite-review-records.js";
import { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { nodeSliceIndexerFiles } from "../src/adapters/node-slice-indexer-files.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { SqliteMissionControlAuditSearch } from "../src/adapters/sqlite-mission-control-audit-search.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countArchivableTransitions } from "../src/adapters/sqlite-storage-retention.js";
import type { QitemId } from "../src/domain/qitem-id.js";

const LAST_DAY = instantOf(new Date("9999-12-31T00:00:00.000Z"));
const DAY_BEFORE = instantOf(new Date("9999-12-30T00:00:00.000Z"));
const START = instantOf(new Date("2026-11-26T11:00:00.000Z"));

describe("workspaces-laqq: storedDayCeiling on 9999-12-31", () => {
  it("the ceiling of 9999-12-31 is LAST_STORED_DAY_CEILING, exactly, not the expanded-year slice \"+010000-01\"", () => {
    expect(LAST_STORED_DAY_CEILING).toBe("9999-12-31\uffff");
    expect(storedDayCeiling(LAST_DAY)).toBe(LAST_STORED_DAY_CEILING);
  });
  it("a time already past the four-digit years (an expanded-year Instant) takes the same ceiling", () => {
    expect(storedDayCeiling(instantOf(new Date("+010000-01-01T12:00:00.000Z")))).toBe(LAST_STORED_DAY_CEILING);
  });
  it("the ceiling sorts after every stored time on 9999-12-31, in both stored forms", () => {
    const c = storedDayCeiling(LAST_DAY);
    expect("9999-12-31T23:59:59.999Z" < c).toBe(true);
    expect("9999-12-31 23:59:59" < c).toBe(true);
    expect("2026-11-26T12:00:00.000Z" < c).toBe(true);
  });
  it("control: 9999-12-30 has the four-digit ceiling 9999-12-31", () => {
    expect(storedDayCeiling(DAY_BEFORE)).toBe("9999-12-31");
  });
});

describe("workspaces-laqq: callers through real SQLite", () => {
  let db: Database.Database;
  let queue: ComposedQueueRepository;
  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    db.prepare("INSERT INTO rigs (id,name) VALUES ('r','rig')").run();
    const bus = new EventBus(new SqliteRigEventLog(db));
    queue = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, settings: openSettingsStore(), validateRig: () => true,
      transport: { send: () => Promise.resolve({ ok: true, verified: true }) } });
  });
  afterEach(() => { db.close(); });

  async function rowAt(ts: string): Promise<QitemId> {
    const row = await queue.create({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "work", nudge: false });
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(ts, row.qitemId);
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run("2026-11-26T10:00:00.000Z", row.qitemId);
    return row.qitemId;
  }

  it("control: a window ending 9999-12-30 keeps a 2026 transition (listForQitemWindow)", async () => {
    const id = await rowAt("2026-11-26T12:00:00.000Z");
    expect(queue.transitionLog.listForQitemWindow(id, START, DAY_BEFORE, 100)).toHaveLength(1);
  });
  it("sqlite-queue-transitions.ts:150 listForQitemWindow: a window ending 9999-12-31 keeps a 2026 transition", async () => {
    const id = await rowAt("2026-11-26T12:00:00.000Z");
    expect(queue.transitionLog.listForQitemWindow(id, START, LAST_DAY, 100)).toHaveLength(1);
  });
  it("sqlite-queue-transitions.ts:179 listForHandoffWindow: a window ending 9999-12-31 keeps a 2026 transition", async () => {
    const id = await rowAt("2026-11-26T12:00:00.000Z");
    expect(queue.transitionLog.listForHandoffWindow(id, START, LAST_DAY, 100)).toHaveLength(1);
  });
  it("sqlite-queue-transitions.ts:318 touchedQitemsInWindow: a window ending 9999-12-31 counts a 2026 transition", async () => {
    await rowAt("2026-11-26T12:00:00.000Z");
    expect(queue.transitionLog.touchedQitemsInWindow(START, LAST_DAY, 100)).toHaveLength(1);
  });
  it("control: touchedQitemsInWindow ending 9999-12-30 counts it", async () => {
    await rowAt("2026-11-26T12:00:00.000Z");
    expect(queue.transitionLog.touchedQitemsInWindow(START, DAY_BEFORE, 100)).toHaveLength(1);
  });

  async function doneAt(ts: string): Promise<void> {
    const id = await rowAt(ts);
    db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = ?").run(id);
  }
  it("control: queue-retention.ts:186 counts an aged terminal qitem with a 9999-12-30 cutoff", async () => {
    await doneAt("2026-11-26T12:00:00.000Z");
    expect(countArchivableTransitions(db, { nowIso: "9999-12-31T12:00:00.000Z", transitionsRetentionDays: 1 }, new SqliteQueueTransitions(db)).stale).toBe(1);
  });
  it("queue-retention.ts:186: a 9999-12-31 cutoff still counts an aged terminal qitem", async () => {
    await doneAt("2026-11-26T12:00:00.000Z");
    expect(countArchivableTransitions(db, { nowIso: "+010000-01-01T12:00:00.000Z", transitionsRetentionDays: 1 }, new SqliteQueueTransitions(db)).stale).toBe(1);
  });

  it("review/gather.ts:832 through ReviewGatherer: in-progress slice work due in 2026 is overdue at a 9999-12-31 now", async () => {
    const slices = mkdtempSync(join(tmpdir(), "laqq-slices-"));
    try {
      const health = (now: string) => new ReviewGatherer({ files: nodeReviewFiles, queueTransitions: new SqliteQueueTransitions(db), queueItems: new SqliteQueueItems(db), repository: createNodeWorkspaceRepository(), records: new SqliteReviewRecords(db), actionQuestions: new SqliteMissionControlAuditSearch(db),
        indexer: new SliceIndexer({ files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(db), slicesRoot: slices, dogfoodEvidenceRoot: null, clock: nodeMonotonicClock }), gitRepoPath: null, clock: { now: () => instantOf(new Date(now)) } }).composeRig().agents.coordinationHealth;
      const row = await queue.create({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "slice work", nudge: false, tags: ["slice:demo"] });
      db.prepare("UPDATE queue_items SET state = 'in-progress', closure_required_at = ? WHERE qitem_id = ?").run("2026-11-26T13:00:00.000Z", row.qitemId);
      expect(health("9999-12-30T12:00:00.000Z")).toContain("· 1 overdue");
      expect(health("9999-12-31T12:00:00.000Z")).toContain("· 1 overdue");
    } finally {
      rmSync(slices, { recursive: true, force: true });
    }
  });

  it("review/gather.ts:832 (its WHERE predicate, verbatim, on queue_items): a 2026 deadline is before a 9999-12-31 now", async () => {
    const id = await rowAt("2026-11-26T12:00:00.000Z");
    db.prepare("UPDATE queue_items SET closure_required_at = ? WHERE qitem_id = ?").run("2026-11-26T13:00:00.000Z", id);
    const rows = db.prepare("SELECT qitem_id FROM queue_items WHERE closure_required_at IS NOT NULL AND closure_required_at < ?")
      .all(storedDayCeiling(instantOf(new Date("9999-12-31T12:00:00.000Z"))));
    expect(rows).toHaveLength(1);
  });
});

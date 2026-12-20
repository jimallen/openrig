import { systemClock } from "../src/adapters/system-clock.js";
import { instantOf } from "../src/domain/time-values.js";
import { daemonOutboxIdAuthority } from "../src/domain/outbox-handler.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { SqliteStreamItems } from "../src/adapters/sqlite-stream-items.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
// OF-168 (a3): a filter that runs over a saved JSON column cannot match a row whose column is not JSON (json_valid() AND ...), so the
// row drops out of the filtered result. Which rows match is unchanged; the filtered result now NAMES the rows it could not read
// (in the result, the coverage row or the log), so a filtered listing or count is not read as complete. Jim, 2026-10-28.
//
// One input of one site per row, each beside a control with nothing damaged:
//   audit browse scope filters -> `unreadableAuditNotes` on the result (routes/mission-control.ts GET /audit serves the result)
//   queue list --tag           -> log line (callers: health/health-diagnosis.ts, health/health-passive-ceremony.ts)
//   stream list hintTag        -> log line
// (The stuck sweep's seat-target successor check is named in queue-stuck-sweep.test.ts, beside its other rows.)
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueNudgeTransport } from "../src/domain/queue-repository.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { StreamStore } from "../src/domain/stream-store.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { parseInstant, timeTextOf } from "../src/domain/time-values.js";
import { MissionControlAuditBrowse } from "../src/domain/mission-control/audit-browse.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { namedRows, nameRowsThrottled, resetNamedRowThrottle } from "../src/domain/named-rows.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { SqliteMissionControlActionStore } from "../src/adapters/sqlite-mission-control-action-store.js";
import { SqliteMissionControlAuditSearch } from "../src/adapters/sqlite-mission-control-audit-search.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { must } from "./helpers/must.js";

const NOT_JSON = "{not json";
const A = "a@rig";
const B = "b@rig";

describe("audit browse scope filters", () => {
  let db: Database.Database;
  let log: MissionControlActionLog;
  let browse: MissionControlAuditBrowse;
  let qitemId: string;
  beforeEach(async () => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    qitemId = (await repo.create({ sourceSession: A, destinationSession: B, body: "audited", nudge: false })).qitemId;
    log = new MissionControlActionLog(new SqliteMissionControlActionStore(db));
    browse = new MissionControlAuditBrowse(new SqliteMissionControlAuditSearch(db));
  });
  afterEach(() => db.close());

  const record = (actedAt: string, actorSession: string, auditNotes: Record<string, unknown>) =>
    log.record({ actionVerb: "approve", qitemId: mintQitemId(qitemId), actorSession, beforeState: { a: 1 }, afterState: { a: 2 }, actedAt: parseInstant(actedAt), auditNotes });
  const damage = (actionId: string) => db.prepare("UPDATE mission_control_actions SET audit_notes_json = ? WHERE action_id = ?").run(NOT_JSON, actionId);
  const NOTES = { scope_tier: "mission", scope_id: "m1", scope_path: "p/m1", approval_scope: "all" };

  it.each([{ scopeTier: "mission" }, { scopeId: "m1" }, { scopePath: "p/m1" }, { approvalScope: "all" }])(
    "a scope filter %o names the damaged row; the matching rows are exactly the readable match", (filter) => {
      const good = record("2026-05-04T03:00:00.000Z", "alice@r", NOTES);
      const bad = record("2026-05-04T03:01:00.000Z", "alice@r", { scope_tier: "mission" });
      damage(bad.actionId);

      const result = browse.query(filter);

      expect(result.rows.map((r) => r.actionId)).toEqual([good.actionId]);
      expect(result.unreadableAuditNotes).toEqual([bad.actionId]);
    });

  it("control: with no scope filter the damaged row is listed and nothing is named", () => {
    const good = record("2026-05-04T03:00:00.000Z", "alice@r", NOTES);
    const bad = record("2026-05-04T03:01:00.000Z", "alice@r", NOTES);
    damage(bad.actionId);

    const result = browse.query({});

    expect(result.rows.map((r) => r.actionId).sort()).toEqual([good.actionId, bad.actionId].sort());
    expect("unreadableAuditNotes" in result).toBe(false);
  });

  it("control: a scope filter over nothing damaged names nothing", () => {
    record("2026-05-04T03:00:00.000Z", "alice@r", NOTES);

    expect("unreadableAuditNotes" in browse.query({ scopeTier: "mission" })).toBe(false);
  });

  it("only damaged rows that match every OTHER filter are named (actor, window, cursor)", () => {
    const mine = record("2026-05-04T03:00:00.000Z", "alice@r", NOTES);
    const theirs = record("2026-05-04T03:01:00.000Z", "bob@r", NOTES);
    const early = record("2026-05-01T03:00:00.000Z", "alice@r", NOTES);
    damage(mine.actionId);
    damage(theirs.actionId);
    damage(early.actionId);

    expect(browse.query({ scopeTier: "mission", actorSession: "alice@r", since: timeTextOf("2026-05-03T00:00:00.000Z") }).unreadableAuditNotes).toEqual([mine.actionId]);
    expect(browse.query({ scopeTier: "mission", actorSession: "carol@r" }).unreadableAuditNotes, "no row of that actor").toBeUndefined();
    // The cursor is insertion order (rowid): `mine` was recorded first, `early` last.
    expect(browse.query({ scopeTier: "mission", beforeId: early.actionId, actorSession: "alice@r" }).unreadableAuditNotes, "only rows before the cursor").toEqual([mine.actionId]);
    expect(browse.query({ scopeTier: "mission", beforeId: mine.actionId, actorSession: "alice@r" }).unreadableAuditNotes, "nothing before the first row").toBeUndefined();
  });

  it("a NULL audit_notes_json is not damage", () => {
    const row = record("2026-05-04T03:00:00.000Z", "alice@r", NOTES);
    db.prepare("UPDATE mission_control_actions SET audit_notes_json = NULL WHERE action_id = ?").run(row.actionId);

    expect("unreadableAuditNotes" in browse.query({ scopeTier: "mission" })).toBe(false);
  });

  it("at most 20 damaged rows are named, newest first, and the rest are counted", () => {
    const ids: string[] = [];
    for (let i = 0; i < 22; i += 1) {
      const row = record(`2026-05-04T03:${String(i).padStart(2, "0")}:00.000Z`, "alice@r", NOTES);
      damage(row.actionId);
      ids.push(row.actionId);
    }

    const result = browse.query({ scopeTier: "mission" });

    expect(result.unreadableAuditNotes).toHaveLength(20);
    expect(must(result.unreadableAuditNotes)[0]).toBe(ids[21]);
    expect(result.unreadableAuditNotesMore).toBe(2);
  });

  it("the 'more' count is of the rows that match the other filters, not of every damaged row", () => {
    for (let i = 0; i < 21; i += 1) damage(record(`2026-05-04T03:${String(i).padStart(2, "0")}:00.000Z`, "alice@r", NOTES).actionId);
    for (let i = 0; i < 3; i += 1) damage(record(`2026-05-04T04:${String(i).padStart(2, "0")}:00.000Z`, "bob@r", NOTES).actionId);

    const result = browse.query({ scopeTier: "mission", actorSession: "alice@r" });

    expect(result.unreadableAuditNotes).toHaveLength(20);
    expect(result.unreadableAuditNotesMore).toBe(1);
  });

  it("exactly 20 damaged rows are all named, with no 'more' marker", () => {
    for (let i = 0; i < 20; i += 1) damage(record(`2026-05-04T03:${String(i).padStart(2, "0")}:00.000Z`, "alice@r", NOTES).actionId);

    const result = browse.query({ scopeTier: "mission" });

    expect(result.unreadableAuditNotes).toHaveLength(20);
    expect("unreadableAuditNotesMore" in result).toBe(false);
  });
});

describe("queue list --tag", () => {
  let db: Database.Database;
  let repo: ComposedQueueRepository;
  let elapsedMs = 0;
  let lines: string[];
  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    elapsedMs = 0;
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, validateRig: () => true, monotonicClock: { nowMs: () => elapsedMs } });
    resetNamedRowThrottle();
    lines = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => { lines.push(String(line)); });
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); db.close(); });

  const item = (tags: string[]) => repo.create({ sourceSession: A, destinationSession: B, body: "x", tags, nudge: false });
  const damageTags = (qitemId: string, text: string) => db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(text, qitemId);
  const named = () => lines.filter((line) => line.includes("[queue] list --tag"));

  it("names the row whose damaged tags still carry the quoted tag text; the listing is the readable matches only", async () => {
    const good = await item(["health-diagnosis"]);
    const bad = await item(["health-diagnosis"]);
    damageTags(bad.qitemId, '["health-diagnosis"');

    const rows = repo.list({ tag: "health-diagnosis" });

    expect(rows.map((r) => r.qitemId)).toEqual([good.qitemId]);
    expect(named()).toHaveLength(1);
    expect(named()[0]).toContain(bad.qitemId);
    expect(named()[0]).toContain("saved tags are not readable JSON");
  });

  it("names at most 20 rows and counts the rest", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 22; i += 1) {
      const row = await item(["health-diagnosis"]);
      damageTags(row.qitemId, '["health-diagnosis"');
      ids.push(row.qitemId);
    }
    // findDamagedTagRows lists oldest first (ts_created, qitem_id): make that order the insertion order.
    ids.forEach((id, i) => db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(`2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z`, id));

    repo.list({ tag: "health-diagnosis" });

    expect(named()).toHaveLength(1);
    expect(named()[0]).toContain("and 2 more");
    expect(named()[0]).toContain(must(ids[19]));
    expect(named()[0]).not.toContain(must(ids[20]));
    expect(named()[0]).not.toContain(must(ids[21]));
  });

  it("names a row once per 10 minutes, not on every call; a new damaged row is named at once, and the old one again after 10 minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2031-01-01T00:00:00.000Z"));
    const first = await item(["health-diagnosis"]);
    damageTags(first.qitemId, '["health-diagnosis"');

    repo.list({ tag: "health-diagnosis" });
    repo.list({ tag: "health-diagnosis" });
    vi.setSystemTime(new Date("2031-01-01T00:09:59.000Z")); elapsedMs = 599_000;
    repo.list({ tag: "health-diagnosis" });
    expect(named(), "one line for the first row however often it is listed").toHaveLength(1);

    const second = await item(["health-diagnosis"]);
    damageTags(second.qitemId, '["health-diagnosis"');
    repo.list({ tag: "health-diagnosis" });
    expect(named()).toHaveLength(2);
    expect(named()[1]).toContain(second.qitemId);
    expect(named()[1], "only the row that is due").not.toContain(first.qitemId);

    vi.setSystemTime(new Date("2031-01-01T00:10:01.000Z")); elapsedMs = 601_000;
    repo.list({ tag: "health-diagnosis" });
    expect(named()).toHaveLength(3);
    expect(named()[2]).toContain(first.qitemId);
  });

  it("control: nothing damaged, nothing named", async () => {
    await item(["health-diagnosis"]);

    repo.list({ tag: "health-diagnosis" });

    expect(named()).toEqual([]);
  });

  it("a damaged row for another tag, or only a prefix of this one, is not named", async () => {
    const other = await item(["other"]);
    damageTags(other.qitemId, '["other"');
    const longer = await item(["health-diagnosis-x"]);
    damageTags(longer.qitemId, '["health-diagnosis-x"');

    repo.list({ tag: "health-diagnosis" });

    expect(named()).toEqual([]);
  });

  it("a listing with no tag filter names nothing, even with a damaged row", async () => {
    const bad = await item(["health-diagnosis"]);
    damageTags(bad.qitemId, '["health-diagnosis"');

    repo.list({});

    expect(named()).toEqual([]);
  });
});

describe("stream list hintTag", () => {
  let db: Database.Database;
  let stream: StreamStore;
  let streamElapsedMs = 0;
  let lines: string[];
  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const streamBus = new EventBus(new SqliteRigEventLog(db));
    streamElapsedMs = 0;
    stream = new StreamStore(new SqliteStreamItems(db, streamBus, { nowMs: () => streamElapsedMs }), streamBus);
    resetNamedRowThrottle();
    lines = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => { lines.push(String(line)); });
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); db.close(); });

  const named = () => lines.filter((line) => line.includes("[stream] list hintTag"));
  const damage = (streamItemId: string, text: string) => db.prepare("UPDATE stream_items SET hint_tags = ? WHERE stream_item_id = ?").run(text, streamItemId);

  it("names the item whose damaged hint_tags still carry the quoted tag; the matches are the readable ones", () => {
    const good = stream.emit({ sourceSession: "a@r", body: "x", hintTags: ["t"] });
    const bad = stream.emit({ sourceSession: "a@r", body: "y", hintTags: ["t"] });
    damage(bad.streamItemId, '["t"');

    const items = stream.list({ hintTag: "t" });

    expect(items.map((i) => i.streamItemId)).toEqual([good.streamItemId]);
    expect(named()).toHaveLength(1);
    expect(named()[0]).toContain(bad.streamItemId);
  });

  it("names at most 20 items and counts the rest", () => {
    const ids: string[] = [];
    for (let i = 0; i < 22; i += 1) {
      const row = stream.emit({ sourceSession: "a@r", body: `x${String(i)}`, hintTags: ["t"] });
      damage(row.streamItemId, '["t"');
      ids.push(row.streamItemId);
    }
    db.prepare("UPDATE stream_items SET ts_emitted = '2026-01-01T00:00:00.000Z'").run();
    ids.forEach((id, i) => db.prepare("UPDATE stream_items SET stream_sort_key = ? WHERE stream_item_id = ?").run(`k-${String(i).padStart(2, "0")}`, id));

    stream.list({ hintTag: "t" });

    expect(named()).toHaveLength(1);
    expect(named()[0]).toContain("and 2 more");
    expect(named()[0]).toContain(must(ids[19]));
    expect(named()[0]).not.toContain(must(ids[20]));
    expect(named()[0]).not.toContain(must(ids[21]));
  });

  it("names an item once per 10 minutes, not on every call", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2031-01-01T00:00:00.000Z"));
    const bad = stream.emit({ sourceSession: "a@r", body: "y", hintTags: ["t"] });
    damage(bad.streamItemId, '["t"');

    stream.list({ hintTag: "t" });
    stream.list({ hintTag: "t" });
    expect(named()).toHaveLength(1);

    vi.setSystemTime(new Date("2031-01-01T00:10:01.000Z")); streamElapsedMs = 601_000;
    stream.list({ hintTag: "t" });
    expect(named()).toHaveLength(2);
  });

  it("control: nothing damaged, nothing named", () => {
    stream.emit({ sourceSession: "a@r", body: "x", hintTags: ["t"] });

    stream.list({ hintTag: "t" });

    expect(named()).toEqual([]);
  });

  it("only a damaged item that matches every other filter is named (source session)", () => {
    const mine = stream.emit({ sourceSession: "a@r", body: "x", hintTags: ["t"] });
    const theirs = stream.emit({ sourceSession: "b@r", body: "y", hintTags: ["t"] });
    damage(mine.streamItemId, '["t"');
    damage(theirs.streamItemId, '["t"');

    stream.list({ hintTag: "t", sourceSession: "a@r" });

    expect(named()).toHaveLength(1);
    expect(named()[0]).toContain(mine.streamItemId);
    expect(named()[0]).not.toContain(theirs.streamItemId);
  });

  it("a different tag, a prefix of the tag, and a listing without a hintTag name nothing", () => {
    const other = stream.emit({ sourceSession: "a@r", body: "x", hintTags: ["tt"] });
    damage(other.streamItemId, '["tt"');

    stream.list({ hintTag: "t" });
    stream.list({});

    expect(named()).toEqual([]);
  });
});

describe("named-rows helper", () => {
  beforeEach(resetNamedRowThrottle);

  it("namedRows spells out the first 20 and counts the rest", () => {
    const ids = Array.from({ length: 25 }, (_, i) => `r${String(i)}`);
    expect(namedRows(ids)).toBe(`${ids.slice(0, 20).join(", ")} and 5 more`);
    expect(namedRows(ids.slice(0, 20))).toBe(ids.slice(0, 20).join(", "));
    expect(namedRows(["a", "b"], 7)).toBe("a, b and 5 more");
  });

  it("nameRowsThrottled emits the ids that are due, and nothing when none is; scopes are independent", () => {
    const seen: string[][] = [];
    const emit = (due: string[]) => { seen.push(due); };
    nameRowsThrottled("s1", ["a", "b"], emit, { nowMs: () => 1_000 });
    nameRowsThrottled("s1", ["a", "b"], emit, { nowMs: () => 1_000 + 599_999 });
    nameRowsThrottled("s1", ["a", "c"], emit, { nowMs: () => 1_000 + 599_999 });
    nameRowsThrottled("s2", ["a"], emit, { nowMs: () => 1_000 + 599_999 });
    nameRowsThrottled("s1", ["a"], emit, { nowMs: () => 1_000 + 600_000 });

    expect(seen).toEqual([["a", "b"], ["c"], ["a"], ["a"]]);
  });
});

describe("wake-intent grouping: a pending peer whose tags are not JSON is named when it is not coalesced", () => {
  let db: Database.Database;
  let repo: ComposedQueueRepository;
  let outbox: OutboxHandler;
  let lines: string[];
  let sent: string[];
  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    resetNamedRowThrottle();
    outbox = new OutboxHandler(db);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    repo.attachOutbox(outbox, testOutboxPorts(db).seatDirectory);
    sent = [];
    const transport: QueueNudgeTransport = { send(session) { sent.push(session); return Promise.resolve({ ok: true, verified: true }); } };
    repo.attachTransport(transport);
    lines = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => { lines.push(String(line)); });
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  const groupLines = () => lines.filter((line) => line.includes("[queue] wake group"));
  async function seed(peerTags: string) {
    const target = await repo.create({ nudge: false, sourceSession: "planner@rig", destinationSession: "owner@rig", body: "target" });
    const targetWakeId = `wake-intent-${target.qitemId}`;
    outbox.record({ messageClass: "content", outboxId: targetWakeId, daemonIdAuthority: daemonOutboxIdAuthority(targetWakeId), senderSession: "planner@rig", destinationSession: "owner@rig", body: "wake", tags: ["queue:return:c1"], auditPointer: target.qitemId }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), "owner@rig"));
    outbox.record({ messageClass: "content", outboxId: "wake-intent-peer", daemonIdAuthority: daemonOutboxIdAuthority("wake-intent-peer"), senderSession: "planner@rig", destinationSession: "owner@rig", body: "wake", tags: ["queue:return:c1"], auditPointer: target.qitemId }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), "owner@rig"));
    db.prepare("UPDATE outbox_entries SET tags = ? WHERE outbox_id = 'wake-intent-peer'").run(peerTags);
    return target;
  }

  it("names the peer whose damaged tags still carry the correlation tag; the wake is delivered and the peer is not grouped", async () => {
    await seed('["queue:return:c1"');

    const tally = await repo.drainPendingWakeIntents();

    expect(tally.delivered).toBe(1);
    expect(sent).toEqual(["owner@rig"]);
    expect(groupLines()).toHaveLength(1);
    expect(groupLines()[0]).toContain("wake-intent-peer");
    expect(groupLines()[0]).toContain("saved tags are not readable JSON");
  });

  it("names it once per 10 minutes, not on every drain", async () => {
    await seed('["queue:return:c1"');

    await repo.drainPendingWakeIntents();
    await repo.drainPendingWakeIntents();

    expect(groupLines()).toHaveLength(1);
  });

  it("control: a damaged peer whose tags no longer carry the correlation text, or a readable group, names nothing", async () => {
    await seed("{not json");
    await repo.drainPendingWakeIntents();
    expect(groupLines()).toEqual([]);
  });

  it("throttles wake-peers naming by monotonicClock, not wall clock, across forward and backward wall jumps (workspaces-39r49 L797)", async () => {
    let wallMs = Date.parse("2031-05-01T12:00:00.000Z");
    let monoMs = 1_000_000;
    const jumpRepo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), {
      clock: { now: () => instantOf(new Date(wallMs)) },
      monotonicClock: { nowMs: () => monoMs },
      validateRig: () => true,
    });
    jumpRepo.attachOutbox(outbox, testOutboxPorts(db).seatDirectory);
    jumpRepo.attachTransport({ send(session) { sent.push(session); return Promise.resolve({ ok: true, verified: true }); } });

    const dir = new DbSeatDirectory(db, new SqliteSessionRecords(db));
    const stageWake = async (suffix: string) => {
      const target = await jumpRepo.create({ nudge: false, sourceSession: "planner@rig", destinationSession: "owner@rig", body: `target-${suffix}` });
      const wakeId = `wake-intent-jump-${suffix}`;
      outbox.record({ messageClass: "content", outboxId: wakeId, daemonIdAuthority: daemonOutboxIdAuthority(wakeId), senderSession: "planner@rig", destinationSession: "owner@rig", body: "wake", tags: ["queue:return:c1"], auditPointer: target.qitemId }, targetNodeAtAdmission(dir, "owner@rig"));
      return target;
    };

    const first = await stageWake("1");
    outbox.record({ messageClass: "content", outboxId: "wake-intent-peer-jump", daemonIdAuthority: daemonOutboxIdAuthority("wake-intent-peer-jump"), senderSession: "planner@rig", destinationSession: "owner@rig", body: "wake", tags: ["queue:return:c1"], auditPointer: first.qitemId }, targetNodeAtAdmission(dir, "owner@rig"));
    db.prepare("UPDATE outbox_entries SET tags = ? WHERE outbox_id = 'wake-intent-peer-jump'").run('["queue:return:c1"');

    await jumpRepo.drainPendingWakeIntents();
    expect(groupLines()).toHaveLength(1);

    // Wall jumps +15 min forward while monotonic advances only +1 s: must stay throttled.
    wallMs += 15 * 60_000;
    monoMs += 1_000;
    await stageWake("2");
    await jumpRepo.drainPendingWakeIntents();
    expect(groupLines()).toHaveLength(1);

    // Wall jumps -30 min backward while monotonic advances +10 min: must log again.
    wallMs -= 30 * 60_000;
    monoMs += 10 * 60_000;
    await stageWake("3");
    await jumpRepo.drainPendingWakeIntents();
    expect(groupLines()).toHaveLength(2);
  });
});

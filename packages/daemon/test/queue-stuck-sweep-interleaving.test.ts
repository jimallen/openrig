// workspaces-bh7w0, review 378. The stuck sweep gives the daemon its turn while it runs, so any queue verb can land between two of its
// steps. Each case here lands one change at EVERY turn of a pass, one pass for each turn, and asks two things: nothing is filed on the row
// after the change, and its unchanged neighbour is still filed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { HumanFragment } from "../src/domain/gateway/human-registry.js";
import { qitemId as mintQitemId, type QitemId } from "../src/domain/qitem-id.js";
import { createStuckSweepStatus, runStuckSweep, STUCK_SWEEP_FINDING_TAG, STUCK_SWEEP_PAGE_ROWS } from "../src/domain/queue/queue-stuck-sweep.js";
import type { QueueItem } from "../src/domain/queue-repository.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";
import { queueClock } from "./helpers/queue-clock.js";

const OWNER: HumanFragment = { entityId: "human-owner", class: "human", displayName: "Owner", address: "human-owner@external",
  connectorBindings: [{ kind: "slack", connectorRef: "U0OWNER", secretsRef: "vault:slack", role: "primary" }], prefs: { deliveryClass: "A" } };
const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();

let db: Database.Database;
let repo: ComposedQueueRepository;
let jobs: SqliteWatchdogJobs;
let working: Set<string>;
let late: number;
let humans: HumanFragment[]; // with a human registered, the operator's inbox can be that human's and not a held one
beforeEach(() => {
  db = createDb();
  migrate(db, ALL_MIGRATIONS);
  jobs = new SqliteWatchdogJobs(db, systemClock);
  working = new Set();
  late = 0;
  humans = [];
  // A seat of its own, so that an address without one is not taken for a pane.
  db.prepare("INSERT INTO rigs(id,name) VALUES ('fixture-rig','r')").run();
  db.prepare("INSERT INTO nodes(id,rig_id,logical_id,runtime,profile) VALUES ('fixture-node','fixture-rig','worker','codex','none')").run();
  repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true,
    loadHumanRegistry: () => ({ ok: true as const, entities: humans }) });
  repo.attachActivityReader((session) => ({ activity: working.has(session) ? "working" : "idle-at-prompt", needsInput: { count: 0, reason: null }, decidedBy: "self-report" }));
});
afterEach(() => { db.close(); });

const set = (id: QitemId, column: string, value: string | null): void => { db.prepare(`UPDATE queue_items SET ${column} = ? WHERE qitem_id = ?`).run(value, id); };
const ageHistory = (id: QitemId, minutes: number): void => { db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(ago(minutes), id); };
const seatOf = (id: QitemId): string => must(repo.getById(id)).destinationSession;
const note = (id: QitemId, text: string): void => { repo.update({ qitemId: id, actorSession: seatOf(id), transitionNote: text }); };
const claim = (id: QitemId): void => { repo.claim({ qitemId: id, destinationSession: seatOf(id) }); };
const release = (id: QitemId): void => { repo.unclaim(id, seatOf(id), "not mine"); };
const finish = (id: QitemId): void => { repo.update({ qitemId: id, actorSession: seatOf(id), state: "done", closureReason: "no-follow-on" }); };
const handOn = (id: QitemId): void => { void repo.handoff({ qitemId: id, fromSession: seatOf(id), toSession: "next@r", nudge: false }); };
const remove = (id: QitemId): void => { for (const table of ["queue_transition_wakes", "queue_transitions", "queue_items"]) db.prepare(`DELETE FROM ${table} WHERE qitem_id = ?`).run(id); };
const damage = (id: QitemId): void => { set(id, "tags", "[not json"); };
const noticeSpec = (minutes: number, deliveryStatus: string): string => JSON.stringify({ context: { queue_wait: { notice: { at: ago(minutes), deliveryStatus } } } });
const armOn = (id: QitemId, jobId: string): void => {
  db.prepare("INSERT INTO queue_transition_wakes (transition_id, qitem_id, phase, wake_kind, wake_ref) SELECT MAX(transition_id), qitem_id, 'armed', 'watchdog', ? FROM queue_transitions WHERE qitem_id = ? GROUP BY qitem_id").run(jobId, id);
};
const arm = (id: QitemId, minutes = 24 * 60): string => {
  const job = jobs.register({ policy: "periodic-reminder", targetSession: seatOf(id), registeredBySession: "ops@r", intervalSeconds: 600, specYaml: noticeSpec(minutes, "failed") });
  armOn(id, job.jobId);
  return job.jobId;
};
const refOf = (id: QitemId): string => must(repo.getParkWakeStatus(id)?.ref);
const wakeSpec = (id: QitemId, spec: string): void => { db.prepare("UPDATE watchdog_jobs SET spec_yaml = ? WHERE job_id = ?").run(spec, refOf(id)); };
const receipt = (id: QitemId, kind: "posted" | "transport-failed"): void => {
  const owner = must(repo.transitionLog.latestOwnerNotificationForQitem(id));
  repo.update({ qitemId: id, actorSession: "daemon@kernel", transitionNote: `slack-owner-notification-${kind} notification_key=${id}:${String(owner.transitionId)} level=ALERT ${kind === "posted" ? "message_ts=1.2" : "detail=http-500"}` });
};
const ladder = (id: QitemId): void => { repo.update({ qitemId: id, actorSession: "wake-ladder@system", transitionNote: "wake-attempt: 1 of 3" }); };
const successor = (id: QitemId): void => { void repo.create({ qitemId: id, sourceSession: "sender@r", destinationSession: "next@r", body: "on", nudge: false }); };

interface Kind { readonly name: string; readonly dest?: string; readonly stick: (id: QitemId) => void; readonly changes: Record<string, (id: QitemId) => void> }
const common = { "closed": finish, "removed": remove, "made unreadable": damage };
const parkByHand = (id: QitemId): void => { set(id, "state", "blocked"); };
const KINDS: readonly Kind[] = [
  { name: "overdue-claim", stick: (id) => { claim(id); set(id, "closure_required_at", ago(60)); }, changes: {
    ...common, "released": release, "handed on": handOn, "parked": parkByHand,
    "released and claimed again": (id) => { release(id); claim(id); },
    "given a later deadline": (id) => { set(id, "closure_required_at", ago(-60)); }, "freed of its deadline": (id) => { set(id, "closure_required_at", null); } } },
  { name: "stalled-after-claim", stick: (id) => { claim(id); set(id, "claimed_at", ago(60)); ageHistory(id, 60); }, changes: {
    ...common, "released": release, "handed on": handOn, "parked": parkByHand,
    "released and claimed again": (id) => { release(id); claim(id); },
    "given a progress note": (id) => { note(id, "halfway there"); },
    "given a heartbeat": (id) => { set(id, "last_heartbeat", ago(0)); },
    "worked on by its seat": (id) => { working.add(seatOf(id)); } } },
  { name: "unconsumed-wait", stick: (id) => { parkByHand(id); ageHistory(id, 48 * 60); arm(id); }, changes: {
    ...common, "answered": (id) => { note(id, "seen, still waiting"); },
    "unparked": (id) => { set(id, "state", "in-progress"); set(id, "claimed_at", ago(0)); },
    "freed of its timer": (id) => { db.prepare("UPDATE watchdog_jobs SET state = 'stopped' WHERE job_id = ?").run(refOf(id)); },
    "given a new notice": (id) => { wakeSpec(id, noticeSpec(0, "ok")); },
    "given a timer with no notice": (id) => { wakeSpec(id, "{}"); },
    "passed over by a newer row on its timer": (id) => {
      const newer = mintQitemId(`qitem-20990101000000-${id.slice(-8)}`);
      void repo.create({ qitemId: newer, sourceSession: "sender@r", destinationSession: "next@r", body: "on", nudge: false });
      armOn(newer, refOf(id));
    },
    "parked on another timer": (id) => { note(id, "re-armed"); arm(id, 0); },
    "worked on after a delivered notice": (id) => { wakeSpec(id, noticeSpec(24 * 60, "ok")); working.add(seatOf(id)); } } },
  { name: "undelivered-wake", stick: (id) => { set(id, "last_nudge_result", "failed:tmux session not found"); }, changes: {
    ...common, "woken": (id) => { set(id, "last_nudge_result", "verified"); }, "claimed": claim, "handed on": handOn, "parked": parkByHand,
    "taken up by the wake ladder": ladder, "given to the operator's inbox": (id) => { set(id, "destination_session", "human@kernel"); } } },
  { name: "an ask the transport failed", dest: "human-owner@external", stick: (id) => { receipt(id, "transport-failed"); }, changes: { ...common, "posted": (id) => { receipt(id, "posted"); } } },
  { name: "unclaimed-obligation", stick: (id) => { set(id, "ts_created", ago(120)); }, changes: {
    ...common, "claimed": claim, "handed on": handOn, "parked": parkByHand, "taken up by the wake ladder": ladder,
    "claimed and handed back": (id) => { claim(id); release(id); },
    "given to the operator's inbox": (id) => { set(id, "destination_session", "human@kernel"); } } },
  { name: "an old ask to a human", dest: "human-owner@external", stick: (id) => { set(id, "ts_created", ago(120)); ageHistory(id, 120); }, changes: { ...common, "posted": (id) => { receipt(id, "posted"); } } },
  { name: "dangling-closure", stick: (id) => { set(id, "state", "done"); set(id, "closure_reason", "handed_off_to"); set(id, "closure_target", `qitem-20990101000000-${id.slice(-8)}`); }, changes: {
    "removed": remove, "made unreadable": damage,
    "verified elsewhere": (id) => { note(id, `custody-verified: ${must(must(repo.getById(id)).closureTarget)} seen on the parent host`); },
    "given its successor": (id) => { successor(mintQitemId(must(must(repo.getById(id)).closureTarget))); },
    "opened again": (id) => { set(id, "state", "pending"); set(id, "closure_reason", null); set(id, "closure_target", null); },
    "given another closure": (id) => { set(id, "closure_reason", "no-follow-on"); set(id, "closure_target", null); } } },
  { name: "a closure that names a seat", stick: (id) => { set(id, "state", "handed-off"); set(id, "closure_reason", "handed_off_to"); set(id, "handed_off_to", "next@r"); set(id, "closure_target", "other@r"); }, changes: {
    "put right": (id) => { set(id, "closure_target", "next@r"); },
    "given its successor": (id) => { void repo.create({ sourceSession: seatOf(id), destinationSession: "other@r", body: "on", chainOfRecord: [id], nudge: false }); } } },
];

const findingsOn = (id: QitemId): QueueItem[] => repo.list({ limit: 500 }).filter((item) => (item.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG) && (item.tags ?? []).some((tag) => tag.startsWith("stuck-sweep:") && tag.endsWith(`:${id}`)));
const filedOn = (id: QitemId): number => (db.prepare("SELECT COUNT(*) AS n FROM queue_items WHERE tags LIKE '%\"stuck-sweep-finding\"%' AND tags LIKE ?").get(`%:${id}"%`) as { n: number }).n;
const mkRow = (dest: string): Promise<QueueItem> => repo.create({ sourceSession: "sender@r", destinationSession: dest, body: "work", nudge: false,
  ...(dest === OWNER.address ? { summary: "A or B?", evidenceRef: "rig queue show x", humanIntent: "decision" as const } : {}) });
const sweep = (yieldToLoop: () => Promise<void>) => runStuckSweep({ queueRepo: repo, clock: queueClock(() => new Date(Date.now() + late)), hostRegistryPath: testHostRegistryPath, loopYield: { yieldToLoop },
  credentialFiles: NO_CREDENTIAL_FILES, status: createStuckSweepStatus(queueClock(() => new Date())), resolveOrchestrator: () => null, unclaimedAgeMinutes: 60, log: () => { return; }, isRegisteredHost: () => false });

/** One pass for each turn of the loop, each from the same rows, with the change landing in that turn. Ends with the pass that had no such turn. */
async function atEveryTurn(land: () => void, check: (turn: number, landed: boolean) => void): Promise<number> {
  for (let at = 1; ; at++) {
    let turn = 0;
    db.exec("SAVEPOINT one_pass");
    const result = await sweep(() => { if (++turn === at) land(); return Promise.resolve(); });
    expect(result.error).toBeUndefined();
    check(at, turn >= at);
    db.exec("ROLLBACK TO one_pass");
    db.exec("RELEASE one_pass");
    working.clear();
    late = 0;
    if (turn < at) return at - 1;
  }
}

describe("a change that lands while the stuck sweep runs (workspaces-bh7w0)", () => {
  const cases = KINDS.flatMap(({ name, dest, stick, changes }) => Object.entries(changes).map(([change, land]) => ({ name, change, dest: dest ?? "moved@r", stick, land })));
  it.each(cases)("$name: files nothing on a row once it was $change, and still files its neighbour", async ({ dest, stick, land }) => {
    if (dest === OWNER.address) humans = [OWNER];
    const [moved, neighbour] = [await mkRow(dest), await mkRow(dest === "moved@r" ? "neighbour@r" : dest)];
    for (const row of [moved, neighbour]) stick(row.qitemId);
    let before = 0;
    let filedBefore = 0;
    const turns = await atEveryTurn(() => { before = filedOn(moved.qitemId); land(moved.qitemId); }, (turn, landed) => {
      expect([turn, filedOn(moved.qitemId)]).toEqual([turn, landed ? before : 1]);
      expect([turn, filedOn(neighbour.qitemId)]).toEqual([turn, 1]);
      if (landed && before === 1) filedBefore++;
    });
    // The turns fall on both sides of the write: some before it, some after.
    expect(filedBefore).toBeGreaterThan(0);
    expect(filedBefore).toBeLessThan(turns);
  });

  it("files a row that is stuck in another way by now under that way, never under the way it was", async () => {
    const row = await mkRow("moved@r");
    set(row.qitemId, "ts_created", ago(120));
    let before = 0;
    await atEveryTurn(() => { before = filedOn(row.qitemId); set(row.qitemId, "last_nudge_result", "failed:tmux session not found"); }, (turn, landed) => {
      const kinds = findingsOn(row.qitemId).flatMap(({ tags }) => (tags ?? []).filter((tag) => tag.startsWith("stuck-sweep:unclaimed-obligation:")));
      expect([turn, kinds.length]).toEqual([turn, landed ? before : 1]);
    });
  });

  it.each([1, 2, 3, 5, 8, 13])("nothing runs between judging a row and writing its finding: a change %s promise steps after a turn is seen, or comes after the write", async (steps) => {
    const row = await mkRow("moved@r");
    claim(row.qitemId);
    set(row.qitemId, "claimed_at", ago(60));
    ageHistory(row.qitemId, 60);
    let before = -1;
    const later = async (): Promise<void> => {
      for (let step = 0; step < steps; step++) await Promise.resolve();
      before = filedOn(row.qitemId);
      note(row.qitemId, "halfway there");
    };
    await atEveryTurn(() => { before = -1; void later(); }, (turn) => {
      if (before !== -1) expect([turn, filedOn(row.qitemId)]).toEqual([turn, before]);
      before = -1;
    });
  });

  it.each([["a claim whose quiet time ran out", "stalled-after-claim"], ["an unclaimed row", "unclaimed-obligation"]])("judges %s by the time of the write, not of the start of the pass", async (_what, kind) => {
    const row = await mkRow("moved@r");
    if (kind === "stalled-after-claim") { claim(row.qitemId); set(row.qitemId, "claimed_at", ago(60)); ageHistory(row.qitemId, 60); } else set(row.qitemId, "ts_created", ago(120));
    let turn = 0;
    await sweep(() => { if (++turn === 2) late = 30 * 60_000; return Promise.resolve(); });
    expect(must(findingsOn(row.qitemId)[0]).summary).toMatch(kind === "stalled-after-claim" ? /\((89|90) min\)/ : /\((149|150) min\)/);
  });

  it("counts the findings made and the ones that still stand, and not the ones it closes", async () => {
    const status = createStuckSweepStatus(queueClock(() => new Date()));
    const pass = async (): Promise<number> => {
      await runStuckSweep({ queueRepo: repo, clock: queueClock(() => new Date()), hostRegistryPath: testHostRegistryPath, loopYield: { yieldToLoop: () => Promise.resolve() }, credentialFiles: NO_CREDENTIAL_FILES,
        status, resolveOrchestrator: () => null, unclaimedAgeMinutes: 60, log: () => undefined, isRegisteredHost: () => false });
      return status.snapshot().findingsRouted;
    };
    const rows = [await mkRow("a@r"), await mkRow("b@r"), await mkRow("c@r")];
    for (const row of rows) set(row.qitemId, "ts_created", ago(120));
    expect(await pass()).toBe(3);
    finish(must(rows[0]).qitemId);
    // The status keeps a running total: three made, then two that still stand.
    expect(await pass()).toBe(3 + 2);
  });

  it("keeps one finding on a row that is stuck in two ways, and closes the other", async () => {
    const row = await mkRow("moved@r");
    claim(row.qitemId);
    set(row.qitemId, "closure_required_at", ago(60));
    set(row.qitemId, "claimed_at", ago(60));
    ageHistory(row.qitemId, 60);
    await sweep(() => Promise.resolve());
    const kept = must(findingsOn(row.qitemId)[0]);
    expect(kept.tags).toContain(`stuck-sweep:stalled-after-claim:${row.qitemId}`);
    const other = await repo.create({ sourceSession: "sender@r", destinationSession: "moved@r", body: "overdue", tags: [STUCK_SWEEP_FINDING_TAG, `stuck-sweep:overdue-claim:${row.qitemId}`], nudge: false });
    await sweep(() => Promise.resolve());
    expect([kept, other].map(({ qitemId }) => must(repo.getById(qitemId)).state)).toEqual(["pending", "done"]);
  });

  it("does not close a finding again that its owner closed while the pass ran", async () => {
    const row = await mkRow("moved@r");
    set(row.qitemId, "ts_created", ago(120));
    await sweep(() => Promise.resolve());
    const finding = must(findingsOn(row.qitemId)[0]);
    claim(row.qitemId);
    let ownClose = 0;
    let byOwner = 0;
    await atEveryTurn(() => { if (must(repo.getById(finding.qitemId)).state === "pending") { ownClose++; repo.update({ qitemId: finding.qitemId, actorSession: seatOf(finding.qitemId), state: "done", closureReason: "no-follow-on", transitionNote: "owner closed it" }); } }, () => {
      const notes = db.prepare("SELECT transition_note AS note FROM queue_transitions WHERE qitem_id = ? AND state = 'done'").all(finding.qitemId) as { note: string }[];
      expect(notes).toHaveLength(1);
      if (must(notes[0]).note === "owner closed it") byOwner++;
    });
    expect(byOwner).toBe(ownClose);
    expect(byOwner).toBeGreaterThan(10);
  });

  it("keeps the finding of a row that is stuck again by the time the pass comes to close it", async () => {
    const row = await mkRow("moved@r");
    set(row.qitemId, "ts_created", ago(120));
    await sweep(() => Promise.resolve());
    const finding = must(findingsOn(row.qitemId)[0]);
    set(row.qitemId, "state", "blocked");
    let closedBefore = 0;
    const turns = await atEveryTurn(() => { if (must(repo.getById(finding.qitemId)).state === "done") closedBefore++; else set(row.qitemId, "state", "pending"); }, (turn, landed) => {
      if (landed && closedBefore === 0) expect([turn, must(repo.getById(finding.qitemId)).state]).toEqual([turn, "pending"]);
    });
    expect(closedBefore).toBeLessThan(turns);
  });
});

describe("what the stuck sweep reads in one turn of the daemon (workspaces-bh7w0)", () => {
  /** The most rows any one turn of a pass got back from the store in lists, and whether it listed anything before its first turn. */
  async function mostListedInOneTurn(): Promise<{ most: number; beforeFirstTurn: number }> {
    let since = 0;
    let most = 0;
    let beforeFirstTurn = -1;
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      const statement = prepare(sql);
      const all = statement.all.bind(statement);
      return Object.assign(statement, { all: (...params: unknown[]) => { const rows = all(...params); since += rows.length; return rows; } });
    });
    const turn = (): void => { most = Math.max(most, since); if (beforeFirstTurn === -1) beforeFirstTurn = since; since = 0; };
    try {
      const result = await sweep(() => { turn(); return Promise.resolve(); });
      expect(result.error).toBeUndefined();
      turn();
    } finally { spy.mockRestore(); }
    return { most, beforeFirstTurn };
  }
  const many = async (stick: (id: QitemId) => void): Promise<QueueItem[]> => {
    const rows: QueueItem[] = [];
    for (let i = 0; i < 2 * STUCK_SWEEP_PAGE_ROWS + 10; i++) { const row = await mkRow("worker@r"); stick(row.qitemId); rows.push(row); }
    return rows;
  };
  it.each(KINDS.filter(({ dest }) => dest === undefined))("lists no more than one page of rows in a turn, however many are $name", async ({ stick }) => {
    const rows = await many(stick);
    const { most, beforeFirstTurn } = await mostListedInOneTurn();
    expect(beforeFirstTurn).toBe(0);
    // A page, and the few rows of history one row's own reading lists.
    expect(most).toBeLessThanOrEqual(STUCK_SWEEP_PAGE_ROWS + 20);
    expect(rows.filter((row) => filedOn(row.qitemId) !== 1)).toEqual([]);
  });
  it.each([["overdue-claim", (id: QitemId) => { claim(id); set(id, "closure_required_at", ago(60)); }], ["undelivered-wake", (id: QitemId) => { set(id, "last_nudge_result", "failed:tmux session not found"); }]] as const)("puts %s rows in order no more than a page at a time", async (kind, stick) => {
    const rows = await many(stick);
    const sort = vi.spyOn(Array.prototype, "sort");
    const result = await sweep(() => Promise.resolve());
    const sizes = sort.mock.contexts.map((sorted) => (Array.isArray(sorted) ? sorted.length : 0));
    sort.mockRestore();
    expect(result.findings.filter((finding) => finding.kind === kind)).toHaveLength(rows.length);
    // Every row went through a sort, and no sort had more than a page of them.
    expect(sizes.filter((size) => size > 1).reduce((sum, size) => sum + size, 0)).toBeGreaterThanOrEqual(rows.length);
    expect(Math.max(...sizes)).toBe(STUCK_SWEEP_PAGE_ROWS);
  });
  it("closes findings a page at a time too", async () => {
    const rows = await many((id) => { set(id, "ts_created", ago(120)); });
    await sweep(() => Promise.resolve());
    for (const row of rows) set(row.qitemId, "state", "blocked");
    expect((await mostListedInOneTurn()).most).toBeLessThanOrEqual(STUCK_SWEEP_PAGE_ROWS + 20);
    expect(db.prepare("SELECT COUNT(*) AS n FROM queue_items WHERE tags LIKE '%stuck-sweep-finding%' AND state != 'done'").get()).toEqual({ n: 0 });
  });
  it("files overdue rows earliest deadline first, whatever their place in the store or their page", async () => {
    const rows = await many((id) => { claim(id); });
    rows.forEach((row, i) => { set(row.qitemId, "closure_required_at", ago(60 + ((i * 7) % rows.length))); });
    const due = (id: QitemId): string => must(must(repo.getById(id)).closureRequiredAt);
    const result = await sweep(() => Promise.resolve());
    const filed = result.findings.map(({ qitemId }) => due(qitemId));
    expect(filed).toHaveLength(rows.length);
    expect(filed).toEqual([...filed].sort());
  });
  it("files undelivered rows oldest first, and one whose creation time cannot be read last", async () => {
    const [young, unreadable, old, middle] = [await mkRow("a@r"), await mkRow("b@r"), await mkRow("c@r"), await mkRow("d@r")];
    for (const row of [young, unreadable, old, middle]) set(row.qitemId, "last_nudge_result", "failed:tmux session not found");
    set(unreadable.qitemId, "ts_created", "some day");
    set(old.qitemId, "ts_created", ago(50));
    set(middle.qitemId, "ts_created", ago(20));
    const result = await sweep(() => Promise.resolve());
    expect(result.findings.map(({ qitemId }) => qitemId)).toEqual([old.qitemId, middle.qitemId, young.qitemId, unreadable.qitemId]);
  });
  it("names a damaged overdue row once, and files the rows on both sides of it", async () => {
    const [first, broken, last] = [await mkRow("a@r"), await mkRow("b@r"), await mkRow("c@r")];
    [first, broken, last].forEach((row, i) => { claim(row.qitemId); set(row.qitemId, "closure_required_at", ago(90 - i)); });
    damage(broken.qitemId);
    const lines: string[] = [];
    const result = await runStuckSweep({ queueRepo: repo, clock: queueClock(() => new Date()), hostRegistryPath: testHostRegistryPath, loopYield: { yieldToLoop: () => Promise.resolve() }, credentialFiles: NO_CREDENTIAL_FILES,
      status: createStuckSweepStatus(queueClock(() => new Date())), resolveOrchestrator: () => null, unclaimedAgeMinutes: 60, log: (line) => { lines.push(line); }, isRegisteredHost: () => false });
    expect(result.findings.map(({ qitemId }) => qitemId)).toEqual([first.qitemId, last.qitemId]);
    expect(lines.filter((line) => line.includes(broken.qitemId))).toHaveLength(1);
  });
});

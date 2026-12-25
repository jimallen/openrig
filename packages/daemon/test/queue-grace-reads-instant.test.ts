import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { createDb } from "../src/db/connection.js";
// workspaces-j4r2 (m0u9 F002 follow-up): the queue's grace decisions read the Instant of a stored time, not its text. A store may hold
// a time as SQLite's own UTC datetime text ("2026-11-26 11:50:00"). Compared with an ISO cutoff as text, a space sorts before "T", so
// such a time read as older than any cutoff on its day, and the unclaimed sweep found a row stuck inside its grace window. Parsed with
// Date.parse it read as LOCAL time, so the waiting view's due time was off by the host's UTC offset. Each row here stores the time
// that decides, in that text, and checks the decision at its real moment. The time zone is pinned to a non-UTC zone (with a positive
// control) so the local-time misreading is visible on any host.
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { type QueueItem } from "../src/domain/queue-repository.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { createStuckSweepStatus, runStuckSweep, STUCK_SWEEP_FINDING_TAG } from "../src/domain/queue/queue-stuck-sweep.js";
import { resolvePickupThresholdMinutes } from "../src/domain/queue/queue-pickup.js";
import { DEFAULT_SETTINGS } from "../src/domain/user-settings/settings-store.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";

const NOW = new Date("2026-11-26T12:00:00.000Z"); // mid-day UTC: every time below is on the same UTC day as the cutoff
const CREATED = "2026-11-26T09:00:00.000Z"; // three hours before NOW: the creation alone is far past a 60-minute grace
const GRACE_MINUTES = 60;

describe("workspaces-j4r2: queue grace decisions read the stored time's Instant", () => {
  let db: Database.Database;
  let repo: ComposedQueueRepository;
  let zone: string | undefined;
  beforeEach(() => {
    zone = process.env["TZ"];
    process.env["TZ"] = "America/New_York";
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  });
  afterEach(() => {
    db.close();
    if (zone === undefined) delete process.env["TZ"];
    else process.env["TZ"] = zone;
  });

  /** A row created at CREATED, claimed, then handed back to pending; the hand-back (its return to pending) is stored as `returnedAt`. */
  async function returnedToPending(returnedAt: string): Promise<QueueItem> {
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work" });
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    repo.unclaim(row.qitemId, "worker@r", "handing back for pickup");
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(CREATED, row.qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(CREATED, row.qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE transition_id = (SELECT MAX(transition_id) FROM queue_transitions WHERE qitem_id = ?)")
      .run(returnedAt, row.qitemId);
    expect(repo.getById(row.qitemId)).toMatchObject({ state: "pending", claimedAt: null });
    return row;
  }

  async function unclaimedFindings(qitemId: string): Promise<QueueItem[]> {
    await runStuckSweep({ hostRegistryPath: testHostRegistryPath, loopYield: nodeLoopYield, credentialFiles: NO_CREDENTIAL_FILES, queueRepo: repo,
      status: createStuckSweepStatus(queueClock(() => new Date())), resolveOrchestrator: () => null, unclaimedAgeMinutes: GRACE_MINUTES, clock: queueClock(NOW), log: () => { return; },
      isRegisteredHost: () => false });
    return repo.list({ limit: 500 }).filter((i) => (i.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG)
      && (i.tags ?? []).includes(`stuck-sweep:unclaimed-obligation:${qitemId}`));
  }

  it("a StoredTime has one meaning: storedTimeOf reads ISO-Z and SQLite's UTC text at the same moment, and no other text", () => {
    expect(storedTimeOf("2026-11-26T11:50:00.000Z")).toEqual({ at: "2026-11-26T11:50:00.000Z", text: "2026-11-26T11:50:00.000Z" });
    expect(storedTimeOf("2026-11-26 11:50:00")).toEqual({ at: "2026-11-26T11:50:00.000Z", text: "2026-11-26 11:50:00" });
    expect(storedTimeOf("2026-11-26T11:50:00Z")).toEqual({ at: "2026-11-26T11:50:00.000Z", text: "2026-11-26T11:50:00Z" });
    for (const text of ["2026-11-26T11:50:00+01:00", "2026-02-30 11:50:00", "not a time", ""]) {
      expect(storedTimeOf(text), text).toEqual({ at: null, text });
    }
  });

  it("control: the pinned zone is not UTC, so SQLite's UTC text read as local time is a different moment", () => {
    expect(new Date(Date.parse("2026-11-26 11:50:00")).toISOString()).not.toBe("2026-11-26T11:50:00.000Z");
  });

  it("the unclaimed sweep: a row returned to pending 10 minutes ago, stored as SQLite text, is inside its grace and gets no finding", async () => {
    const row = await returnedToPending("2026-11-26 11:50:00");
    expect(await unclaimedFindings(row.qitemId)).toEqual([]);
  });
  it("BDAH no-ms: the unclaimed sweep: a row returned to pending 10 minutes ago, stored as ISO-Z seconds, is inside its grace and gets no finding", async () => {
    const row = await returnedToPending("2026-11-26T11:50:00Z");
    expect(await unclaimedFindings(row.qitemId)).toEqual([]);
  });

  it("controls: the same return in ISO text gets no finding; a SQLite-text return 90 minutes ago gets one, aged from its real moment", async () => {
    const iso = await returnedToPending("2026-11-26T11:50:00.000Z");
    expect(await unclaimedFindings(iso.qitemId)).toEqual([]);
    const old = await returnedToPending("2026-11-26 10:30:00");
    const [finding] = await unclaimedFindings(old.qitemId);
    expect(finding).toBeDefined();
    expect(must(finding).body).toContain("unclaimed for 90 min");
  });

  it("the waiting view: a pending row's next backstop is due one grace after its SQLite-text return, at the real moment", async () => {
    const row = await returnedToPending("2026-11-26 11:50:00");
    const view = must(repo.waitingView(row.qitemId));
    expect(view.nextBackstop).toMatchObject({ mechanism: "queue-stuck-sweep:unclaimed", dueAt: "2026-11-26T12:50:00.000Z" });
    expect(view.actionableSince).toBe("2026-11-26 11:50:00"); // display keeps the stored text
  });
  it("BDAH no-ms: the waiting view: a pending row's next backstop is due one grace after its ISO-Z-seconds return, at the real moment", async () => {
    const row = await returnedToPending("2026-11-26T11:50:00Z");
    const view = must(repo.waitingView(row.qitemId));
    expect(view.nextBackstop).toMatchObject({ mechanism: "queue-stuck-sweep:unclaimed", dueAt: "2026-11-26T12:50:00.000Z" });
    expect(view.actionableSince).toBe("2026-11-26T11:50:00Z"); // display keeps the stored text
  });

  it("the waiting view: an in-progress row's pickup backstop is due one threshold after its SQLite-text claim, at the real moment", async () => {
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work" });
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    db.prepare("UPDATE queue_items SET claimed_at = ? WHERE qitem_id = ?").run("2026-11-26 11:50:00", row.qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run("2026-11-26 11:50:00", row.qitemId);
    const due = new Date(Date.parse("2026-11-26T11:50:00.000Z") + resolvePickupThresholdMinutes(DEFAULT_SETTINGS) * 60_000).toISOString();
    expect(must(repo.waitingView(row.qitemId)).nextBackstop.dueAt).toBe(due);
  });
  it("BDAH no-ms: the waiting view: an in-progress row's pickup backstop is due one threshold after its ISO-Z-seconds claim, at the real moment", async () => {
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work" });
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    db.prepare("UPDATE queue_items SET claimed_at = ? WHERE qitem_id = ?").run("2026-11-26T11:50:00Z", row.qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run("2026-11-26T11:50:00Z", row.qitemId);
    const due = new Date(Date.parse("2026-11-26T11:50:00.000Z") + resolvePickupThresholdMinutes(DEFAULT_SETTINGS) * 60_000).toISOString();
    expect(must(repo.waitingView(row.qitemId)).nextBackstop.dueAt).toBe(due);
  });

  it("a return time no reading can parse: the view names no due time", async () => {
    const row = await returnedToPending("not a time");
    expect(must(repo.waitingView(row.qitemId)).nextBackstop).toMatchObject({ mechanism: "queue-stuck-sweep:unclaimed", dueAt: null });
  });

  it("a return time no reading can parse: the sweep surfaces the row as a finding whose reason names the unparseable time (CoS ruling)", async () => {
    const row = await returnedToPending("not a time");
    const findings = await unclaimedFindings(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(must(findings[0]).body).toContain('its grace start "not a time" is unparseable');
    expect(must(findings[0]).body).toContain("age: 180 min"); // aged from its readable creation, 09:00Z
    expect(must(findings[0]).body).not.toContain("unclaimed for 0 min");
  });

  it("a return time no reading can parse: a second sweep refreshes the one finding rather than adding another", async () => {
    const row = await returnedToPending("not a time");
    await unclaimedFindings(row.qitemId);
    expect(await unclaimedFindings(row.qitemId)).toHaveLength(1);
  });

  /** A row that never left pending: its grace starts at its creation, stored as `createdAt`. */
  async function createdAt(created: string): Promise<QueueItem> {
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work" });
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(created, row.qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(created, row.qitemId);
    return row;
  }

  it("the unclaimed sweep: a row created 10 minutes ago, its creation stored as SQLite text, is inside its grace", async () => {
    const row = await createdAt("2026-11-26 11:50:00");
    expect(await unclaimedFindings(row.qitemId)).toEqual([]);
  });

  it("control: a row created 90 minutes ago, its creation stored as SQLite text, gets its finding, aged from its real moment", async () => {
    const row = await createdAt("2026-11-26 10:30:00");
    const [finding] = await unclaimedFindings(row.qitemId);
    expect(finding).toBeDefined();
    expect(must(finding).body).toContain("unclaimed for 90 min");
  });

  it("a creation time no reading can parse, whose text sorts after the cutoff: the sweep's prefilter lets it through and it is surfaced (DDD Q001)", async () => {
    const row = await createdAt("not a time"); // "n" sorts after every ISO date, so a text prefilter drops the row unseen
    const findings = await unclaimedFindings(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(must(findings[0]).body).toContain('its grace start "not a time" is unparseable');
  });

  // verify-qa F001 at 716caec1a: SQLite reads more spellings than the mint does. Each row here is one SQLite reads (julianday is not
  // null) and the mint does not (at is null), and each reads as a moment AFTER the cutoff, so a time-based SQL prefilter would drop it
  // before the domain's null branch saw it. The domain decides the grace; the prefilter must hand it every pending, unclaimed row.
  for (const text of ["2026-11-26T11:50:00.0Z", "2026-11-26T11:50", "2026-11-26 11:50:00.000", "2026-11-26T11:50:00+00:00", "now"]) {
    it(`a creation time SQLite reads and the mint does not (${JSON.stringify(text)}): the sweep surfaces it by name (verify-qa F001)`, async () => {
      expect(storedTimeOf(text).at).toBeNull();
      const { j } = db.prepare("SELECT julianday(?) AS j FROM (SELECT 1)").get(text) as { j: number | null };
      expect(j).not.toBeNull();
      const row = await createdAt(text);
      const findings = await unclaimedFindings(row.qitemId);
      expect(findings).toHaveLength(1);
      expect(must(findings[0]).body).toContain(`its grace start ${JSON.stringify(text)} is unparseable`);
    });
  }

  // verify-qa F002 at 5f8f29b24: the wall clock moved back between creation and the hand-back, so both times are valid and the return
  // (10:30) predates the creation (11:50). A creation inside its grace gets no finding, whatever the return says: that is the base's
  // behaviour for a valid time, and the domain keeps it (CoS ruling).
  it("a creation inside its grace and a return before it (the clock moved back): no finding, as at the base (verify-qa F002)", async () => {
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work" });
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    repo.unclaim(row.qitemId, "worker@r", "handing back for pickup");
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run("2026-11-26T11:50:00.000Z", row.qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run("2026-11-26T10:30:00.000Z", row.qitemId);
    expect(repo.getById(row.qitemId)).toMatchObject({ state: "pending", claimedAt: null });
    expect(await unclaimedFindings(row.qitemId)).toEqual([]);
  });

  it("control: the same rolled-back return with a creation past its grace gets its finding", async () => {
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work" });
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    repo.unclaim(row.qitemId, "worker@r", "handing back for pickup");
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run("2026-11-26T10:40:00.000Z", row.qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run("2026-11-26T10:30:00.000Z", row.qitemId);
    expect(await unclaimedFindings(row.qitemId)).toHaveLength(1);
  });

  // verify-qa N001 at 054305852: the creation check skips only a creation strictly after the cutoff. A creation exactly at the cutoff
  // (11:00Z, sweep 12:00Z, grace 60) has used its whole grace, so it goes on to the grace decision and gets its finding.
  it("a creation exactly at the cutoff, with a return before it, gets its finding (verify-qa N001)", async () => {
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work" });
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    repo.unclaim(row.qitemId, "worker@r", "handing back for pickup");
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run("2026-11-26T11:00:00.000Z", row.qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run("2026-11-26T10:30:00.000Z", row.qitemId);
    expect(await unclaimedFindings(row.qitemId)).toHaveLength(1);
  });

  it("control: a row created 10 minutes ago in ISO text is inside its grace", async () => {
    const row = await createdAt("2026-11-26T11:50:00.000Z");
    expect(await unclaimedFindings(row.qitemId)).toEqual([]);
  });

  it("the waiting view: a row that never left pending is due one grace after its SQLite-text creation, at the real moment", async () => {
    const row = await createdAt("2026-11-26 11:50:00");
    expect(must(repo.waitingView(row.qitemId)).nextBackstop).toMatchObject({ mechanism: "queue-stuck-sweep:unclaimed", dueAt: "2026-11-26T12:50:00.000Z" });
  });
  it("BDAH no-ms: the waiting view: a row that never left pending is due one grace after its ISO-Z-seconds creation, at the real moment", async () => {
    const row = await createdAt("2026-11-26T11:50:00Z");
    expect(must(repo.waitingView(row.qitemId)).nextBackstop).toMatchObject({ mechanism: "queue-stuck-sweep:unclaimed", dueAt: "2026-11-26T12:50:00.000Z" });
  });
});

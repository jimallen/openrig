// workspaces-8vpk (j4r2 follow-up): every queue grace, deadline or due decision reads the Instant of a stored time (storedTimeOf), not its text.
// A store may hold a time as SQLite's own UTC datetime text ("2026-11-26 11:50:00"), which the mint reads as that UTC moment. Compared with
// an ISO bound as text, a space sorts before "T", so such a time reads as earlier than any ISO time on its day; parsed with Date.parse or
// new Date it reads as LOCAL time, off by the host's UTC offset. Each case below stores the time that decides in that text and checks the
// decision at its real moment. The zone is pinned to America/New_York (UTC-5 in November), with a positive control, so the local-time
// misreading shows on any host. Sites S1..S16 are numbered as in the census (.workspaces/build-arch/evidence/8vpk/census-classified.md).
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { derivePickup, type PickupFacts } from "../src/domain/queue-pickup.js";

const NOW = "2026-11-26T12:00:00.000Z"; // mid-day UTC: every stored time below is on the same UTC day

describe("workspaces-8vpk: queue decisions read the stored time's Instant", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let zone: string | undefined;
  beforeEach(() => {
    zone = process.env["TZ"];
    process.env["TZ"] = "America/New_York";
    db = new Database(":memory:");
    migrate(db, ALL_MIGRATIONS);
    repo = new QueueRepository(db, new EventBus(db, new SqliteRigEventLog(db)), sqliteQueuePorts(db), { validateRig: () => true });
  });
  afterEach(() => {
    db.close();
    if (zone === undefined) delete process.env["TZ"];
    else process.env["TZ"] = zone;
  });

  it("control: the pinned zone is not UTC, so SQLite's UTC text read as local time is a different moment", () => {
    expect(new Date(Date.parse("2026-11-26 11:50:00")).toISOString()).not.toBe("2026-11-26T11:50:00.000Z");
  });

  /** A claimed row whose claim and closure deadline are stored as the given texts. */
  async function claimedRow(claimedAt: string, closureRequiredAt: string): Promise<QueueItem> {
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work" });
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    db.prepare("UPDATE queue_items SET claimed_at = ?, closure_required_at = ? WHERE qitem_id = ?").run(claimedAt, closureRequiredAt, row.qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run("2026-11-26T10:00:00.000Z", row.qitemId);
    return repo.getById(row.qitemId)!;
  }
  const overdueNotes = (qitemId: string): number =>
    (db.prepare("SELECT COUNT(*) AS n FROM queue_transitions WHERE qitem_id = ? AND transition_note = 'closure-overdue'").get(qitemId) as { n: number }).n;

  describe("S1-S3 closure-overdue (queue-repository findOverdue, recordClosureOverdue)", () => {
    it("S1: a deadline an hour from now, stored as SQLite text, is not overdue", async () => {
      const row = await claimedRow("2026-11-26T11:00:00.000Z", "2026-11-26 13:00:00");
      expect(repo.findOverdue({ now: NOW }).map((i) => i.qitemId)).not.toContain(row.qitemId);
    });

    it("S1 control: a deadline an hour ago, stored as SQLite text, is overdue", async () => {
      const row = await claimedRow("2026-11-26T10:00:00.000Z", "2026-11-26 11:00:00");
      expect(repo.findOverdue({ now: NOW }).map((i) => i.qitemId)).toContain(row.qitemId);
    });

    it("S2: recordClosureOverdue records nothing for a deadline an hour from now stored as SQLite text", async () => {
      const row = await claimedRow("2026-11-26T11:00:00.000Z", "2026-11-26 13:00:00");
      expect(repo.recordClosureOverdue(row.qitemId, { now: NOW })).toBeNull();
      expect(overdueNotes(row.qitemId)).toBe(0);
    });

    it("S3: a closure-overdue already recorded after the claim, stored as SQLite text, is not recorded again", async () => {
      const row = await claimedRow("2026-11-26T11:00:00.000Z", "2026-11-26T11:30:00.000Z");
      expect(repo.recordClosureOverdue(row.qitemId, { now: NOW })).not.toBeNull();
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note = 'closure-overdue'").run("2026-11-26 11:40:00", row.qitemId);
      expect(repo.recordClosureOverdue(row.qitemId, { now: "2026-11-26T12:10:00.000Z" })).toBeNull();
      expect(overdueNotes(row.qitemId)).toBe(1);
    });

    it("S3 control: a closure-overdue recorded before the claim, stored as SQLite text, does not suppress a new one", async () => {
      const row = await claimedRow("2026-11-26T11:00:00.000Z", "2026-11-26T11:30:00.000Z");
      expect(repo.recordClosureOverdue(row.qitemId, { now: NOW })).not.toBeNull();
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note = 'closure-overdue'").run("2026-11-26 10:40:00", row.qitemId);
      expect(repo.recordClosureOverdue(row.qitemId, { now: "2026-11-26T12:10:00.000Z" })).not.toBeNull();
      expect(overdueNotes(row.qitemId)).toBe(2);
    });
  });

  describe("S5 pickup (queue-pickup derivePickup, fed raw text by lastMeaningfulOf and the row)", () => {
    const facts = (over: Partial<PickupFacts>): PickupFacts =>
      ({ state: "in-progress", claimedAt: null, lastHeartbeat: null, postClaimMotionCount: 0, now: new Date(NOW), thresholdMinutes: 60, ...over });

    it("S5: a claim five hours ago, stored as SQLite text, with no motion since, is stalled", () => {
      expect(derivePickup(facts({ claimedAt: "2026-11-26 07:00:00" })).state).toBe("stalled-after-claim");
    });

    it("S5: a last meaningful change four and a half hours ago, stored as SQLite text, does not keep the claim working", () => {
      expect(derivePickup(facts({ claimedAt: "2026-11-26T07:00:00.000Z", lastMeaningfulAt: "2026-11-26 07:30:00" })).state)
        .toBe("stalled-after-claim");
    });

    it("S5: a heartbeat before the claim, stored as SQLite text, is not motion after it", () => {
      expect(derivePickup(facts({ claimedAt: "2026-11-26T09:00:00.000Z", lastHeartbeat: "2026-11-26 07:30:00" })).state)
        .toBe("stalled-after-claim");
    });

    it("S5 control: a claim ten minutes ago, stored as SQLite text, is working", () => {
      expect(derivePickup(facts({ claimedAt: "2026-11-26 11:50:00" })).state).toBe("working");
    });

    it("S5: a claim time the mint cannot read is stalled, and the evidence names the stored text", () => {
      const receipt = derivePickup(facts({ claimedAt: "2026-11-26T11:50:00Z" }));
      expect(receipt).toMatchObject({ state: "stalled-after-claim" });
      expect(receipt.evidence).toContain("2026-11-26T11:50:00Z");
    });
  });

  describe("S6 post-claim motion (sqlite-queue-transitions motionAfterClaim, read by the execution view and the view projector)", () => {
    /** A claimed row with one non-claim transition stored at `motionTs`, the claim stored at `claimedAt`. */
    async function motion(claimedAt: string, motionTs: string): Promise<number> {
      const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work" });
      repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
      db.prepare("UPDATE queue_items SET claimed_at = ? WHERE qitem_id = ?").run(claimedAt, row.qitemId);
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note IS 'claimed'").run(claimedAt, row.qitemId);
      const others = db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note IS NOT 'claimed'").run(motionTs, row.qitemId);
      expect(others.changes).toBe(1);
      return sqliteQueuePorts(db).transitions.motionAfterClaim(row.qitemId, claimedAt);
    }

    it("S6: a transition half an hour after the claim, stored as SQLite text, is motion after it", async () => {
      expect(await motion("2026-11-26T11:00:00.000Z", "2026-11-26 11:30:00")).toBe(1);
    });

    it("S6: a transition half an hour before a claim stored as SQLite text is not motion after it", async () => {
      expect(await motion("2026-11-26 11:00:00", "2026-11-26T10:30:00.000Z")).toBe(0);
    });

    it("S6 control: a transition half an hour before the claim, stored as SQLite text, is not motion after it", async () => {
      expect(await motion("2026-11-26T11:00:00.000Z", "2026-11-26 10:30:00")).toBe(0);
    });
  });
});

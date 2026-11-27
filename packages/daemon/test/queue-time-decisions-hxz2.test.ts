// workspaces-hxz2 (split from workspaces-8vpk): the remaining time decisions on stored queue times read the Instant (storedTimeOf), not
// the text. A store may hold a time as SQLite's own UTC datetime text ("2026-11-26 11:00:00"). Compared with an ISO bound as text, a
// space sorts before "T", so such a time reads as earlier than any ISO time on its day; parsed with Date.parse it reads as LOCAL time.
// The zone is pinned to America/New_York (UTC-5 in November), so the local-time misreading shows on any host. Sites S17..S22 are
// numbered as in the census (.workspaces/build-arch/evidence/8vpk/census-classified.md and the hxz2 bead).
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { runStuckSweep } from "../src/domain/queue-stuck-sweep.js";
import { recoveryTag } from "../src/domain/queue-recovery.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import type { QitemId } from "../src/domain/qitem-id.js";

const NOW = "2026-11-26T12:30:00.000Z";

describe("workspaces-hxz2: the remaining queue time decisions read the stored time's Instant", () => {
  let db: Database.Database;
  let queue: QueueRepository;
  let zone: string | undefined;
  let stop: () => void;
  beforeEach(() => {
    zone = process.env["TZ"];
    process.env["TZ"] = "America/New_York";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-11-26T10:00:00.000Z");
    vi.stubEnv("OPENRIG_QUEUE_PICKUP_STALL_THRESHOLD_MINUTES", "3");
    db = new Database(":memory:");
    migrate(db, ALL_MIGRATIONS);
    db.prepare("INSERT INTO rigs (id,name) VALUES ('r','rig')").run();
    const bus = new EventBus(db, new SqliteRigEventLog(db));
    queue = new QueueRepository(db, bus, sqliteQueuePorts(db), { settings: openSettingsStore(), validateRig: () => true,
      transport: { send: () => Promise.resolve({ ok: true, verified: true }) } });
    queue.attachOutbox(new OutboxHandler(db));
    queue.attachActivityReader(() => ({ activity: "unknown", needsInput: { count: 0, reason: null }, decidedBy: "lifecycle-hooks" }));
    queue.attachWatchdogJobsRepository(new WatchdogJobsRepository(db));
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
    async function waiterWithNotice(noticeAt: string, responseAt: string): Promise<QitemId> {
      const blocker = await queue.create({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "Produce the result", nudge: false });
      queue.claim({ qitemId: blocker.qitemId, destinationSession: "worker@rig" });
      const waiter = await queue.create({ sourceSession: "owner@rig", destinationSession: "owner@rig", body: "Wait for the result", nudge: false });
      queue.update({ qitemId: waiter.qitemId, actorSession: "owner@rig", state: "blocked", blockedOn: blocker.qitemId,
        wakeAfterSeconds: 300, wakeMaxSeconds: 2400, wakeMessage: waiter.body });
      const job = queue.getParkWakeStatus(waiter.qitemId)!.ref;
      const row = db.prepare("SELECT spec_yaml FROM watchdog_jobs WHERE job_id = ?").get(job) as { spec_yaml: string };
      const spec = JSON.parse(row.spec_yaml) as { context: { queue_wait: Record<string, unknown> } };
      spec.context.queue_wait["notice"] = { transition: spec.context.queue_wait["blockerTransition"], attentionRevision: spec.context.queue_wait["attentionRevision"],
        at: noticeAt, deliveryStatus: "failed" };
      db.prepare("UPDATE watchdog_jobs SET spec_yaml = ? WHERE job_id = ?").run(JSON.stringify(spec), job);
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(responseAt, waiter.qitemId);
      return waiter.qitemId;
    }
    const sweep = () => runStuckSweep({ settings: openSettingsStore(), hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, db,
      queueRepo: queue, now: new Date(NOW), unclaimedAgeMinutes: 60, resolveOrchestrator: () => "orch@rig", isRegisteredHost: () => false });
    const findings = (waiter: QitemId): number => queue.list({ tag: recoveryTag(waiter), limit: 100 }).length;

    it("S22: an owner response an hour before the notice, stored as SQLite text, does not consume it", async () => {
      const waiter = await waiterWithNotice("2026-11-26T12:00:00.000Z", "2026-11-26 11:00:00");
      await sweep();
      expect(findings(waiter)).toBe(1);
    });

    it("S22: an owner response after the notice, stored as SQLite text, consumes it", async () => {
      const waiter = await waiterWithNotice("2026-11-26T12:00:00.000Z", "2026-11-26 12:10:00");
      await sweep();
      expect(findings(waiter)).toBe(0);
    });

    it("S22 control: an owner response an hour before the notice, stored as ISO, does not consume it", async () => {
      const waiter = await waiterWithNotice("2026-11-26T12:00:00.000Z", "2026-11-26T11:00:00.000Z");
      await sweep();
      expect(findings(waiter)).toBe(1);
    });
  });
});

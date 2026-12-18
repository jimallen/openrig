import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { createDb } from "../src/db/connection.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository, sqliteQueuePorts, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { REFUSED_PREFIX } from "../src/domain/policies/parked-owner-consumer.js";
import { classifyPromptAfterRefusal } from "../src/domain/queue-wake-ladder.js";
import { composeRunWakeLadderTick as runWakeLadderTick } from "../src/adapters/sqlite-wake-ladder-composition.js";
import { latestHookMovedOn } from "../src/domain/agent-activity-store.js";

type HookActivity = NonNullable<Parameters<typeof latestHookMovedOn>[0]>;
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { must } from "./helpers/must.js";

// workspaces-hxz2 S24 (verify-sec F1 on 8vpk): the wake ladder judged "the prompt cleared after the refusal" by Date.parse of the refusal
// transition's stored text. SQLite's UTC text ("2026-01-01 00:00:30") reads as LOCAL time there: west of UTC the refusal reads later, so a
// real clear is missed and the alert stays; east of UTC it reads earlier, so evidence from before the refusal counts as a clear and the
// alert of a seat still at its prompt is retired. The zone is pinned per row, so the misreading shows on any host.
const seat = "worker@fixture";
const epoch = Date.parse("2026-01-01T00:00:00.000Z");
const at = (seconds: number) => new Date(epoch + seconds * 1000);
const sqliteText = (seconds: number) => at(seconds).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "");

describe("hxz2 S24: the wake ladder reads a refusal's stored time as its Instant", () => {
  let db: Database.Database;
  let repo: ComposedQueueRepository;
  let zone: string | undefined;
  beforeEach(() => {
    zone = process.env["TZ"];
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at(0));
    vi.stubEnv("OPENRIG_QUEUE_WAKE_RETRY_INTERVAL_SECONDS", "60");
    vi.stubEnv("OPENRIG_QUEUE_WAKE_RETRY_CAP", "3");
    vi.stubEnv("OPENRIG_WAKE_SUSPEND", "");
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, settings: openSettingsStore(), validateRig: () => true });
  });
  afterEach(() => {
    db.close(); vi.useRealTimers(); vi.unstubAllEnvs();
    if (zone === undefined) delete process.env["TZ"]; else process.env["TZ"] = zone;
  });

  /** A pending baton refused at an interactive prompt (the persisted shape prompt-blocked-alert.test.ts uses), one refusal per entry of
   *  `refusals`, each stored with the given text; the seat is blocked until `observed` says otherwise. */
  async function refusedWork(refusals: { key: string; storedTs: string }[]) {
    const source = await repo.create({ sourceSession: "sender@fixture", destinationSession: "relay@fixture", body: "same work", nudge: false });
    const id = (await repo.handoff({ qitemId: source.qitemId, fromSession: "relay@fixture", toSession: seat, nudge: false })).created.qitemId;
    for (const { key, storedTs } of refusals) {
      sqliteQueuePorts(db).transitions.append({ qitemId: id, state: "pending", actorSession: "watchdog@system", transitionNote: `parked-owner wake reserved: ${seat}|${key}; obligations ${id}` });
      sqliteQueuePorts(db).transitions.append({ qitemId: id, state: "pending", actorSession: "watchdog@system", transitionNote: `${REFUSED_PREFIX} ${seat}|${key}; Refused: interactive prompt` });
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note LIKE ?").run(storedTs, id, `${REFUSED_PREFIX} ${seat}|${key};%`);
    }
    repo.recordNudgeAttempt(id, "failed:fixture");
    let observed: Parameters<typeof classifyPromptAfterRefusal>[0] = {
      activity: "idle-at-prompt", needsInput: { count: 1, reason: "fixture prompt" },
      needsInputEvidence: { rung: "needs-input-chrome", observedAt: at(1).toISOString() },
    };
    const seen: string[] = [];
    const tick = async (second: number) => {
      vi.setSystemTime(at(second));
      const result = await runWakeLadderTick({ settings: openSettingsStore(), db, queueRepo: repo, resolveOrchestrator: () => null,
        readPromptState: (_dest, refusedAt) => { seen.push(refusedAt); return classifyPromptAfterRefusal(observed, refusedAt); }, clock: queueClock(at(second)),
        deliveryEngine: { dispatchEscalation: () => Promise.resolve({ decision: "undeliverable:no-registered-human", resolved: false }) },
        attemptWake: (qitemId) => { repo.recordNudgeAttempt(qitemId, "failed:fixture"); return Promise.resolve("failed:fixture"); }, log: () => { return; },
      });
      expect(result.outcome).not.toBe("failed");
    };
    await tick(40);
    const alert = repo.list({ limit: 1000 }).find(row => row.tags?.includes("wake-prompt-refusal"));
    expect(alert).toBeDefined();
    const clearAt = (second: number) => {
      observed = { activity: "idle-at-prompt", needsInput: { count: 0, reason: null },
        needsInputEvidence: { rung: "needs-input-chrome", observedAt: at(second).toISOString() } };
    };
    return { id, alertId: must(alert).qitemId, tick, clearAt, seen };
  }

  it("S24a west of UTC: a clear observed 30 s after a refusal stored as SQLite text retires the alert", async () => {
    process.env["TZ"] = "America/New_York";
    const w = await refusedWork([{ key: "fixture#1", storedTs: sqliteText(30) }]);
    w.clearAt(60);
    await w.tick(61);
    expect(repo.getById(w.alertId)?.state).toBe("done");
    expect(repo.listTransitions(w.id).some(t => t.transitionNote?.includes("interactive prompt cleared"))).toBe(true);
  });
    it("BDAH no-ms: S24a west of UTC: a clear observed 30 s after a refusal stored as ISO-Z seconds retires the alert", async () => {
    process.env["TZ"] = "America/New_York";
    const w = await refusedWork([{ key: "fixture#1", storedTs: at(30).toISOString().replace(".000Z", "Z") }]);
    w.clearAt(60);
    await w.tick(61);
    expect(repo.getById(w.alertId)?.state).toBe("done");
    expect(repo.listTransitions(w.id).some(t => t.transitionNote?.includes("interactive prompt cleared"))).toBe(true);
  });

  it("S24b east of UTC: evidence from 10 s BEFORE a refusal stored as SQLite text is not a clear; the alert stays open", async () => {
    process.env["TZ"] = "Asia/Tokyo";
    const w = await refusedWork([{ key: "fixture#1", storedTs: sqliteText(30) }]);
    w.clearAt(20);
    await w.tick(61);
    expect(repo.getById(w.alertId)?.state).toBe("pending");
    expect(repo.listTransitions(w.id).some(t => t.transitionNote?.includes("interactive prompt cleared"))).toBe(false);
  });

  it("S24c east of UTC: of two refusals, the later Instant is the one a clear must follow, whatever the stored spelling", async () => {
    process.env["TZ"] = "Asia/Tokyo";
    // The later refusal (30 s) is SQLite text, the earlier one (5 s) canonical ISO; evidence at 20 s is after the earlier only.
    const w = await refusedWork([{ key: "fixture#1", storedTs: sqliteText(30) }, { key: "fixture#2", storedTs: at(5).toISOString() }]);
    w.clearAt(20);
    await w.tick(61);
    expect(w.seen.at(-1)).toBe(sqliteText(30));
    expect(repo.getById(w.alertId)?.state).toBe("pending");
  });
    it("BDAH no-ms: S24c east of UTC: of two refusals, the later Instant is the one a clear must follow, whatever the stored spelling", async () => {
    process.env["TZ"] = "Asia/Tokyo";
    // The later refusal (30 s) is SQLite text, the earlier one (5 s) canonical ISO; evidence at 20 s is after the earlier only.
    const w = await refusedWork([{ key: "fixture#1", storedTs: at(30).toISOString().replace(".000Z", "Z") }, { key: "fixture#2", storedTs: at(5).toISOString() }]);
    w.clearAt(20);
    await w.tick(61);
    expect(w.seen.at(-1)).toBe(at(30).toISOString().replace(".000Z", "Z"));
    expect(repo.getById(w.alertId)?.state).toBe("pending");
  });

  it("S24e: a refusal whose stored time is unreadable never displaces a readable one, so a later clear still retires the alert", async () => {
    process.env["TZ"] = "America/New_York";
    const w = await refusedWork([{ key: "fixture#1", storedTs: "not a time" }, { key: "fixture#2", storedTs: sqliteText(30) }]);
    w.clearAt(60);
    await w.tick(61);
    expect(w.seen.at(-1)).toBe(sqliteText(30));
    expect(repo.getById(w.alertId)?.state).toBe("done");
  });

  it("S24 control: canonical ISO refusals decide the same in both zones", () => {
    for (const tz of ["America/New_York", "Asia/Tokyo"]) {
      process.env["TZ"] = tz;
      expect(classifyPromptAfterRefusal({ activity: "idle-at-prompt", needsInput: { count: 0, reason: null },
        needsInputEvidence: { rung: "needs-input-chrome", observedAt: at(60).toISOString() } }, at(30).toISOString())).toBe("clear");
      expect(classifyPromptAfterRefusal({ activity: "idle-at-prompt", needsInput: { count: 0, reason: null },
        needsInputEvidence: { rung: "needs-input-chrome", observedAt: at(20).toISOString() } }, at(30).toISOString())).toBe("unknown");
    }
  });

  it("S24 unreadable: a refusal time no reading parses is never a clear", () => {
    expect(classifyPromptAfterRefusal({ activity: "idle-at-prompt", needsInput: { count: 0, reason: null },
      needsInputEvidence: { rung: "needs-input-chrome", observedAt: at(60).toISOString() } }, "not a time")).toBe("unknown");
  });

  describe("S24d the hook fallback (latestHookMovedOn) reads `since` as its Instant", () => {
    const hook = (second: number): HookActivity => ({ state: "running", evidenceSource: "runtime_hook", stale: false, eventAt: at(second).toISOString() } as HookActivity);
    it("west of UTC: a hook 30 s after a refusal stored as SQLite text has moved on", () => {
      process.env["TZ"] = "America/New_York";
      expect(latestHookMovedOn(hook(60), sqliteText(30), "claude-code")).toBe(true);
    });
    it("BDAH no-ms: west of UTC: a hook 30 s after a refusal stored as ISO-Z seconds has moved on", () => {
      process.env["TZ"] = "America/New_York";
      expect(latestHookMovedOn(hook(60), at(30).toISOString().replace(".000Z", "Z"), "claude-code")).toBe(true);
    });
    it("east of UTC: a hook 10 s before a refusal stored as SQLite text has not moved on", () => {
      process.env["TZ"] = "Asia/Tokyo";
      expect(latestHookMovedOn(hook(20), sqliteText(30), "claude-code")).toBe(false);
    });
    it("an unreadable `since` is never moved on", () => {
      expect(latestHookMovedOn(hook(60), "not a time", "claude-code")).toBe(false);
    });
  });
});

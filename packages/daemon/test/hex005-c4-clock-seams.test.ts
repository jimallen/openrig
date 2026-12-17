// workspaces-43k2.76 C4: the queue files read no ambient clock, pid or stdio and declare no raw time callback; every no-seam site
// stamps the time of the Clock the queue is given, not the host's.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { createWakeLadderStatus } from "../src/domain/queue-wake-ladder.js";
import { createStuckSweepStatus } from "../src/domain/queue/queue-stuck-sweep.js";
import { armQueueWait } from "../src/domain/queue/queue-wait-backoff.js";
import { SYSTEM_FALLBACK_ACTOR } from "../src/domain/queue/fallback-actor.js";
import type { WatchdogJob, WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { parseInstant, type Clock } from "../src/domain/time-values.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { stubOf } from "./helpers/tmux-stub.js";

const DOMAIN = join(dirname(fileURLToPath(import.meta.url)), "../src/domain");
const C4_FILES = ["queue-repository.ts","queue-wake-ladder.ts","named-rows.ts","execution-view.ts","queue/queue-pickup.ts","queue/queue-stuck-sweep.ts","queue/queue-wait-backoff.ts","queue/queue-waiting.ts"] as const;
const AMBIENT = /Date\.now\(\)|new Date\(\)|\bprocess\.pid\b|\bprocess\.std(?:err|out)\.write\b/g;
const RAW_TIME_CALLBACK = /\(\)\s*(?::\s*(?:Date|Instant)\s*)?=>\s*(?:Date|Instant)\b|\(\)\s*:\s*(?:Date|Instant)\s*=>|\b(?:now|nowMs|clock)\??\s*:\s*\(\)\s*=>\s*number\b/g;
const found = (re: RegExp, text: string): string[] => [...text.matchAll(re)].map((m) => m[0]);
const FIXED = "2031-01-02T03:04:05.000Z";
const fixedClock: Clock = { now: () => parseInstant(FIXED) };

describe("C4 queue files read no ambient clock and declare no raw time callback", () => {
  it("the detectors find each planted shape (positive control)", () => {
    expect(found(AMBIENT, "Date.now(); new Date(); process.pid; process.stderr.write(x); new Date(0);")).toEqual(["Date.now()", "new Date()", "process.pid", "process.stderr.write"]);
    expect(found(RAW_TIME_CALLBACK, "now: () => number; clock: () => Instant; f = (): Date => d; clock: Clock; at: (x: number) => Date; random: () => number;")).toEqual(["now: () => number", "() => Instant", "(): Date =>"]);
  });
  it.each(C4_FILES)("%s holds no ambient read", (file) => {
    expect(found(AMBIENT, readFileSync(join(DOMAIN, file), "utf8"))).toEqual([]);
  });
  it.each(C4_FILES)("%s declares no raw time callback", (file) => {
    expect(found(RAW_TIME_CALLBACK, readFileSync(join(DOMAIN, file), "utf8"))).toEqual([]);
  });
});

describe("the queue stamps the injected clock's moment at every no-seam site", () => {
  function setup() {
    const db = createDb(); migrate(db, ALL_MIGRATIONS);
    const bus = new EventBus(new SqliteRigEventLog(db));
    const repo = composeQueueRepository(db, bus, { clock: fixedClock, validateRig: () => true });
    repo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    return { db, repo };
  }
  const isoTimes = (db: ReturnType<typeof createDb>, table: string): string[] =>
    (db.prepare("SELECT * FROM " + table).all() as Record<string, unknown>[]).flatMap((row) => Object.entries(row))
      .filter((e): e is [string, string] => typeof e[1] === "string" && /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(e[1])).map(([k, v]) => table + "." + k + "=" + v);

  it("mints the qitem id, stamps create, handoff, wake intent and send, claim, update, unclaim, fallback and generation release", async () => {
    const { db, repo } = setup();
    try {
      const a = await repo.create({ sourceSession: "planner@rig", destinationSession: "driver@rig", body: "a", nudge: false });
      expect(a.qitemId).toMatch(/^qitem-20310102030405-/);
      expect(repo.getById(a.qitemId)?.tsCreated).toBe(FIXED);
      const moved = await repo.handoff({ qitemId: a.qitemId, fromSession: "driver@rig", toSession: "reviewer@rig", body: "b" });
      repo.attachTransport({ send: () => Promise.resolve({ ok: true, verified: true }) });
      await repo.drainPendingWakeIntents();
      const b = moved.created.qitemId;
      repo.claim({ qitemId: b, destinationSession: "reviewer@rig" });
      expect(repo.getById(b)?.claimedAt).toBe(FIXED);
      repo.update({ qitemId: b, actorSession: "reviewer@rig", transitionNote: "progress" });
      repo.unclaim(b, "reviewer@rig", "handing back");
      repo.routeToFallback(b, "fallback@rig", "reroute", SYSTEM_FALLBACK_ACTOR);
      const c = await repo.create({ sourceSession: "planner@rig", destinationSession: "worker@rig", body: "c", nudge: false });
      repo.claim({ qitemId: c.qitemId, destinationSession: "worker@rig" });
      vi.spyOn(repo["items"], "claimsOfGeneration").mockReturnValue([c.qitemId]);
      expect(repo.releaseClaimsByGeneration("gen-retired")).toBe(1);
      // queue_transitions.ts and the outbox ledger columns are stamped by their adapters (out of C4 scope, 43k2.76.15); every time on the
      // queue row itself comes from the domain.
      const stamped = isoTimes(db, "queue_items");
      expect(stamped.length).toBeGreaterThan(0);
      expect(stamped.filter((t) => !t.split("=")[1]?.startsWith("2031-01-02"))).toEqual([]);
    } finally { db.close(); }
  });

  it("the wake ladder and stuck sweep status surfaces stamp their heartbeat from the injected clock", () => {
    const ladder = createWakeLadderStatus(fixedClock); ladder.record("clean");
    const sweep = createStuckSweepStatus(fixedClock); sweep.record("clean");
    expect([ladder.snapshot().lastTickAt, sweep.snapshot().lastSweepAt]).toEqual([FIXED, FIXED]);
  });

  it("re-arming a queue wait reschedules at the moment it is given", () => {
    const prior = stubOf<WatchdogJob>({ jobId: "job", state: "active", targetSession: "owner@rig", intervalSeconds: 30,
      specYaml: JSON.stringify({ policy: "periodic-reminder", context: { queue_wait: { qitemId: "qitem-one", blocker: "old", initialSeconds: 30, maxSeconds: 300 } } }) });
    const updateSchedule = vi.fn<WatchdogJobsRepository["updateSchedule"]>();
    const jobs = stubOf<WatchdogJobsRepository>({ getById: () => prior, updateSchedule, getByIdOrThrow: () => prior });
    armQueueWait({ lastMeaningfulOf: () => null }, jobs, { previousJobId: "job", qitemId: qitemId("qitem-one"), blocker: "new", initialSeconds: 30, maxSeconds: 300,
      message: "wait", owner: "owner@rig", actor: "ops@rig", at: parseInstant(FIXED) });
    expect(updateSchedule.mock.calls[0]?.[3]).toBe(FIXED);
  });
});

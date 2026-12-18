import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { composeViewProjector } from "../src/adapters/sqlite-custom-views.js";
import { createDb } from "../src/db/connection.js";
// S04 (OPR.0.5.5.4) — PICKUP RECEIPTS, RED-first. "A durable row nobody woke is
// indistinguishable from work in progress" — this slice derives the distinction from EXISTING
// facts only: claimedAt + the first substantive post-claim transition (or heartbeat) within a
// config-keyed threshold. No claimant-written receipt field, no sweep loop. States:
//   unclaimed            — no claim yet;
//   working              — claimed AND (substantive motion since the claim OR still inside
//                          the threshold — the anti-noise direction);
//   stalled-after-claim  — claimed, past threshold, zero substantive motion; evidence named;
//   parked               — state=blocked only. Wake health is a separate `rig parked`
//                          diagnosis; a wakeless blocked row still projects as parked;
//   terminal             — the obligation is closed (done/handed-off/failed/denied/canceled):
//                          no pickup question is outstanding, regardless of claim age.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { type QueueItem } from "../src/domain/queue-repository.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import type { StoredTime } from "../src/domain/time-values.js";
import { sqliteQueuePorts, composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { must } from "./helpers/must.js";


interface PickupShape {
  state: "unclaimed" | "working" | "stalled-after-claim" | "parked" | "terminal";
  evidence?: string;
}
const pickupOf = (item: QueueItem): PickupShape | undefined =>
  (item as QueueItem & { pickup?: PickupShape }).pickup;

const DOMAIN_ROOT = resolve(import.meta.dirname, "../src/domain");

describe("S04 pickup receipts — derived, visible, threshold-honest", () => {
  let db: Database.Database;
  let repo: ComposedQueueRepository;
  let priorEnv: string | undefined;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, settings: openSettingsStore(), validateRig: () => true });
    priorEnv = process.env["OPENRIG_QUEUE_PICKUP_STALL_THRESHOLD_MINUTES"];
    delete process.env["OPENRIG_QUEUE_PICKUP_STALL_THRESHOLD_MINUTES"];
  });
  afterEach(() => {
    if (priorEnv === undefined) delete process.env["OPENRIG_QUEUE_PICKUP_STALL_THRESHOLD_MINUTES"];
    else process.env["OPENRIG_QUEUE_PICKUP_STALL_THRESHOLD_MINUTES"] = priorEnv;
    db.close();
  });

  /** Age a claim: move claimed_at (and the claim transition) N minutes into the past. Fixture
   *  aging of an EXISTING fact — the product code never sees an injected clock. */
  function ageClaim(qitemId: string, minutes: number): void {
    const past = new Date(Date.now() - minutes * 60_000).toISOString();
    const beforePast = new Date(Date.now() - (minutes + 1) * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET claimed_at = ?, ts_created = ? WHERE qitem_id = ?").run(past, beforePast, qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note = 'claimed'").run(past, qitemId);
    // Coherent history: everything that happened BEFORE the claim (creation) ages with it —
    // otherwise the created transition lands after the aged claim and reads as motion.
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note = 'created'").run(beforePast, qitemId);
  }

  async function mkRow(): Promise<QueueItem> {
    return repo.create({ sourceSession: "a@r", destinationSession: "worker@r", body: "work" });
  }

  it("UNCLAIMED: a never-claimed row reads pickup.state=unclaimed on the getById projection", async () => {
    const row = await mkRow();
    const item = must(repo.getById(row.qitemId));
    expect(pickupOf(item)?.state).toBe("unclaimed");
  });

  it("WORKING (early motion): a claim followed by a substantive transition reads working — even past the threshold", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    repo.update({ qitemId: row.qitemId, actorSession: "worker@r", transitionNote: "starting on the seam" });
    ageClaim(row.qitemId, 60); // well past any sane threshold — motion already proved pickup
    const item = must(repo.getById(row.qitemId));
    expect(pickupOf(item)?.state).toBe("working");
  });

  it("WORKING (heartbeat): a post-claim heartbeat counts as motion", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    db.prepare("UPDATE queue_items SET last_heartbeat = ? WHERE qitem_id = ?").run(new Date().toISOString(), row.qitemId);
    const item = must(repo.getById(row.qitemId));
    expect(pickupOf(item)?.state).toBe("working");
  });

  it("NEGATIVE CONTROL (threshold honesty): a fresh claim with no motion yet reads WORKING inside the threshold — never prematurely stalled", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    const item = must(repo.getById(row.qitemId));
    expect(pickupOf(item)?.state).toBe("working");
  });

  it("FOUNDER DEFAULT: the daemon config surface defaults the pickup stall threshold to 3 minutes", () => {
    const missingConfig = `/tmp/openrig-s04-missing-${String(process.pid)}-${String(Date.now())}.json`;
    const setting = openSettingsStore(missingConfig).resolveOne(
      "queue.pickup_stall_threshold_minutes",
    );
    expect(setting).toMatchObject({ value: 3, source: "default", defaultValue: 3 });
  });

  it("FOUNDER DEFAULT: the pickup resolver's fail-open fallback is also 3 minutes", async () => {
    const mod = await import("../src/domain/queue/queue-pickup.js");
    expect(mod.DEFAULT_PICKUP_STALL_THRESHOLD_MINUTES).toBe(3);
  });

  it("STALLED-AFTER-CLAIM: past threshold, zero substantive motion — and the EVIDENCE is named in the projection", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60); // default threshold is far below 60min
    const item = must(repo.getById(row.qitemId));
    const p = pickupOf(item);
    expect(p?.state).toBe("stalled-after-claim");
    expect(p?.evidence).toMatch(/no meaningful queue change/i); // "claimed N min ago…"
    expect(p?.evidence).toContain("owner activity unknown"); // "…zero transitions since"
  });

  it("PARKED (the fourth honest state): a blocked row is NEVER stalled — it reads parked", async () => {
    const blocker = await mkRow();
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "blocked", blockedOn: blocker.qitemId, transitionNote: "parked on blocker" });
    ageClaim(row.qitemId, 60);
    const item = must(repo.getById(row.qitemId));
    expect(pickupOf(item)?.state).toBe("parked");
  });

  it("TERMINAL: a claimed-and-closed done row past the threshold stops reading stalled-after-claim", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "done", closureReason: "no-follow-on", transitionNote: "closed" });
    // Age the WHOLE history 60 min: the closed row must not fall through to the
    // stall timer once its last meaningful change is older than the threshold.
    ageClaim(row.qitemId, 60);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND state = 'done'")
      .run(new Date(Date.now() - 60 * 60_000).toISOString(), row.qitemId);
    const item = must(repo.getById(row.qitemId));
    expect(item.state).toBe("done");
    expect(pickupOf(item)?.state).toBe("terminal");
  });

  it("TERMINAL: every closed state derives terminal, and a terminal row is never a stalled finding", async () => {
    const mod = (await import("../src/domain/queue/queue-pickup.js")) as {
      derivePickup: (facts: {
        state: string; claimedAt: string | null; lastHeartbeat: string | null;
        postClaimMotionCount: number; lastMeaningfulAt?: string; now: Date;
      }) => PickupShape;
      stalledPickupFinding: (item: QueueItem) => { kind: string } | null;
    };
    const old = new Date(Date.now() - 60 * 60_000).toISOString();
    for (const state of ["done", "failed", "denied", "canceled", "handed-off"]) {
      expect(mod.derivePickup({ state, claimedAt: old, lastHeartbeat: null, postClaimMotionCount: 0, now: new Date() }))
        .toEqual({ state: "terminal", evidence: `closed (${state})` });
    }
    // A terminal row never feeds the S02 sweep as a stalled-claim finding.
    const done = await mkRow();
    repo.update({ qitemId: done.qitemId, actorSession: "daemon@kernel", state: "done", closureReason: "no-follow-on", transitionNote: "closed" });
    expect(mod.stalledPickupFinding(must(repo.getById(done.qitemId)))).toBeNull();
  });

  it("THRESHOLD from CONFIG, observed by EFFECT: raising the threshold flips a stalled row back to working", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    expect(pickupOf(must(repo.getById(row.qitemId)))?.state).toBe("stalled-after-claim");
    process.env["OPENRIG_QUEUE_PICKUP_STALL_THRESHOLD_MINUTES"] = "120"; // fresh-read config surface: no restart needed
    expect(pickupOf(must(repo.getById(row.qitemId)))?.state).toBe("working");
  });

  it("LIST projection carries pickup too (the row face answers park-vs-strand in one read)", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    const listed = must(repo.list({ destinationSession: "worker@r" }).find((i) => i.qitemId === row.qitemId));
    expect(pickupOf(listed)?.state).toBe("stalled-after-claim");
  });

  it("SCHEMA PROOF: no new claimant-written receipt field exists — queue tables carry NO pickup/receipt column", () => {
    for (const table of ["queue_items", "queue_transitions"]) {
      const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
      expect(cols.some((c) => /pickup|receipt/i.test(c)), `${table} must carry no derived-state column`).toBe(false);
    }
  });

  it("SUPERSESSION: the dead queue-row writer stays absent while the live daemon heartbeat and null-tolerant readers remain", () => {
    const queueRepository = readFileSync(resolve(DOMAIN_ROOT, "queue-repository.ts"), "utf8");
    const daemonLifecycle = readFileSync(resolve(DOMAIN_ROOT, "../adapters/sqlite-daemon-lifecycle.ts"), "utf8");
    const daemonEntry = readFileSync(resolve(DOMAIN_ROOT, "../index.ts"), "utf8");
    const rowWriter = /\brecordHeartbeat\s*\(/;
    const daemonWriter = ["record", "Heartbeat(nowIso"].join("");
    const daemonCall = ["daemonLifecycleStore.record", "Heartbeat"].join("");

    expect(queueRepository).not.toMatch(rowWriter);
    expect(daemonLifecycle).toContain(daemonWriter);
    expect(daemonEntry).toContain(daemonCall);
    for (const reader of ["queue/queue-pickup.ts", "queue/queue-stuck-sweep.ts", "queue-wake-ladder.ts"]) {
      expect(readFileSync(resolve(DOMAIN_ROOT, reader), "utf8")).toContain(
        "0.5.7 mechanized-pull turn-end hook that knows the in-flight row",
      );
    }
  });

  it("S02 SEAM: stalledPickupFinding() is a pure INPUT CONTRACT (kind, claimant target, evidence) — a library shape, not a loop", async () => {
    const mod = (await import("../src/domain/queue/queue-pickup.js")) as {
      stalledPickupFinding: (item: QueueItem) => { kind: string; target: string; qitemId: string; evidence: string } | null;
    };
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    const finding = mod.stalledPickupFinding(must(repo.getById(row.qitemId)));
    expect(finding?.kind).toBe("stalled-after-claim");
    expect(finding?.target).toBe("worker@r"); // the claimant first; S02 owns the escalation chain
    expect(finding?.qitemId).toBe(row.qitemId);
    expect(finding?.evidence).toMatch(/no meaningful queue change/i);
    // and a WORKING row produces no finding:
    const fresh = await mkRow();
    repo.claim({ qitemId: fresh.qitemId, destinationSession: "worker@r" });
    expect(mod.stalledPickupFinding(must(repo.getById(fresh.qitemId)))).toBeNull();
  });

  it("VIEW LENS 'pickup': claimed rows with derived state + named stalled evidence, queryable", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    const projector = composeViewProjector(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, { settings: openSettingsStore(), clock: systemClock });
    const result = projector.show("pickup");
    const mine = result.rows.find((r) => r["qitem_id"] === row.qitemId);
    expect(mine, "the pickup lens must list the claimed row").toBeDefined();
    expect(String(must(mine)["pickup_state"])).toBe("stalled-after-claim");
    expect(String(must(mine)["pickup_evidence"])).toMatch(/no meaningful queue change/i);
  });

  // workspaces-b5qy: the pickup lens reads the transition history through the QueueTransitions port. A store without the log serves the rows (an
  // ordinary empty, nothing named); a log that exists but cannot be read is named on the result, as a short reason and not the store's own message.
  const pickupWith = async (breakLog: (d: Database.Database) => void, portFirst: boolean) => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    const early = sqliteQueuePorts(db).transitions;
    breakLog(db);
    const projector = composeViewProjector(db, portFirst ? early : sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, { settings: openSettingsStore(), clock: systemClock });
    return { row, result: projector.show("pickup") };
  };
  const dropLog = (d: Database.Database) => { d.exec("DROP TABLE queue_transitions"); };
  const breakLog = (d: Database.Database) => { d.exec("DROP TABLE queue_transitions; CREATE TABLE queue_transitions (transition_id INTEGER)"); };

  it.each([[true], [false]])("the pickup lens over a store without the transition log serves the claimed row and names nothing (port built before the drop: %s)", async (portFirst) => {
    const { row, result } = await pickupWith(dropLog, portFirst);
    expect(result.rows.some((r) => r["qitem_id"] === row.qitemId)).toBe(true);
    expect(result).not.toHaveProperty("transitionsUnreadable");
  });

  it("a claimed row's motion after the claim is read through the port and shown", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    sqliteQueuePorts(db).transitions.append({ qitemId: row.qitemId, state: "in-progress", actorSession: "worker@r", transitionNote: "progress after the claim" });
    const projector = composeViewProjector(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, { settings: openSettingsStore(), clock: systemClock });
    const mine = must(projector.show("pickup").rows.find((r) => r["qitem_id"] === row.qitemId));
    expect(mine["post_claim_motion"]).toBe(1);
  });

  it("a history that cannot be read is tried once: the reads stop at the first failure, however many rows are claimed", async () => {
    for (let n = 0; n < 3; n++) {
      const row = await mkRow();
      repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    }
    let calls = 0;
    class FailingTransitions extends SqliteQueueTransitions {
      override motionAfterClaim(): number { calls++; throw new Error("log unreadable"); }
      override lastMeaningfulOf(): { id: number; at: StoredTime } | null { calls++; throw new Error("log unreadable"); }
    }
    const failing = new FailingTransitions(db);
    const projector = composeViewProjector(db, failing, sqliteQueuePorts(db).items, { settings: openSettingsStore(), clock: systemClock });
    const result = projector.show("pickup");
    expect(result.rowCount).toBe(3);
    expect(result.transitionsUnreadable).toBe("the transition history could not be read");
    expect(calls).toBe(1);
  });

  it("the pickup lens over a transition log that cannot be read names it on the result and still serves the claimed row", async () => {
    const { row, result } = await pickupWith(breakLog, false);
    expect(result.rows.some((r) => r["qitem_id"] === row.qitemId)).toBe(true);
    expect(result.transitionsUnreadable).toBe("the transition history could not be read");
  });
});

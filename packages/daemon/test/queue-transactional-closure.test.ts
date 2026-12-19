import { systemClock } from "../src/adapters/system-clock.js";
import { daemonOutboxIdAuthority } from "../src/domain/outbox-handler.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { targetNode, targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
// W1 — TRANSACTIONAL CLOSURE (mission release-0.5.1, 51-06).
//
// Atom origin: workspace/missions/release-0.5.1/WAVE-CONVERSION-state-vs-truth-2026-08-07-pm-openrig.md
//   § "W1 — TRANSACTIONAL CLOSURE", sha-16 5c899ee14a693fdb.
// Plan: workspace/artifacts/PLAN-W1-transactional-closure-dev50-planner.md sha-16 0738722b87e9e38b.
//
// The atom: a qitem terminal act (close + transition) and its WAKE INTENT commit
// as ONE act or NONE, so an executed-but-unclosed item becomes impossible to WRITE
// rather than merely detectable. The wake nudge is a pane write and CANNOT join a db
// transaction (a pane write inside a txn would make the txn lie in the other
// direction — queue-repository.ts post-commit contract, reversed-never). So what
// joins the txn is the DURABLE INTENT ROW (an outbox_entries row); the external
// delivery drains from that committed intent afterward.
//
// Proof discipline (PM amendment): a green-path run cannot demonstrate atomicity —
// one-act-or-none is only observable by watching the act fail midway. The demos
// below are effect-reads on the queue emitter, each naming its pin:
//   demo2 → W1-a  (fail INSIDE txn ⇒ NOTHING persists — the NONE side)
//   demo1 → W1-b  (drain idempotence — drain twice, delivered once)
//   demo3 → W1-c  (guard shown FIRING at the seam)

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { outboxTargetNodeSchema } from "../src/db/migrations/135_outbox_target_node.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteReplacementReturns } from "../src/adapters/sqlite-replacement-returns.js";
import { ComposedRetiredTargetHandler } from "../src/adapters/retired-target-handler.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import type { QueueNudgeTransport } from "../src/domain/queue-repository.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { must } from "./helpers/must.js";

interface SendCall {
  session: string;
  text: string;
}

/** A mock wake transport that records every send and lets a test dictate the
 *  outcome (ok+verified, ok+unverified = the ambiguous face, not-ok, or throw). */
type SendMode = "verified" | "unverified" | "notok" | "timeout" | "throw" | "throw-timeout";
function makeMockTransport(): {
  transport: QueueNudgeTransport;
  calls: SendCall[];
  outcome: { mode: SendMode; error?: string };
} {
  const calls: SendCall[] = [];
  const outcome: { mode: SendMode; error?: string } = {
    mode: "verified",
  };
  const transport: QueueNudgeTransport = {
    send(session: string, text: string) {
      calls.push({ session, text });
      switch (outcome.mode) {
        case "verified":
          return Promise.resolve({ ok: true as const, verified: true });
        case "unverified":
          return Promise.resolve({ ok: true as const, verified: false });
        case "notok":
          return Promise.resolve({ ok: false as const, error: outcome.error ?? "unreachable" });
        case "timeout":
          // AMBIGUOUS: the send may or may not have landed. The transport says so with its typed reason (43k2.54).
          return Promise.resolve({ ok: false as const, reason: "delivery_outcome_unknown" });
        case "throw":
          return Promise.reject(new Error(outcome.error ?? "transport exploded"));
        case "throw-timeout":
          return Promise.reject(new Error("send ETIMEDOUT after 5000ms"));
      }
    },
  };
  return { transport, calls, outcome };
}

function makeHarness(opts?: { deferTransport?: boolean; resolveOccupantGeneration?: () => string | null }) {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  const bus = new EventBus(new SqliteRigEventLog(db));
  const outbox = new OutboxHandler(db);
  const { transport, calls, outcome } = makeMockTransport();
  const repo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock,
    validateRig: () => true,
    resolveOccupantGeneration: opts?.resolveOccupantGeneration,
  });
  // deferTransport leaves the intent PENDING after a real handoff (the immediate
  // post-commit deliver is skipped without a transport) — the crash window a drain
  // recovers from.
  if (!opts?.deferTransport) repo.attachTransport(transport);
  repo.attachOutbox(outbox, testOutboxPorts(db).seatDirectory);
  return {
    db, bus, outbox, repo, calls, outcome, transport,
    attachTransport: () => { repo.attachTransport(transport); },
  };
}

// MF2 (guard HOLD): the atomic seam must NOT be optional and must NOT span two
// databases. A durable wake intent only commits atomically with the close when it
// is written on the SAME connection inside the same transaction; and a
// nudge-intended terminal act with no intent store cannot make good on W1's
// guarantee, so it must fail closed rather than silently close without an intent.
describe("W1 MF2 — the atomic seam is mandatory and single-DB", () => {
  it("attachOutbox REJECTS an outbox backed by a different DB connection (split-DB)", () => {
    const db1 = createDb();
    migrate(db1, ALL_MIGRATIONS);
    const db2 = createDb();
    migrate(db2, [outboxEntriesSchema, outboxTargetNodeSchema]);
    const repo = composeQueueRepository(db1, new EventBus(new SqliteRigEventLog(db1)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const foreignOutbox = new OutboxHandler(db2); // different connection
    expect(() => { repo.attachOutbox(foreignOutbox, testOutboxPorts(db1).seatDirectory); }).toThrow(/db|connection|same/i);
    db1.close();
    db2.close();
  });

  it("a nudge-intended terminal handoff with NO outbox attached FAILS CLOSED (no silent close-without-intent)", async () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const { transport } = makeMockTransport();
    const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    repo.attachTransport(transport);
    // deliberately NO attachOutbox
    const source = await repo.create({ nudge: false,
      sourceSession: "planner@rig", destinationSession: "driver@rig", body: "x",
    });
    await expect(
      repo.handoff({ qitemId: source.qitemId, fromSession: "driver@rig", toSession: "reviewer@rig", body: "y" }),
    ).rejects.toThrow(/intent store|outbox|unavailable/i);
    // the close rolled back — source stays open
    expect(must(repo.getById(source.qitemId)).state).toBe("pending");
    db.close();
  });

  it("a nudge:false terminal handoff with NO outbox is allowed (no wake intended ⇒ no store needed)", async () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const source = await repo.create({ nudge: false,
      sourceSession: "planner@rig", destinationSession: "driver@rig", body: "x",
    });
    const { closed } = await repo.handoff({
      qitemId: source.qitemId, fromSession: "driver@rig", toSession: "reviewer@rig", body: "y", nudge: false,
    });
    expect(closed.state).toBe("handed-off");
    db.close();
  });
});

describe("W1 transactional closure — W1-a: the durable intent row joins the terminal txn", () => {
  let h: ReturnType<typeof makeHarness>;
  beforeEach(() => {
    h = makeHarness();
  });
  afterEach(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); h.db.close(); });

  it("a handoff commits close + successor + wake intent atomically (intent row present, pending)", async () => {
    const source = await h.repo.create({ nudge: false,
      sourceSession: "planner@rig",
      destinationSession: "driver@rig",
      body: "do the thing",
    });

    const { closed, created } = await h.repo.handoff({
      qitemId: source.qitemId,
      fromSession: "driver@rig",
      toSession: "reviewer@rig",
      body: "review the thing",
    });

    expect(closed.state).toBe("handed-off");
    expect(created.destinationSession).toBe("reviewer@rig");

    // The wake intent for the successor is durably committed — a row exists whose
    // destination is the successor's owner. (Its delivery OUTCOME is W1-b's concern;
    // W1-a's property is that the intent EXISTS, coupled atomically to the close.)
    const intents = h.outbox.listForSender("driver@rig");
    const wake = intents.find((e) => e.destinationSession === "reviewer@rig");
    expect(wake).toBeTruthy();
    expect(must(wake).auditPointer).toBe(created.qitemId);
  });

  it("handoffAndComplete also stages the durable wake intent (symmetric)", async () => {
    const source = await h.repo.create({ nudge: false,
      sourceSession: "planner@rig",
      destinationSession: "driver@rig",
      body: "do the thing",
    });

    const { closed } = await h.repo.handoffAndComplete({
      qitemId: source.qitemId,
      fromSession: "driver@rig",
      toSession: "reviewer@rig",
      body: "review the thing",
    });

    expect(closed.state).toBe("done");
    const intents = h.outbox.listForSender("driver@rig");
    expect(intents.some((e) => e.destinationSession === "reviewer@rig")).toBe(true);
  });

  // demo2 → W1-a: the NONE side. A failure INSIDE the terminal txn (here: the
  // intent-stage throws) must roll back EVERYTHING — no close, no successor, no
  // intent. This is what distinguishes an atom from "three writes in a row": the
  // close is not observable without its intent.
  it("demo2 — failure INSIDE the txn persists NOTHING (no close, no successor, no intent)", async () => {
    const source = await h.repo.create({ nudge: false,
      sourceSession: "planner@rig",
      destinationSession: "driver@rig",
      body: "do the thing",
    });

    // Force the in-txn intent stage to throw — simulating a mid-transaction fault.
    const spy = vi.spyOn(h.outbox, "record").mockImplementationOnce(() => {
      throw new Error("intent-stage fault mid-transaction");
    });

    await expect(
      h.repo.handoff({
        qitemId: source.qitemId,
        fromSession: "driver@rig",
        toSession: "reviewer@rig",
        body: "review the thing",
      }),
    ).rejects.toThrow();

    spy.mockRestore();

    // Source did NOT close.
    const reloaded = h.repo.getById(source.qitemId);
    expect(must(reloaded).state).toBe("pending");
    // No successor was created (only the original item exists for the seat).
    const successors = h.db
      .prepare("SELECT COUNT(*) AS n FROM queue_items WHERE handed_off_from = ?")
      .get(source.qitemId) as { n: number };
    expect(successors.n).toBe(0);
    // No intent row survived the rollback.
    expect(h.outbox.listForSender("driver@rig")).toHaveLength(0);
  });

  it("nudge:false stages NO wake intent (no wake intended ⇒ no durable intent, nothing to drain)", async () => {
    const source = await h.repo.create({ nudge: false,
      sourceSession: "planner@rig",
      destinationSession: "driver@rig",
      body: "do the thing",
    });
    await h.repo.handoff({
      qitemId: source.qitemId,
      fromSession: "driver@rig",
      toSession: "reviewer@rig",
      body: "review the thing",
      nudge: false,
    });
    expect(h.outbox.listForSender("driver@rig")).toHaveLength(0);
  });
});

describe("W1 transactional closure — W1-b: the drain, with indeterminate-outcome discipline", () => {
  let h: ReturnType<typeof makeHarness>;
  beforeEach(() => {
    h = makeHarness();
  });
  afterEach(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); h.db.close(); });

  async function doHandoff() {
    const source = await h.repo.create({ nudge: false,
      sourceSession: "planner@rig",
      destinationSession: "driver@rig",
      body: "do the thing",
    });
    // The source fixture is wake-free; count only the successor's delivery.
    const result = await h.repo.handoff({
      qitemId: source.qitemId,
      fromSession: "driver@rig",
      toSession: "reviewer@rig",
      body: "review the thing",
    });
    await vi.waitFor(() => { expect(h.outbox.getById(`wake-intent-${result.created.qitemId}`)?.deliveryState).not.toMatch(/^(pending|sending)$/); });
    return result;
  }

  it("immediate post-commit delivery marks the intent DELIVERED on a verified nudge", async () => {
    h.outcome.mode = "verified";
    const { created } = await doHandoff();
    const row = h.outbox.getById(`wake-intent-${created.qitemId}`);
    expect(must(row).deliveryState).toBe("delivered");
    expect(must(row).messageClass).toBe("nudge");
    expect(must(row).messageState).toBeNull(); // the drain owns a wake row, so it carries no message state
    expect(h.calls).toHaveLength(1);
  });

  it("an AMBIGUOUS nudge (res.ok, NOT verified) records INDETERMINATE — never delivered, never failed", async () => {
    // The live specimen: rendered-unconfirmed sends (landed, pane re-render not
    // confirmed) are res.ok && !verified in production today.
    h.outcome.mode = "unverified";
    const { created } = await doHandoff();
    const row = h.outbox.getById(`wake-intent-${created.qitemId}`);
    expect(must(row).deliveryState).toBe("indeterminate");
  });

  it("a HARD delivery failure records FAILED and the item stays CLOSED (close is not conditional on delivery)", async () => {
    h.outcome.mode = "notok";
    const { closed, created } = await doHandoff();
    // The close committed in the transaction regardless of the later delivery.
    expect(closed.state).toBe("handed-off");
    // Q1 residue: a live-daemon transient failure lands in a VISIBLE state, not
    // lingering `pending` (a periodic retry is the named follow-on, out of scope).
    const row = h.outbox.getById(`wake-intent-${created.qitemId}`);
    expect(must(row).deliveryState).toBe("failed");
  });

  it("demo1 — a crash-orphaned intent from a REAL handoff drains idempotently: drain twice, delivered ONCE", async () => {
    // Drive the REAL emitter (proof contract): a handoff with NO transport attached
    // commits the durable intent but skips the immediate deliver — exactly a crash
    // after commit / before drain. Then the recovery sweep delivers it, once.
    const g = makeHarness({ deferTransport: true });
    const source = await g.repo.create({ nudge: false, sourceSession: "planner@rig", destinationSession: "driver@rig", body: "x" });
    const { created } = await g.repo.handoff({
      qitemId: source.qitemId, fromSession: "driver@rig", toSession: "reviewer@rig", body: "y",
    });
    // committed but PENDING, and never sent — the crash window.
    expect(must(g.outbox.getById(`wake-intent-${created.qitemId}`)).deliveryState).toBe("pending");
    expect(g.calls).toHaveLength(0);

    g.attachTransport();
    g.outcome.mode = "verified";
    const first = await g.repo.drainPendingWakeIntents();
    expect(first.delivered).toBe(1);
    expect(g.calls).toHaveLength(1);
    expect(must(g.outbox.getById(`wake-intent-${created.qitemId}`)).deliveryState).toBe("delivered");

    // Second drain finds nothing pending — the compare-and-set makes it a no-op.
    const second = await g.repo.drainPendingWakeIntents();
    expect(second.delivered).toBe(0);
    expect(g.calls).toHaveLength(1); // delivered exactly once
    g.db.close();
  });
});

describe("W1 transactional closure — W1-c: the seam guard (a terminal close cannot commit without its intent)", () => {
  let h: ReturnType<typeof makeHarness>;
  beforeEach(() => {
    h = makeHarness();
  });
  afterEach(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); h.db.close(); });

  // demo3 → W1-c: the guard shown FIRING. We drive the REAL handoff chokepoint —
  // the same path production traverses — but neuter the in-txn intent stage,
  // simulating a future refactor that writes the close and drops the intent.
  // The guard must fail that at the SEAM (throw, inside the txn), not defer it to
  // review. A guard merely present but never demonstrated firing is the
  // assert-the-effect-not-the-indicator class.
  it("demo3 — a terminal close that SKIPS intent staging FAILS AT THE SEAM (guard throws, txn rolls back)", async () => {
    const source = await h.repo.create({ nudge: false,
      sourceSession: "planner@rig",
      destinationSession: "driver@rig",
      body: "do the thing",
    });

    // Synthetic close-without-intent: the close is still written, but no wake
    // intent is staged — the exact class the guard forbids.
    Reflect.set(h.repo, "stageWakeIntent", () => { return; });

    await expect(
      h.repo.handoff({
        qitemId: source.qitemId,
        fromSession: "driver@rig",
        toSession: "reviewer@rig",
        body: "review the thing",
      }),
    ).rejects.toThrow(/terminal_close_without_wake_intent|one act or none/i);

    Reflect.deleteProperty(h.repo, "stageWakeIntent");

    // The guard fired INSIDE the transaction, so the close rolled back — the
    // source is still open. An executed-but-unwoken close was made UNWRITABLE.
    expect(must(h.repo.getById(source.qitemId)).state).toBe("pending");
  });

  it("nudge:false does NOT trip the guard (no wake intended ⇒ no intent required)", async () => {
    const source = await h.repo.create({ nudge: false,
      sourceSession: "planner@rig",
      destinationSession: "driver@rig",
      body: "do the thing",
    });

    // Intent staging skipped AND nudge:false — the guard must recognize that no
    // wake was intended and let the close commit.
    Reflect.set(h.repo, "stageWakeIntent", () => { return; });

    const { closed } = await h.repo.handoff({
      qitemId: source.qitemId,
      fromSession: "driver@rig",
      toSession: "reviewer@rig",
      body: "review the thing",
      nudge: false,
    });

    expect(closed.state).toBe("handed-off");
    Reflect.deleteProperty(h.repo, "stageWakeIntent");
  });
});

// MF6 (guard HOLD): the LOCK requires a timeout/ambiguous outcome to record
// `indeterminate`. The prior code classified only ok&&!verified that way; a
// timeout-shaped non-OK became `failed`, and because recovery drains only
// `pending`, a `failed` row is never retried despite the prose. Fix: classify a
// timeout as indeterminate from the typed result; keep the honest retry policy
// (only `pending` is retried; failed/indeterminate are terminal-visible).
describe("W1 MF6 — timeout classifies as indeterminate; retry policy is honest", () => {
  let h: ReturnType<typeof makeHarness>;
  beforeEach(() => { h = makeHarness(); });
  afterEach(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); h.db.close(); });

  async function doHandoff() {
    const source = await h.repo.create({ nudge: false,
      sourceSession: "planner@rig", destinationSession: "driver@rig", body: "x",
    });
    h.calls.length = 0;
    const result = await h.repo.handoff({
      qitemId: source.qitemId, fromSession: "driver@rig", toSession: "reviewer@rig", body: "y",
    });
    await vi.waitFor(() => { expect(h.outbox.getById(`wake-intent-${result.created.qitemId}`)?.deliveryState).not.toMatch(/^(pending|sending)$/); });
    return result;
  }

  it("a send the transport reports as not confirmed (ok:false, delivery_outcome_unknown) records INDETERMINATE, not failed", async () => {
    h.outcome.mode = "timeout";
    const { created } = await doHandoff();
    expect(must(h.outbox.getById(`wake-intent-${created.qitemId}`)).deliveryState).toBe("indeterminate");
  });

  it("a THROWN timeout (ETIMEDOUT) records INDETERMINATE", async () => {
    h.outcome.mode = "throw-timeout";
    const { created } = await doHandoff();
    expect(must(h.outbox.getById(`wake-intent-${created.qitemId}`)).deliveryState).toBe("indeterminate");
  });

  it("any THROWN error records INDETERMINATE, whatever its message says: a throw can come after the paste (43k2.54)", async () => {
    h.outcome.mode = "throw";
    const { created } = await doHandoff();
    expect(must(h.outbox.getById(`wake-intent-${created.qitemId}`)).deliveryState).toBe("indeterminate");
  });

  it("a genuine hard failure (unreachable) still records FAILED", async () => {
    h.outcome.mode = "notok";
    const { created } = await doHandoff();
    expect(must(h.outbox.getById(`wake-intent-${created.qitemId}`)).deliveryState).toBe("failed");
  });

  it("retry policy is honest: a FAILED intent is NOT re-drained by the recovery sweep", async () => {
    h.outcome.mode = "notok";
    const { created } = await doHandoff();
    expect(must(h.outbox.getById(`wake-intent-${created.qitemId}`)).deliveryState).toBe("failed");
    h.calls.length = 0;
    h.outcome.mode = "verified";
    const tally = await h.repo.drainPendingWakeIntents();
    // recovery drains only `pending` — a terminal `failed` is left visible, not resent.
    expect(tally).toEqual({ delivered: 0, indeterminate: 0, failed: 0, retained: 0 });
    expect(h.calls).toHaveLength(0);
    expect(must(h.outbox.getById(`wake-intent-${created.qitemId}`)).deliveryState).toBe("failed");
  });
});

// MF3 (guard HOLD): overlapping drains must send the external wake ONCE, not just
// converge to one final state. The claim-before-send (pending→sending) makes the
// losing drain find nothing to claim.
describe("W1 MF3 — overlapping drains send the external wake exactly once", () => {
  let h: ReturnType<typeof makeHarness>;
  beforeEach(() => { h = makeHarness(); });
  afterEach(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); h.db.close(); });

  it("two concurrent drains of the same crash-orphaned intent: ONE send, honest tallies", async () => {
    const g = makeHarness({ deferTransport: true });
    const source = await g.repo.create({ nudge: false, sourceSession: "planner@rig", destinationSession: "driver@rig", body: "x" });
    const { created } = await g.repo.handoff({
      qitemId: source.qitemId, fromSession: "driver@rig", toSession: "reviewer@rig", body: "y",
    });
    g.attachTransport();
    g.outcome.mode = "verified";
    const [ta, tb] = await Promise.all([
      g.repo.drainPendingWakeIntents(),
      g.repo.drainPendingWakeIntents(),
    ]);
    expect(g.calls).toHaveLength(1); // the external wake happened exactly ONCE
    expect(ta.delivered + tb.delivered).toBe(1); // per-drain tallies sum to one, not two
    expect(must(g.outbox.getById(`wake-intent-${created.qitemId}`)).deliveryState).toBe("delivered");
    g.db.close();
  });
});

// MF4 (guard HOLD): recovery must not forge the CURRENT occupant's generation onto
// an old intent. The intent freezes the emitting envelope (generation resolved at
// stage time) and delivery replays it verbatim.
describe("W1 MF4 — the intent freezes its emitting generation/envelope", () => {
  it("freeze: the staged intent carries the SOURCE generation resolved at STAGE time", async () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const { transport } = makeMockTransport();
    const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock,
      validateRig: () => true,
      resolveOccupantGeneration: () => "11111111-aaaa-bbbb-cccc-dddddddddddd",
    });
    repo.attachTransport(transport);
    const outbox = new OutboxHandler(db);
    repo.attachOutbox(outbox, testOutboxPorts(db).seatDirectory);
    const source = await repo.create({ nudge: false, sourceSession: "planner@rig", destinationSession: "driver@rig", body: "x" });
    const { created } = await repo.handoff({
      qitemId: source.qitemId, fromSession: "driver@rig", toSession: "reviewer@rig", body: "y",
    });
    const intent = outbox.getById(`wake-intent-${created.qitemId}`);
    expect(must(intent).body).toContain("gen 11111111"); // frozen at stage
    await vi.waitFor(() => { expect(outbox.getById(must(intent).outboxId)?.deliveryState).toBe("delivered"); });
    db.close();
  });

  it("no relabel: recovery delivers the FROZEN envelope verbatim after a tenure swap", async () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const { transport, calls, outcome } = makeMockTransport();
    // A resolver that would relabel to the CURRENT occupant if delivery re-resolved.
    const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock,
      validateRig: () => true,
      resolveOccupantGeneration: () => "22222222-current-occupant-tenure",
    });
    const outbox = new OutboxHandler(db);
    repo.attachOutbox(outbox, testOutboxPorts(db).seatDirectory);
    // A REAL successor qitem so the intent references an existing target (MF5).
    const successor = await repo.create({ nudge: false, sourceSession: "driver@rig", destinationSession: "reviewer@rig", body: "z" });
    // A committed-but-undelivered intent whose frozen envelope carries the ORIGINAL gen.
    const FROZEN =
      `From: driver@rig\nTo: reviewer@rig\nSent: 08-08 19:44Z · gen 11111111\n---\nQueue handoff: ${successor.qitemId} - check your queue.\n---\n↩ Reply: rig send driver@rig '...'`;
    const successorWakeId = `wake-intent-${successor.qitemId}`;
    outbox.record({ messageClass: "content", outboxId: successorWakeId, daemonIdAuthority: daemonOutboxIdAuthority(successorWakeId), senderSession: "driver@rig", destinationSession: "reviewer@rig", body: FROZEN, auditPointer: successor.qitemId }, targetNodeAtAdmission(testOutboxPorts(outbox.db).seatDirectory, "reviewer@rig"));
    repo.attachTransport(transport); // tenure swap: transport now available
    outcome.mode = "verified";
    await repo.drainPendingWakeIntents();
    expect(calls).toHaveLength(1);
    expect(must(calls[0]).text).toBe(FROZEN); // verbatim
    expect(must(calls[0]).text).not.toContain("22222222"); // did NOT re-resolve to the current occupant
    db.close();
  });
});

// The drain refuses a wake whose target qitem does not exist. The route-side prefix
// refusal was unbuilt (founder ruling), so a caller CAN record an id under the
// executable prefix; this pin is what stops such a row being sent as a real wake
// when it points at nothing.
describe("W1 — the drain never sends a wake for a nonexistent qitem", () => {
  it("seals a content return when the direct drain supersedes the last wake in its cohort", async () => {
    const h = makeHarness();
    const returns = new SqliteReplacementReturns(h.db);
    h.repo.attachReplacementReturns(returns);
    const target = targetNode.node(mintNodeId("removed-node"));
    const item = await h.repo.create({ nudge: false, sourceSession: "lead@rig", destinationSession: "reviewer@rig", body: "work" });
    const wake = `wake-intent-${item.qitemId}`;
    h.outbox.record({ messageClass: "nudge", outboxId: wake, daemonIdAuthority: daemonOutboxIdAuthority(wake), senderSession: "lead@rig", destinationSession: "reviewer@rig", body: "wake", auditPointer: item.qitemId }, target);
    const store = new MessageStore(h.db);
    store.accept({ messageClass: "content", id: messageId("retired-content"), seat: "reviewer@rig", sender: "lead@rig", body: "content" }, target);
    const handler = new ComposedRetiredTargetHandler(store, { receiptOf: () => ({ kind: "absent" }) }, returns, h.repo);
    expect(handler.settle(must(store.headOf("reviewer@rig")), null, { kind: "removed", reason: "replaced" })).toBe("settled");
    expect(h.db.prepare("SELECT count(*) AS n FROM queue_items WHERE destination_session = 'lead@rig'").get()).toEqual({ n: 0 });
    await h.repo.drainPendingWakeIntents();
    expect(h.outbox.getById(wake)).toMatchObject({ deliveryState: "failed", ackEvidence: "superseded" });
    const returned = h.db.prepare("SELECT body FROM queue_items WHERE destination_session = 'lead@rig'").all() as { body: string }[];
    expect(returned).toHaveLength(1);
    expect(must(returned[0]).body).toContain("retired-content:\ncontent");
    await new Promise<void>((resolve) => setImmediate(resolve));
    h.db.close();
  });
  it("supersedes a wake when its seat is removed from a live rig (workspaces-k5id)", async () => {
    const h = makeHarness();
    h.db.exec("INSERT INTO rigs(id, name) VALUES ('r', 'rig'); INSERT INTO nodes(id, rig_id, logical_id) VALUES ('old', 'r', 'reviewer'); INSERT INTO bindings(id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('b', 'old', 'tmux', 'reviewer@rig', '%1')");
    const item = await h.repo.create({ nudge: false, sourceSession: "lead@rig", destinationSession: "reviewer@rig", body: "work" });
    const id = `wake-intent-${item.qitemId}`;
    h.outbox.record({ messageClass: "content", outboxId: id, daemonIdAuthority: daemonOutboxIdAuthority(id), senderSession: "lead@rig", destinationSession: "reviewer@rig", body: "wake", auditPointer: item.qitemId }, targetNode.node(mintNodeId("old")));
    // `rig remove`'s own records path: it writes session.detached and node.removed, then deletes the node, as production does.
    new SqliteRigRecords(h.db, composeRigRepository(h.db)).removeNode(mintRigId("r"), mintNodeId("old"), ["reviewer@rig"]);
    await h.repo.drainPendingWakeIntents();
    expect(h.calls).toEqual([]);
    expect(h.outbox.getById(id)).toMatchObject({ deliveryState: "failed", ackEvidence: "superseded", ackDetail: null });
    const returned = h.db.prepare("SELECT body FROM queue_items WHERE destination_session = ?").all("lead@rig") as { body: string }[];
    expect(returned).toHaveLength(0);
    await new Promise<void>((resolve) => setImmediate(resolve));
    h.db.close();
  });
  it("supersedes a replaced-target wake and stages a wake for the current occupant exactly once", async () => {
    const h = makeHarness();
    h.db.exec("INSERT INTO rigs(id, name) VALUES ('r', 'rig'); INSERT INTO nodes(id, rig_id, logical_id) VALUES ('old', 'r', 'reviewer'); INSERT INTO bindings(id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('b', 'old', 'tmux', 'reviewer@rig', '%1')");
    const item = await h.repo.create({ nudge: false, sourceSession: "lead@rig", destinationSession: "reviewer@rig", body: "work" });
    const id = `wake-intent-${item.qitemId}`;
    h.outbox.record({ messageClass: "content", outboxId: id, daemonIdAuthority: daemonOutboxIdAuthority(id), senderSession: "lead@rig", destinationSession: "reviewer@rig", body: "original wake", auditPointer: item.qitemId }, targetNode.node(mintNodeId("old")));
    new SqliteRigRecords(h.db, composeRigRepository(h.db)).removeNode(mintRigId("r"), mintNodeId("old"), ["reviewer@rig"]);
    h.db.exec("INSERT INTO nodes(id, rig_id, logical_id) VALUES ('new', 'r', 'reviewer'); INSERT INTO bindings(id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('b2', 'new', 'tmux', 'reviewer@rig', '%2')");
    await h.repo.drainPendingWakeIntents();
    await h.repo.drainPendingWakeIntents();
    const returned = h.db.prepare("SELECT qitem_id, body FROM queue_items WHERE destination_session = ?").all("lead@rig") as { qitem_id: string; body: string }[];
    expect(returned).toHaveLength(0);
    expect(h.outbox.getById(id)).toMatchObject({ deliveryState: "failed", ackEvidence: "superseded" });
    const replacements = h.db.prepare("SELECT outbox_id, target_node_id FROM outbox_entries WHERE audit_pointer = ? AND outbox_id LIKE ?").all(item.qitemId, "wake-intent-replacement-%") as { outbox_id: string; target_node_id: string }[];
    expect(replacements).toHaveLength(1);
    expect(replacements[0]?.target_node_id).toBe("new");
    await new Promise<void>((resolve) => setImmediate(resolve));
    h.db.close();
  });
  it("does not treat an obsolete current-occupant wake as a replacement wake", async () => {
    const h = makeHarness();
    h.db.exec("INSERT INTO rigs(id, name) VALUES ('r', 'rig'); INSERT INTO nodes(id, rig_id, logical_id) VALUES ('new', 'r', 'reviewer'); INSERT INTO bindings(id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('b', 'new', 'tmux', 'reviewer@rig', '%1')");
    const item = await h.repo.create({ nudge: false, sourceSession: "lead@rig", destinationSession: "reviewer@rig", body: "work" });
    h.outbox.record({ messageClass: "nudge", outboxId: "wake-intent-old-target", daemonIdAuthority: daemonOutboxIdAuthority("wake-intent-old-target"), senderSession: "lead@rig", destinationSession: "reviewer@rig", body: "old", auditPointer: item.qitemId }, targetNode.node(mintNodeId("old")));
    h.outbox.record({ messageClass: "nudge", outboxId: "wake-intent-blocker-999999999", daemonIdAuthority: daemonOutboxIdAuthority("wake-intent-blocker-999999999"), senderSession: "lead@rig", destinationSession: "reviewer@rig", body: "obsolete", auditPointer: item.qitemId }, targetNode.node(mintNodeId("new")));
    await h.repo.drainPendingWakeIntents();
    const replacements = h.db.prepare("SELECT outbox_id FROM outbox_entries WHERE audit_pointer = ? AND outbox_id LIKE 'wake-intent-replacement-%'").all(item.qitemId);
    expect(replacements).toHaveLength(1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    h.db.close();
  });
  it("leaves a replaced wake pending if its replacement wake cannot be recorded, then retries it", async () => {
    const h = makeHarness();
    h.db.exec("INSERT INTO rigs(id, name) VALUES ('r', 'rig'); INSERT INTO nodes(id, rig_id, logical_id) VALUES ('new', 'r', 'reviewer'); INSERT INTO bindings(id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('b', 'new', 'tmux', 'reviewer@rig', '%1')");
    const item = await h.repo.create({ nudge: false, sourceSession: "lead@rig", destinationSession: "reviewer@rig", body: "work" });
    const id = `wake-intent-${item.qitemId}`;
    h.outbox.record({ messageClass: "content", outboxId: id, daemonIdAuthority: daemonOutboxIdAuthority(id), senderSession: "lead@rig", destinationSession: "reviewer@rig", body: "old wake", auditPointer: item.qitemId }, targetNode.node(mintNodeId("removed-node")));
    h.db.exec("CREATE TRIGGER reject_rewake BEFORE INSERT ON outbox_entries WHEN NEW.outbox_id LIKE 'wake-intent-replacement-%' BEGIN SELECT RAISE(ABORT, 'replacement unavailable'); END");
    await expect(h.repo.drainPendingWakeIntents()).rejects.toThrow("replacement unavailable");
    expect(h.outbox.getById(id)).toMatchObject({ deliveryState: "pending" });
    h.db.exec("DROP TRIGGER reject_rewake");
    await h.repo.drainPendingWakeIntents();
    expect(h.outbox.getById(id)).toMatchObject({ deliveryState: "failed", ackEvidence: "superseded" });
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM outbox_entries WHERE audit_pointer = ? AND outbox_id LIKE 'wake-intent-replacement-%'").get(item.qitemId)).toEqual({ n: 1 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    h.db.close();
  });
  it("records an unreturnable foreign sender on the item without sending to its claimed host", async () => {
    const h = makeHarness();
    const item = await h.repo.create({ nudge: false, sourceSession: "lead@rig@foreign-host", destinationSession: "reviewer@rig", body: "work" });
    const id = `wake-intent-${item.qitemId}`;
    h.outbox.record({ messageClass: "content", outboxId: id, daemonIdAuthority: daemonOutboxIdAuthority(id), senderSession: "lead@rig@foreign-host", destinationSession: "reviewer@rig", body: "old wake", auditPointer: item.qitemId }, targetNode.node(mintNodeId("removed-node")));
    await h.repo.drainPendingWakeIntents();
    expect(h.outbox.getById(id)).toMatchObject({ deliveryState: "failed", ackEvidence: "superseded" });
    expect(h.calls).toEqual([]);
    const transitions = h.db.prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id").all(item.qitemId) as { transition_note: string | null }[];
    expect(transitions.some((entry) => entry.transition_note?.includes("no authenticated origin") && entry.transition_note.includes("replaced"))).toBe(true);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM queue_items WHERE destination_session = ?").get("lead@rig@foreign-host")).toEqual({ n: 0 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    h.db.close();
  });
  it("retries a foreign wake if its queue-item explanation cannot be recorded", async () => {
    const h = makeHarness();
    const item = await h.repo.create({ nudge: false, sourceSession: "lead@rig@foreign-host", destinationSession: "reviewer@rig", body: "work" });
    const id = `wake-intent-${item.qitemId}`;
    h.outbox.record({ messageClass: "content", outboxId: id, daemonIdAuthority: daemonOutboxIdAuthority(id), senderSession: "lead@rig@foreign-host", destinationSession: "reviewer@rig", body: "old wake", auditPointer: item.qitemId }, targetNode.node(mintNodeId("removed-node")));
    h.db.exec("CREATE TRIGGER reject_foreign_note BEFORE INSERT ON queue_transitions WHEN NEW.transition_note LIKE 'Wake target replaced:%' BEGIN SELECT RAISE(ABORT, 'transition unavailable'); END");
    await expect(h.repo.drainPendingWakeIntents()).rejects.toThrow("transition unavailable");
    expect(h.outbox.getById(id)).toMatchObject({ deliveryState: "pending" });
    h.db.exec("DROP TRIGGER reject_foreign_note");
    await h.repo.drainPendingWakeIntents();
    expect(h.outbox.getById(id)).toMatchObject({ deliveryState: "failed", ackEvidence: "superseded" });
    expect(h.calls).toEqual([]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    h.db.close();
  });
  it("fails a queued wake for a removed node before sending it", async () => {
    const h = makeHarness();
    const item = await h.repo.create({ nudge: false, sourceSession: "lead@rig", destinationSession: "reviewer@rig", body: "work" });
    const id = `wake-intent-${item.qitemId}`;
    h.outbox.record({ messageClass: "content", outboxId: id, daemonIdAuthority: daemonOutboxIdAuthority(id), senderSession: "lead@rig", destinationSession: "reviewer@rig", body: "old wake", auditPointer: item.qitemId }, targetNode.node(mintNodeId("removed-node")));
    const tally = await h.repo.drainPendingWakeIntents();
    expect(h.calls).toEqual([]);
    expect(tally.failed).toBe(1);
    expect(h.outbox.getById(id)).toMatchObject({ deliveryState: "failed", ackEvidence: "superseded", deliveredAt: null });
    await new Promise<void>((resolve) => setImmediate(resolve));
    h.db.close();
  });
  it.each([
    ["before", "2026-01-01T11:59:59.000Z", false],
    ["same second", "2026-01-01T12:00:00.700Z", false],
    ["after", "2026-01-01T12:00:01.000Z", true],
    ["unparseable time", "", false],
  ])("applies the legacy timestamp rule to a wake %s", async (_label, dispatched, delivered) => {
    const h = makeHarness();
    h.db.exec("INSERT INTO rigs(id, name) VALUES ('r', 'rig'); INSERT INTO nodes(id, rig_id, logical_id, created_at) VALUES ('current', 'r', 'reviewer', '2026-01-01 12:00:00'); INSERT INTO bindings(id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('b', 'current', 'tmux', 'reviewer@rig', '%1')");
    const item = await h.repo.create({ nudge: false, sourceSession: "lead@rig", destinationSession: "reviewer@rig", body: "work" });
    const id = `wake-intent-${item.qitemId}`;
    h.outbox.record({ messageClass: "content", outboxId: id, daemonIdAuthority: daemonOutboxIdAuthority(id), senderSession: "lead@rig", destinationSession: "reviewer@rig", body: "wake", auditPointer: item.qitemId }, targetNode.unrecorded("legacy fixture"));
    h.db.prepare("UPDATE outbox_entries SET ts_dispatched = ? WHERE outbox_id = ?").run(dispatched, id);
    await h.repo.drainPendingWakeIntents();
    expect(h.calls).toHaveLength(1);
    if (!delivered) expect(h.calls[0]?.text).toContain(`Queue handoff: ${item.qitemId}`);
    expect(h.outbox.getById(id)).toMatchObject(delivered ? { deliveryState: "delivered" } : { deliveryState: "failed", ackEvidence: "superseded" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    h.db.close();
  });
  it("checks each correlated peer before combining wakes for the same destination", async () => {
    const h = makeHarness();
    h.db.exec("INSERT INTO rigs(id, name) VALUES ('r', 'rig'); INSERT INTO nodes(id, rig_id, logical_id) VALUES ('current', 'r', 'reviewer'); INSERT INTO sessions(id, node_id, session_name, status) VALUES ('s', 'current', 'reviewer@rig', 'running'); INSERT INTO bindings(id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('b', 'current', 'tmux', 'reviewer@rig', '%1')");
    const item = await h.repo.create({ nudge: false, sourceSession: "lead@rig", destinationSession: "reviewer@rig", body: "work" });
    const common = { senderSession: "lead@rig", destinationSession: "reviewer@rig", auditPointer: item.qitemId, tags: ["queue:return:shared"] };
    expect(item.state).toBe("pending");
    expect(testOutboxPorts(h.db).seatDirectory.fate("reviewer@rig")).toMatchObject({ kind: "live", nodeId: "current" });
    h.outbox.record({ messageClass: "content", ...common, outboxId: "wake-intent-current", daemonIdAuthority: daemonOutboxIdAuthority("wake-intent-current"), body: "current wake" }, targetNode.node(mintNodeId("current")));
    h.outbox.record({ messageClass: "content", ...common, outboxId: "wake-intent-old", daemonIdAuthority: daemonOutboxIdAuthority("wake-intent-old"), body: "old wake" }, targetNode.node(mintNodeId("removed-node")));
    let peerStateAtSend: string | undefined;
    h.repo.attachTransport({ send: (session, text) => {
      peerStateAtSend = h.outbox.getById("wake-intent-old")?.deliveryState;
      h.calls.push({ session, text });
      return Promise.resolve({ ok: true, verified: true });
    } });
    const tally = await h.repo.drainPendingWakeIntents();
    expect(h.outbox.getById("wake-intent-current"), JSON.stringify({ tally, row: h.outbox.getById("wake-intent-current") })).toMatchObject({ deliveryState: "delivered" });
    expect(h.calls).toEqual([{ session: "reviewer@rig", text: "current wake" }]);
    expect(peerStateAtSend).toBe("failed");
    expect(h.outbox.getById("wake-intent-old")).toMatchObject({ deliveryState: "failed", ackEvidence: "superseded", deliveredAt: null });
    await new Promise<void>((resolve) => setImmediate(resolve));
    h.db.close();
  });
  it("a wake-intent pointing at a NONEXISTENT qitem is failed, never sent", async () => {
    const h = makeHarness();
    h.outbox.record({ messageClass: "content",
      outboxId: "wake-intent-ghost",
      daemonIdAuthority: daemonOutboxIdAuthority("wake-intent-ghost"),
      senderSession: "attacker@rig",
      destinationSession: "victim@rig",
      body: "forged wake payload",
      auditPointer: "qitem-does-not-exist",
    }, targetNodeAtAdmission(testOutboxPorts(h.outbox.db).seatDirectory, "victim@rig"));
    h.outcome.mode = "verified";
    const tally = await h.repo.drainPendingWakeIntents();
    expect(h.calls).toHaveLength(0); // never sent as a real wake
    expect(tally.failed).toBe(1);
    expect(must(h.outbox.getById("wake-intent-ghost")).deliveryState).toBe("failed");
    await new Promise<void>((resolve) => setImmediate(resolve));
    h.db.close();
  });
});

// Re-seal BLOCKING 1 (guard): an abandoned `sending` claim (a crash after claim,
// before finalize — same persisted state whether the send landed or not) must
// reconcile to `indeterminate` at the recovery boundary, WITHOUT re-sending.
describe("W1 re-seal BLOCKING 1 — abandoned `sending` claims reconcile to indeterminate", () => {
  it("a claimed intent left `sending` by a crash becomes `indeterminate` on recovery, never re-sent", async () => {
    const g = makeHarness({ deferTransport: true });
    const source = await g.repo.create({ nudge: false, sourceSession: "planner@rig", destinationSession: "driver@rig", body: "x" });
    const { created } = await g.repo.handoff({
      qitemId: source.qitemId, fromSession: "driver@rig", toSession: "reviewer@rig", body: "y",
    });
    const intentId = `wake-intent-${created.qitemId}`;
    // Simulate the crash window: claim (pending->sending), then die before finalize.
    g.outbox.claimForDelivery(intentId);
    expect(must(g.outbox.getById(intentId)).deliveryState).toBe("sending");

    // Reopen: a fresh repo on the SAME db runs the startup recovery sweep.
    const reopened = composeQueueRepository(g.db, new EventBus(new SqliteRigEventLog(g.db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    reopened.attachOutbox(g.outbox, testOutboxPorts(g.db).seatDirectory);
    reopened.attachTransport(g.transport);
    g.outcome.mode = "verified";
    const reconciled = reopened.reconcileAbandonedWakeIntents();
    const tally = await reopened.drainPendingWakeIntents();

    expect(reconciled).toBe(1);
    expect(g.calls).toHaveLength(0); // NEVER re-sent
    expect(tally.delivered).toBe(0); // reconciled to indeterminate ⇒ nothing pending to deliver
    expect(must(g.outbox.getById(intentId)).deliveryState).toBe("indeterminate");
    g.db.close();
  });
});

// The executable drain selector is EXACT-CASE, so a `WAKE-INTENT-…` variant is never
// selected/executed. NOTE: the public /outbox/record route no longer rejects reserved-prefix
// ids (the W4-era MF5 route guard was unbuilt — founder ruling: its justification required an
// adversary inside this trust domain, where the only caller is the daemon's own localhost
// client). That makes this selector pin MORE load-bearing, not less: it is now the only thing
// keeping a recorded case-variant id out of the executable drain.
describe("W1 — the executable drain selector is exact-case", () => {
  it("a WAKE-INTENT- case variant is NOT selected by the drain (never executed)", async () => {
    const h = makeHarness();
    const q = await h.repo.create({ nudge: false, sourceSession: "driver@rig", destinationSession: "reviewer@rig", body: "z" });
    h.calls.length = 0; // ignore the create-time nudge; count only drain sends
    const variantId = `WAKE-INTENT-${q.qitemId}`; // uppercase variant, real target qitem
    h.outbox.record({ messageClass: "content", outboxId: variantId, senderSession: "attacker@rig", destinationSession: "victim@rig", body: "variant", auditPointer: q.qitemId }, targetNodeAtAdmission(testOutboxPorts(h.outbox.db).seatDirectory, "victim@rig"));
    h.outcome.mode = "verified";
    const tally = await h.repo.drainPendingWakeIntents();
    expect(h.calls).toHaveLength(0); // the variant was never selected/sent
    expect(tally.delivered).toBe(0);
    expect(must(h.outbox.getById(variantId)).deliveryState).toBe("pending"); // untouched
    h.db.close();
  });
});

// Re-seal #3 (guard): a REAL file-backed close/reopen crash boundary. The earlier
// BLOCKING 1 test reused one still-open in-memory Database, so it did not actually
// cross a restart. This one persists to disk, CLOSES the connection (the crash),
// then reopens the SAME file with FRESH objects (a new process) before recovering.
// The before-send and after-send/before-finalize windows share the same persisted
// `sending` state, so one equivalence pin suffices.
describe("W1 re-seal #3 — real file-backed close/reopen crash boundary", () => {
  it("a claimed `sending` intent survives a db CLOSE/REOPEN and reconciles to indeterminate, never re-sent", async () => {
    const dbPath = join(tmpdir(), `w1-reopen-${String(Date.now())}-${String(process.pid)}.sqlite`);
    try {
      // --- process 1: real handoff, claim the intent, then CRASH (close the db) ---
      const db1 = createDb(dbPath);
      migrate(db1, ALL_MIGRATIONS);
      const outbox1 = new OutboxHandler(db1);
      const repo1 = composeQueueRepository(db1, new EventBus(new SqliteRigEventLog(db1)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
      repo1.attachOutbox(outbox1, testOutboxPorts(db1).seatDirectory); // no transport ⇒ immediate deliver skipped ⇒ intent pending
      const source = await repo1.create({ sourceSession: "planner@rig", destinationSession: "driver@rig", body: "x", nudge: false });
      const { created } = await repo1.handoff({ qitemId: source.qitemId, fromSession: "driver@rig", toSession: "reviewer@rig", body: "y" });
      const intentId = `wake-intent-${created.qitemId}`;
      outbox1.claimForDelivery(intentId); // claim, then die before finalize
      expect(must(outbox1.getById(intentId)).deliveryState).toBe("sending");
      db1.close(); // the crash: connection gone; row persisted on disk as `sending`

      // --- process 2: reopen the SAME db file with FRESH objects, then recover ---
      const db2 = createDb(dbPath);
      const outbox2 = new OutboxHandler(db2);
      const { transport, calls } = makeMockTransport();
      const repo2 = composeQueueRepository(db2, new EventBus(new SqliteRigEventLog(db2)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
      repo2.attachOutbox(outbox2, testOutboxPorts(db2).seatDirectory);
      repo2.attachTransport(transport);
      expect(must(outbox2.getById(intentId)).deliveryState).toBe("sending"); // survived the reopen

      const reconciled = repo2.reconcileAbandonedWakeIntents();
      const tally = await repo2.drainPendingWakeIntents();

      expect(reconciled).toBe(1);
      expect(must(outbox2.getById(intentId)).deliveryState).toBe("indeterminate");
      expect(calls).toHaveLength(0); // NEVER re-sent across the restart
      expect(tally).toEqual({ delivered: 0, indeterminate: 0, failed: 0, retained: 0 }); // no re-drive
      db2.close();
    } finally {
      for (const suffix of ["", "-journal", "-wal", "-shm"]) {
        try { rmSync(`${dbPath}${suffix}`, { force: true }); } catch { /* best effort */ }
      }
    }
  });
});


describe("ordinary create wake durability", () => {
  it("does not retain a wake for a different node resolved after admission", async () => {
    const h = makeHarness();
    h.db.exec("INSERT INTO rigs(id, name) VALUES ('r', 'rig'); INSERT INTO nodes(id, rig_id, logical_id) VALUES ('a', 'r', 'reviewer'), ('b', 'r', 'other')");
    h.repo.attachTransport({ retentionTarget: () => ({ nodeId: mintNodeId("b"), session: "reviewer@rig", occupant: null, pane: null }), send: (...args) => h.transport.send(...args) });
    const item = await h.repo.create({ sourceSession: "lead@rig", destinationSession: "reviewer@rig", body: "work" });
    expect(item.lastNudgeResult).toContain("destination node changed");
    expect(h.db.prepare("SELECT count(*) AS n FROM outbox_entries").get()).toEqual({ n: 0 });
    expect(h.calls).toEqual([]);
    h.db.close();
  });
  it("keeps the item and records an ambiguous-seat refusal without staging a wake", async () => {
    const h = makeHarness();
    h.db.exec("INSERT INTO rigs(id, name) VALUES ('r', 'rig'); INSERT INTO nodes(id, rig_id, logical_id) VALUES ('a', 'r', 'a'), ('b', 'r', 'b'); INSERT INTO bindings(id, node_id, tmux_session) VALUES ('ba', 'a', 'reviewer@rig'), ('bb', 'b', 'reviewer@rig')");
    const item = await h.repo.create({ sourceSession: "lead@rig", destinationSession: "reviewer@rig", body: "work" });
    expect(item.state).toBe("pending");
    expect(item.lastNudgeResult).toContain("does not resolve to one seat node");
    expect(h.db.prepare("SELECT 1 FROM outbox_entries WHERE audit_pointer = ?").get(item.qitemId)).toBeUndefined();
    const lastNote = h.db.prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id DESC LIMIT 1").get(item.qitemId) as { transition_note: string } | undefined;
    expect(lastNote?.transition_note).toContain("seat_identity_ambiguous");
    expect(h.calls).toEqual([]);
    h.db.close();
  });
  it("preserves the task and reports an unretained wake, rolling back partial intent staging", async () => {
    const h = makeHarness();
    try {
      const record = h.outbox.record.bind(h.outbox);
      vi.spyOn(h.outbox, "record").mockImplementationOnce((input, target) => { record(input, target); throw new Error("create intent fault"); });
      const row = await h.repo.create({ sourceSession: "writer@rig", destinationSession: "reader@rig", body: "work" });
      expect(row).toMatchObject({ body: "work", lastNudgeResult: "failed:wake not retained: create intent fault" });
      expect(h.db.prepare("SELECT * FROM queue_items").all()).toHaveLength(1);
      expect(h.db.prepare("SELECT * FROM queue_transitions").all()).toHaveLength(1);
      expect(h.db.prepare("SELECT * FROM events").all()).toHaveLength(1);
      expect(h.outbox.listForSender("writer@rig")).toEqual([]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(h.calls).toEqual([]);
    } finally { h.db.close(); }
  });

  it("no-nudge create commits without an intent or send", async () => {
    const h = makeHarness();
    try {
      const row = await h.repo.create({ sourceSession: "writer@rig", destinationSession: "reader@rig", body: "work", nudge: false });
      expect(h.repo.getById(row.qitemId)?.body).toBe("work");
      expect(h.outbox.listForSender("writer@rig")).toEqual([]);
      expect(h.calls).toEqual([]);
    } finally { h.db.close(); }
  });

  it("a pending create wake survives file close/reopen and drains once", async () => {
    const dbPath = join(tmpdir(), `create-wake-reopen-${String(Date.now())}-${String(process.pid)}.sqlite`);
    let db: ReturnType<typeof createDb> | undefined;
    try {
      db = createDb(dbPath);
      migrate(db, ALL_MIGRATIONS);
      const outbox = new OutboxHandler(db);
      const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
      repo.attachOutbox(outbox, testOutboxPorts(db).seatDirectory); // no transport: retain pending work for startup
      const row = await repo.create({ sourceSession: "writer@rig", destinationSession: "reader@rig", body: "retained work" });
      expect(outbox.getById(`wake-intent-${row.qitemId}`)?.deliveryState).toBe("pending");
      db.close(); db = undefined;
      db = createDb(dbPath);
      const reopened = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
      const { transport, calls } = makeMockTransport();
      reopened.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
      reopened.attachTransport(transport);
      expect(reopened.getById(row.qitemId)?.body).toBe("retained work");
      expect(reopened.reconcileAbandonedWakeIntents()).toBe(0);
      expect((await reopened.drainPendingWakeIntents()).delivered).toBe(1);
      expect((await reopened.drainPendingWakeIntents()).delivered).toBe(0);
      expect(calls).toHaveLength(1);
    } finally {
      db?.close();
      for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
    }
  });
});

it.each(["handoff", "handoffAndComplete"] as const)("%s rolls back when its successor has an ambiguous seat", async (method) => {
  const h = makeHarness();
  h.db.exec("INSERT INTO rigs(id, name) VALUES ('r', 'rig'); INSERT INTO nodes(id, rig_id, logical_id) VALUES ('a', 'r', 'a'), ('b', 'r', 'b'); INSERT INTO bindings(id, node_id, tmux_session) VALUES ('ba', 'a', 'reviewer@rig'), ('bb', 'b', 'reviewer@rig')");
  const source = await h.repo.create({ nudge: false, sourceSession: "lead@rig", destinationSession: "driver@rig", body: "work" });
  await expect(h.repo[method]({ qitemId: source.qitemId, fromSession: "driver@rig", toSession: "reviewer@rig", body: "next" })).rejects.toMatchObject({ code: "seat_identity_ambiguous" });
  expect(h.repo.getById(source.qitemId)).toMatchObject({ state: "pending" });
  expect(h.db.prepare("SELECT count(*) AS n FROM queue_items").get()).toEqual({ n: 1 });
  expect(h.db.prepare("SELECT count(*) AS n FROM outbox_entries").get()).toEqual({ n: 0 });
  expect(h.calls).toEqual([]);
  h.db.close();
});

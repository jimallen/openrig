import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
// workspaces-d8uw2 (43k2 G17): messaging and queue aggregate invariants enforced in domain authorities.
// Pins:
// - F501: admitSteeredWake enforced inside QueueRepository.create / createWithinTransaction / handoff / handoffAndComplete / stageWakeIntent.
// - F502: admitReplaceKeySender enforced inside SessionTransport.send / replaceKeyRefusal (including blank/"unknown" senders).
// - F513: held-message node ownership enforced inside decideHeldRetirement & atomic CAS OutboxCustody.retire (not route-only).
import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepositoryError } from "../src/domain/queue-repository.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { OutboxHandlerError } from "../src/domain/outbox-handler.js";
import { decideHeldRetirement } from "../src/domain/held-message-retirement.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { PumpHandOff } from "../src/domain/seat-messaging/hand-off.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { replaceKeyOf } from "../src/domain/seat-messaging/replace-key.js";
import type { LastHop, SeatGate } from "../src/domain/seat-messaging/ports.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { seatRoutes } from "../src/routes/seat.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { tmuxStub } from "./helpers/tmux-stub.js";
import { setContextValue } from "./helpers/context.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

async function expectQueueInvalidSteer(fn: () => unknown): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(QueueRepositoryError);
  expect((caught as QueueRepositoryError).code).toBe("invalid_steer");
}

describe("workspaces-d8uw2 F501: QueueRepository enforces admitSteeredWake on every direct entry point", () => {
  function setupQueue() {
    const db = createDb();
    cleanups.push(() => db.close());
    migrate(db, ALL_MIGRATIONS);
    const bus = new EventBus(new SqliteRigEventLog(db));
    const repo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    repo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    repo.attachTransport({ send: vi.fn(() => Promise.resolve({ ok: true, verified: true })) });
    return { db, repo };
  }

  it("refuses { steer: true, nudge: false } and non-boolean steer in create() and createWithinTransaction() with zero rows written", async () => {
    const { db, repo } = setupQueue();
    const countItems = () => (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;

    await expectQueueInvalidSteer(() =>
      repo.create({
        sourceSession: "lead@rig",
        destinationSession: "dev@rig",
        summary: "steered without wake",
        body: "body",
        steer: true,
        nudge: false,
      }),
    );
    const badSteerStr = JSON.parse('{"steer":"yes"}') as { steer: boolean };
    await expectQueueInvalidSteer(() =>
      repo.create({
        sourceSession: "lead@rig",
        destinationSession: "dev@rig",
        summary: "bad steer type",
        body: "body",
        steer: badSteerStr.steer,
      }),
    );
    await expectQueueInvalidSteer(() => { db.transaction(() => {
        repo.createWithinTransaction({
          sourceSession: "lead@rig",
          destinationSession: "dev@rig",
          summary: "steered in tx without wake",
          body: "body",
          steer: true,
          nudge: false,
        });
      })(); },
    );
    expect(countItems()).toBe(0);
  });

  it("refuses { steer: true, nudge: false } and non-boolean steer in handoff(), handoffAndComplete(), and stageWakeIntent() without mutating source", async () => {
    const { db, repo } = setupQueue();
    const source = await repo.create({
      sourceSession: "lead@rig",
      destinationSession: "worker@rig",
      summary: "source item",
      body: "body",
      nudge: false,
    });

    await expectQueueInvalidSteer(() =>
      repo.handoff({
        qitemId: source.qitemId,
        fromSession: "worker@rig",
        toSession: "reviewer@rig",
        summary: "handoff steered without wake",
        body: "body",
        steer: true,
        nudge: false,
      }),
    );
    const badSteerNum = JSON.parse('{"steer":1}') as { steer: boolean };
    await expectQueueInvalidSteer(() =>
      repo.handoff({
        qitemId: source.qitemId,
        fromSession: "worker@rig",
        toSession: "reviewer@rig",
        summary: "handoff bad steer type",
        body: "body",
        steer: badSteerNum.steer,
      }),
    );
    await expectQueueInvalidSteer(() =>
      repo.handoffAndComplete({
        qitemId: source.qitemId,
        fromSession: "worker@rig",
        toSession: "reviewer@rig",
        summary: "handoff-and-complete steered without wake",
        body: "body",
        steer: true,
        nudge: false,
      }),
    );
    // Entry-point admission runs BEFORE source lookup / outbox staging (kills M03/M04 if only stageWakeIntent checks).
    await expectQueueInvalidSteer(() =>
      repo.handoff({
        qitemId: mintQitemId("qitem-does-not-exist"),
        fromSession: "worker@rig",
        toSession: "reviewer@rig",
        summary: "missing source steered without wake",
        body: "body",
        steer: true,
        nudge: false,
      }),
    );
    await expectQueueInvalidSteer(() =>
      repo.handoffAndComplete({
        qitemId: mintQitemId("qitem-does-not-exist"),
        fromSession: "worker@rig",
        toSession: "reviewer@rig",
        summary: "missing source handoff-and-complete steered without wake",
        body: "body",
        steer: true,
        nudge: false,
      }),
    );
    await expectQueueInvalidSteer(() => { repo.stageWakeIntent(source.qitemId, "worker@rig", "reviewer@rig", null, false, true); },
    );
    const badSteerWake = JSON.parse('{"steer":"yes"}') as { steer: boolean };
    await expectQueueInvalidSteer(() => { repo.stageWakeIntent(source.qitemId, "worker@rig", "reviewer@rig", null, true, badSteerWake.steer); },
    );

    // Source item stayed pending and zero successor rows were created.
    expect(repo.getById(source.qitemId)?.state).toBe("pending");
    const count = (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
    expect(count).toBe(1);
  });
});

describe("workspaces-d8uw2 F502: SessionTransport enforces admitReplaceKeySender on direct send()", () => {
  function setupTransport() {
    const db = createDb();
    cleanups.push(() => db.close());
    migrate(db, ALL_MIGRATIONS);
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const rig = rigRepo.createRig("hr");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev"), { role: "worker", runtime: "claude-code" });
    const seat = "dev@hr";
    forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(node.id, mintSessionName(seat)).id, "running");
    seedSeatBinding(sessionRegistry, node.id, { attachmentType: "tmux", tmuxSession: seat, tmuxPane: "%1" });
    const gate: SeatGate = { version: 1, lookup: () => Promise.resolve({ kind: "not_seen" }) };
    const hop: LastHop = { attempt: () => Promise.resolve({ kind: "sent" }) };
    const ports = { gateFor: () => gate, hopFor: () => hop };
    const store = new MessageStore(db);
    const pump = new MessagePump({
      store,
      ports,
      directory: new DbSeatDirectory(db, new SqliteSessionRecords(db)),
      held: { status: () => "held" },
      senders: { returnToSender: () => Promise.resolve({ kind: "returned", qitemId: mintQitemId("q") }) },
      clock: systemClock,
      sleep: nodeSleep,
      timers: nodeTimerPort,
    });
    const tmuxAdapter = tmuxStub({
      hasSession: () => Promise.resolve(true),
      probeSession: () => Promise.resolve({ state: "present" as const }),
      capturePaneContent: () => Promise.resolve("idle\n❯ "),
      listSessions: () => Promise.resolve([]),
      listWindows: () => Promise.resolve([]),
      listPanes: () => Promise.resolve([]),
      getPanePid: () => Promise.resolve(null),
      getPaneCommand: () => Promise.resolve(null),
    });
    tmuxAdapter.messageHandOff = new PumpHandOff(store, pump, ports);
    const activityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()),
      sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)),
      eventBus,
    });
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,
      seatHistory: testSeatHistory(db),
      seatInventoryFacts: testSeatInventoryFacts(db),
      seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      outboxPorts: testOutboxPorts(db),
      host: fixedHostEnvironment(),
      rigRepo,
      sessionRecords: sessionRegistry.sessionRecords,
      agentActivityStore: activityStore,
      eventBus,
      tmuxAdapter,
      sleep: () => Promise.resolve(undefined),
    });
    return { db, transport, seat };
  }

  it("refuses direct SessionTransport.send with replaceKey when actorSession is absent, null, blank, or 'unknown', and admits a signed sender", async () => {
    const { db, transport, seat } = setupTransport();
    const key = replaceKeyOf("build-status");

    for (const badSender of [undefined, null, "", "   ", "unknown", "UNKNOWN"] as const) {
      const res = await transport.send(seat, "status update", {
        replaceKey: key,
        ...(badSender !== undefined ? { actorSession: badSender } : {}),
      });
      expect(res.ok, `sender=${String(badSender)}`).toBe(false);
      expect(res.sent, `sender=${String(badSender)}`).toBe(false);
      expect(res.reason, `sender=${String(badSender)}`).toBe("replace_key_needs_sender");
    }
    const rowsBefore = (db.prepare("SELECT COUNT(*) AS n FROM outbox_entries").get() as { n: number }).n;
    expect(rowsBefore).toBe(0);

    // Control: a signed sender with replaceKey succeeds.
    const okRes = await transport.send(seat, "status update", { replaceKey: key, actorSession: "lead@hr" });
    expect(okRes.ok).toBe(true);
    const rowsAfter = (db.prepare("SELECT COUNT(*) AS n FROM outbox_entries").get() as { n: number }).n;
    expect(rowsAfter).toBe(1);
  });
});

describe("workspaces-d8uw2 F513: held-message node ownership enforced in domain + atomic CAS adapter", () => {
  it("decideHeldRetirement enforces node ownership before state, preserves unreadable-any-node release, and fails closed", () => {
    const n1 = mintNodeId("node-1");
    const n2 = mintNodeId("node-2");

    // Wrong node refused BEFORE state check (even for non-retained rows).
    expect(
      decideHeldRetirement("m-1", n2, "human@rig", "clear", {
        unreadableHeld: () => false,
        bindingIsJson: () => true,
        releasedUnreadable: () => false,
        entry: () => ({ deliveryState: "delivered", guardNodeId: n1 }),
      }),
    ).toMatchObject({ kind: "refused", code: "wrong_node" });

    // Missing row -> outbox_not_found.
    expect(
      decideHeldRetirement("m-missing", n1, "human@rig", "clear", {
        unreadableHeld: () => false,
        bindingIsJson: () => true,
        releasedUnreadable: () => false,
        entry: () => null,
      }),
    ).toMatchObject({ kind: "refused", code: "outbox_not_found" });

    // Matching node + non-retained -> delivery_not_retained.
    expect(
      decideHeldRetirement("m-2", n1, "human@rig", "clear", {
        unreadableHeld: () => false,
        bindingIsJson: () => true,
        releasedUnreadable: () => false,
        entry: () => ({ deliveryState: "delivered", guardNodeId: n1 }),
      }),
    ).toMatchObject({ kind: "refused", code: "delivery_not_retained" });

    // Matching node + retained -> retire.
    expect(
      decideHeldRetirement("m-3", n1, "human@rig", "clear", {
        unreadableHeld: () => false,
        bindingIsJson: () => true,
        releasedUnreadable: () => false,
        entry: () => ({ deliveryState: "retained", guardNodeId: n1 }),
      }),
    ).toEqual({ kind: "retire", reason: "clear" });

    // Unreadable held row may be released by ANY node.
    expect(
      decideHeldRetirement("m-bad", n2, "human@rig", "clear", {
        unreadableHeld: () => true,
        bindingIsJson: () => false,
        releasedUnreadable: () => false,
        entry: () => { throw new Error("must not call entry() for unreadable held"); },
      }),
    ).toEqual({
      kind: "release_unreadable",
      reason: "clear [guard_binding was not readable JSON when retired]",
    });
  });

  it("OutboxHandler.retire enforces node ownership directly, refuses CAS drift, and allows repeat unreadable release", () => {
    const db = createDb();
    cleanups.push(() => db.close());
    migrate(db, ALL_MIGRATIONS);
    const outbox = new OutboxHandler(db);
    const n1 = mintNodeId("n1");
    const n2 = mintNodeId("n2");

    outbox.retain(
      {
        messageClass: "content",
        outboxId: "held-1",
        destinationSession: "worker@rig",
        senderSession: "lead@rig",
        body: "secret body",
      },
      { nodeId: n1, session: "worker@rig", occupant: "occ-1", pane: "%1" },
    );

    // Direct adapter call with wrong nodeId MUST throw wrong_node and keep row retained.
    let wrongErr: unknown;
    try {
      outbox.retire("held-1", n2, "human@rig", "wrong owner");
    } catch (err) {
      wrongErr = err;
    }
    expect(wrongErr).toBeInstanceOf(OutboxHandlerError);
    expect((wrongErr as OutboxHandlerError).code).toBe("wrong_node");
    expect(outbox.getById("held-1")?.deliveryState).toBe("retained");

    // CAS test: mutate guard_binding to n2 right before UPDATE; CAS WHERE must refuse and leave row untouched.
    const origPrepare = db.prepare.bind(db);
    let injected = false;
    db.prepare = (sql: string) => {
      if (!injected && sql.includes("SET delivery_state='retired'")) {
        injected = true;
        origPrepare("UPDATE outbox_entries SET guard_binding = ? WHERE outbox_id = ?").run(
          JSON.stringify({ nodeId: n2, session: "sibling@rig", occupant: "occ-2", pane: "%2" }),
          "held-1",
        );
      }
      return origPrepare(sql);
    };
    let casErr: unknown;
    try {
      outbox.retire("held-1", n1, "human@rig", "stale owner");
    } catch (err) {
      casErr = err;
    } finally {
      db.prepare = origPrepare;
    }
    expect(injected).toBe(true);
    expect(casErr).toBeInstanceOf(OutboxHandlerError);
    expect((casErr as OutboxHandlerError).code).toBe("delivery_not_retained");
    expect(outbox.getById("held-1")?.deliveryState).toBe("retained");

    // Transaction rolled back the in-tx drift, so n1 still owns held-1 and can retire it cleanly.
    const retired = outbox.retire("held-1", n1, "human@rig", "real owner");
    expect(retired.deliveryState).toBe("retired");
    // Idempotent repeat by n1 succeeds; repeat by wrong node n2 refuses wrong_node.
    expect(outbox.retire("held-1", n1, "human@rig", "repeat").deliveryState).toBe("retired");
    let wrongRepeat: unknown;
    try {
      outbox.retire("held-1", n2, "human@rig", "wrong repeat");
    } catch (err) {
      wrongRepeat = err;
    }
    expect(wrongRepeat).toBeInstanceOf(OutboxHandlerError);
    expect((wrongRepeat as OutboxHandlerError).code).toBe("wrong_node");
  });

  it("POST /api/seat/retire-held-message delegates ownership to outbox.retire (no route pre-check) and handles repeat unreadable release", async () => {
    const db = createDb();
    cleanups.push(() => db.close());
    migrate(db, ALL_MIGRATIONS);
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigRepo.createRig("rig");
    const n1 = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });
    const n2 = rigRepo.addNode(rig.id, mintLogicalId("sibling"), { runtime: "claude-code" });
    forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(n1.id, mintSessionName("worker@rig")).id, "running");
    forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(n2.id, mintSessionName("sibling@rig")).id, "running");
    seedSeatBinding(sessionRegistry, n1.id, { attachmentType: "tmux", tmuxSession: "worker@rig", tmuxPane: "%1" });
    seedSeatBinding(sessionRegistry, n2.id, { attachmentType: "tmux", tmuxSession: "sibling@rig", tmuxPane: "%2" });
    const outbox = new OutboxHandler(db);
    const guard = composeSeatDeliveryGuard(db, (t) => resolveGuardTarget(db, t));
    const tmuxAdapter = tmuxStub({});
    tmuxAdapter.deliveryGuard = guard;

    const app = new Hono();
    app.use("*", async (c, next) => {
      setContextValue(c, "tmuxAdapter", tmuxAdapter);
      setContextValue(c, "outboxHandler", outbox);
      await next();
    });
    app.route("/api/seat", seatRoutes);

    outbox.retain(
      {
        messageClass: "content",
        outboxId: "damaged-http",
        destinationSession: "worker@rig",
        senderSession: "lead@rig",
        body: "unreadable",
      },
      { nodeId: n1.id, session: "worker@rig", occupant: "o1", pane: "%1" },
    );
    db.prepare("UPDATE outbox_entries SET guard_binding = '{not json' WHERE outbox_id = 'damaged-http'").run();

    const first = await app.request("/api/seat/retire-held-message/sibling@rig/damaged-http", {
      method: "POST",
      headers: { "content-type": "application/json", "x-openrig-session": "human@rig" },
      body: JSON.stringify({ reason: "cleanup" }),
    });
    expect(first.status).toBe(200);

    // Repeat call on the already-released unreadable row MUST stay idempotent 200 (not 409 UnreadableRowError).
    const second = await app.request("/api/seat/retire-held-message/sibling@rig/damaged-http", {
      method: "POST",
      headers: { "content-type": "application/json", "x-openrig-session": "human@rig" },
      body: JSON.stringify({ reason: "cleanup repeat" }),
    });
    expect(second.status).toBe(200);

    // Structural pin: routes/seat.ts no longer pre-checks isUnreadableHeld or guardBinding.nodeId before calling outbox.retire.
    const seatRouteSrc = fs.readFileSync(new URL("../src/routes/seat.ts", import.meta.url), "utf8");
    expect(seatRouteSrc).not.toContain("isUnreadableHeld");
  });
});

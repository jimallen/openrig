import { instantOf } from "../src/domain/time-values.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { messageId, type LastHopResult } from "../src/domain/seat-messaging/ports.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { PostRestartNotifier, postRestartDeliveryId } from "../src/domain/post-restart-notifier.js";
import { SessionTransport, type SendResult } from "../src/domain/session-transport.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { gateRecordAt } from "./helpers/gate-record.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
describe("fucx real keep-open producer", () => {
  it("a refused direct row the pump never claimed can still retry directly", async () => {
    const db = createDb(); migrate(db, ALL_MIGRATIONS);
    try {
      const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
      const records = new SqliteSessionRecords(db); const sessions = new SessionRegistry(records);
      const node = rigs.addNode(rigs.createRig("qa-a").id, logicalId("worker"), { runtime: "codex" });
      const seat = sessionName("shared@qa"); const session = sessions.registerSession(node.id, seat);
      forceSessionStatus(sessions, session.id, "running"); seedSeatBinding(sessions, node.id, { tmuxSession: seat, tmuxPane: "%1" });
      const ports = testOutboxPorts(db); const id = messageId("released-direct-control");
      const tmux = new TmuxAdapter(() => Promise.resolve(""), { writeFile: () => Promise.resolve(), unlink: () => Promise.resolve(), tmpName: () => "/inert/x", bufferName: () => "inert" });
      Object.defineProperty(tmux, "messageHandOff", { value: { takes: () => false } });
      const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessions), outboxPorts: ports, host: fixedHostEnvironment(), tmuxAdapter: tmux, rigRepo: rigs, sessionRecords: records, sleep: () => Promise.resolve() });
      const direct = vi.fn().mockResolvedValueOnce({ ok: false, sessionName: seat, sent: false, reason: "seat_busy" }).mockResolvedValueOnce({ ok: true, sessionName: seat, sent: true, verified: true, path: "tmux" });
      Object.defineProperty(transport, "attempt", { value: direct });
      const opts = { deliveryId: id, actorSession: "sender@qa", keepRowOpenOnRefusal: true, forceTmux: true };
      expect(await transport.send(seat, "body", opts)).toMatchObject({ ok: false, reason: "seat_busy" });
      expect(db.prepare("SELECT coalesce(message_pump_owned, 0) AS owned FROM outbox_entries WHERE outbox_id = ?").get(id)).toMatchObject({ owned: 0 });
      expect(await transport.send(seat, "body", opts)).toMatchObject({ ok: true, sent: true });
      expect(direct).toHaveBeenCalledTimes(2);
      expect(ports.outbox.getById(id)).toMatchObject({ deliveryState: "delivered", deliveryPath: "tmux" });
    } finally { db.close(); }
  });

  it("a post-restart refusal followed by pump custody prevents its same-id direct retry", async () => {
    const db = createDb(); migrate(db, ALL_MIGRATIONS);
    try {
      const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
      const records = new SqliteSessionRecords(db); const sessions = new SessionRegistry(records);
      const rig = rigs.createRig("qa-a"); const node = rigs.addNode(rig.id, logicalId("worker"), { runtime: "codex" });
      const seat = sessionName("shared@qa"); const session = sessions.registerSession(node.id, seat);
      forceSessionStatus(sessions, session.id, "running"); seedSeatBinding(sessions, node.id, { tmuxSession: seat, tmuxPane: "%1" });
       const ports = testOutboxPorts(db); const store = new MessageStore(db);
      const id = messageId(postRestartDeliveryId(41, node.id)); const writes: string[] = [];
      let gateAvailable = false;
      const tmux = new TmuxAdapter(() => Promise.resolve(""), { writeFile: () => Promise.resolve(), unlink: () => Promise.resolve(), tmpName: () => "/inert/x", bufferName: () => "inert" });
      Object.defineProperty(tmux, "messageHandOff", { value: { takes: () => gateAvailable } });
      const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessions), outboxPorts: ports, host: fixedHostEnvironment(), tmuxAdapter: tmux, rigRepo: rigs, sessionRecords: records, sleep: () => Promise.resolve() });
      const direct = vi.fn()
        .mockResolvedValueOnce({ ok: false, sessionName: seat, sent: false, verified: false, reason: "seat_busy" })
        .mockImplementation(() => { writes.push("direct"); return Promise.resolve({ ok: true, sessionName: seat, sent: true, verified: true, path: "tmux" }); });
      Object.defineProperty(transport, "attempt", { value: direct });
      let resumeRetry!: () => void; let waiting!: () => void;
      const retryWaiting: Promise<void> = new Promise((resolve) => { waiting = resolve; });
      const waitRetry: Promise<void> = new Promise((resolve) => { resumeRetry = resolve; });
      let releaseFinal!: () => void; const finalWait: Promise<void> = new Promise((resolve) => { releaseFinal = resolve; });
      let gotSecond!: () => void; const secondSeen: Promise<void> = new Promise((resolve) => { gotSecond = resolve; });
      const results: SendResult[] = []; let sleeps = 0;
      const notifier = new PostRestartNotifier({
        enabled: () => true, sessionOf: () => ({ name: seat, startedAt: "2026-01-01T00:00:00.000Z" }), rigNameOf: () => "qa-a",
        send: async (name, text, opts) => { const result = await transport.send(name, text, opts); results.push(result); if (results.length === 2) gotSecond(); return result; },
        outbox: ports.outbox, handOff: () => null, clock: { now: () => instantOf(new Date(1_000_000)) }, firstDelayMs: 0, retryEveryMs: 1,
        sleep: () => { sleeps++; if (sleeps === 1) return Promise.resolve(); if (sleeps === 2) { waiting(); return waitRetry; } return finalWait; },
      });
      const notify = notifier.onRestoreCompleted({ seq: 41, rigId: rig.id, result: { snapshotId: "s", preRestoreSnapshotId: null, rigResult: "fully_restored", warnings: [], nodes: [{ nodeId: node.id, logicalId: logicalId("worker"), status: "resumed" }] } });
      await retryWaiting;
      expect(results[0]).toMatchObject({ ok: false, sent: false, reason: "seat_busy" });
      expect(ports.outbox.getById(id)).toMatchObject({ deliveryState: "pending", messageState: "attempting" });
      expect(db.prepare("SELECT coalesce(message_pump_owned, 0) AS owned FROM outbox_entries WHERE outbox_id = ?").get(id)).toMatchObject({ owned: 0 });
      const generation = must(ports.outbox.getById(id)).occupantGeneration ?? null;
      let finish!: (value: LastHopResult) => void; let started!: () => void;
      const began: Promise<void> = new Promise((resolve) => { started = resolve; });
      const pending: Promise<LastHopResult> = new Promise((resolve) => { finish = resolve; });
      const gate = { version: 3, lookup: () => Promise.resolve({ kind: "not_seen" as const }) };
      const pump = new MessagePump({ store, ports: { gateFor: () => gateAvailable ? gate : null, hopFor: () => ({ attempt: () => { started(); return pending.then((r) => { writes.push("pump"); return r; }); } }) }, directory: { fate: () => ({ kind: "live" as const, occupantGeneration: generation }) }, held: { status: () => "lifted" as const }, senders: { returnToSender: () => Promise.resolve({ kind: "returned" as const, qitemId: qitemId("fixture") }) }, clock: systemClock, log: () => undefined, sleep: nodeSleep, timers: nodeTimerPort });
      gateAvailable = true; const inflight = pump.tick(); await began; gateAvailable = false;
      resumeRetry(); await secondSeen;
      finish({ kind: "sent", delivery: { path: "native" } }); await inflight;
      store.recordReceived(gateRecordAt(id, "2026-01-01T00:00:00.000Z", store.nonceOf(id)), 3);
      releaseFinal(); const outcomes = await notify;
      expect(writes).toEqual(["pump"]);
      expect(outcomes).toMatchObject([{ outcome: "already_sent", attempts: 2 }]);
      expect(results[1]).toMatchObject({ ok: false, sent: false, reason: "delivery_in_flight" });
      expect(direct).toHaveBeenCalledTimes(1);
    } finally { db.close(); }
  });
});

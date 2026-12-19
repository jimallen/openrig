import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { composeMessageLedger } from "../src/adapters/sqlite-message-ledger-composition.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { parseInstant } from "../src/domain/time-values.js";
// Seat Messaging S1: the row commits before anything is written to the seat, and the id and body never change across attempts. Each
// test reads the row at the moment of the write, through a tmux fake that looks at the database: that is the order, not the end state.
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { OUTBOX_DELIVERY_STATES, daemonOutboxIdAuthority } from "../src/domain/outbox-handler.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { EventBus } from "../src/domain/event-bus.js";
import { MessageLedger } from "../src/domain/seat-messaging/message-ledger.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { SEAT_MESSAGE_ROLLBACK_SQL } from "../src/db/migrations/122_seat_message.js";
import { SEAT_MESSAGE_STATE_ROLLBACK_SQL } from "../src/db/migrations/123_seat_message_state.js";
import { transportRoutes } from "../src/routes/transport.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { gateRecordAt } from "./helpers/gate-record.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { stubOf } from "./helpers/tmux-stub.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const SEAT = "dev@rig";

interface Row { delivery_path?: string | null; delivered_at: string | null; ack_evidence: string | null; outbox_id: string; delivery_state: string; message_state: string | null; attempts: number; body: string; class: string | null; lane: number | null; message_id: string | null }

describe("a seat message's row", () => {
  let db: Database.Database;
  let outbox: OutboxHandler;
  /** Rows seen by the fake at the moment text reached it. */
  let atWrite: Row[][];
  let sendTextResult: TmuxResult;
  /** When set, the fake's key input (Enter) throws it. */
  let sendKeysError: Error | null;
  const rows = () => db.prepare("SELECT * FROM outbox_entries ORDER BY rowid").all() as Row[];

  function transport(ports = testOutboxPorts(db)): SessionTransport {
    const tmux = stubOf<TmuxAdapter>({
      hasSession: () => Promise.resolve(true),
      probeSession: () => Promise.resolve({ state: "present" }),
      capturePaneContent: () => Promise.resolve("idle\n❯ "),
      getPaneCommand: () => Promise.resolve("bash"),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: () => { atWrite.push(rows()); return Promise.resolve(sendTextResult); },
      get submitInput() { return submitAlias(this); },
      sendKeys: () => sendKeysError ? Promise.reject(sendKeysError) : Promise.resolve({ ok: true }),
    });
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigRepo.createRig("rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev"), { role: "worker", runtime: "terminal" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(SEAT));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: SEAT, tmuxPane: "%1" });
    return new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: ports, host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
  }

  beforeEach(() => {
    db = createDb(); migrate(db, ALL_MIGRATIONS); outbox = new OutboxHandler(db); atWrite = []; sendTextResult = { ok: true }; sendKeysError = null;
    new EventBus(new SqliteRigEventLog(db));
  });
  afterEach(() => db.close());

  describe("invariant 1: the row commits before the write", () => {
    it("is already there, attempting, when the text reaches the seat", async () => {
      await transport().send(SEAT, "hello", { actorSession: "a@rig", deliveryId: "m1" });
      expect(atWrite).toHaveLength(1);
      expect(atWrite[0]).toHaveLength(1);
      expect(must(atWrite[0])[0]).toMatchObject({ outbox_id: "m1", delivery_state: "sending", message_state: "attempting", attempts: 1, body: "hello", class: "content", lane: 2, message_id: "m1" });
      const node = db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev'").get() as { id: string };
      expect(must(atWrite[0])[0]).toMatchObject({ target_node_id: node.id, target_node_recorded: 1 });
    });

    it("a send with no id gets a minted one, and its attribution is the row's", async () => {
      await transport().send(SEAT, "hello");
      expect(must(must(atWrite[0])[0]).outbox_id).toMatch(/^seat-msg-[0-9a-f-]{36}$/);
      expect(outbox.getById(must(must(atWrite[0])[0]).outbox_id)?.senderSession).toMatch(/^shell:/);
    });

    it("an independently supplied foreign ledger factory cannot divert the row before typing", async () => {
      const foreign = createDb();
      try {
        migrate(foreign, ALL_MIGRATIONS);
        const forged = { ...testOutboxPorts(db), messageLedger: () => composeMessageLedger(foreign, new OutboxHandler(foreign)) };
        await transport(forged).send(SEAT, "hello");
        expect(atWrite).toHaveLength(1);
        expect(atWrite[0]).toHaveLength(1);
        expect((foreign.prepare("SELECT count(*) AS n FROM outbox_entries").get() as { n: number }).n).toBe(0);
      } finally { foreign.close(); }
    });

    it("a row that cannot be written refuses the send, and nothing is typed", async () => {
      const t = transport();
      vi.spyOn(MessageLedger.prototype, "accept").mockImplementationOnce(() => { throw new Error("disk full"); });
      const result = await t.send(SEAT, "hello");
      expect(result).toMatchObject({ ok: false, sent: false, reason: "message_not_recorded" });
      expect(atWrite).toHaveLength(0);
      expect(rows()).toHaveLength(0);
    });

    it("refuses a direct send when two nodes answer the destination name", async () => {
      const t = transport();
      const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
      const other = rigs.addNode(rigs.createRig("rig").id, mintLogicalId("dev"), { role: "worker", runtime: "terminal" });
      new SessionRegistry(new SqliteSessionRecords(db)).registerSession(other.id, mintSessionName(SEAT));
      const result = await t.send(SEAT, "hello", { deliveryId: "ambiguous" });
      expect(result).toMatchObject({ ok: false, sent: false, reason: "seat_identity_ambiguous" });
      expect(rows()).toEqual([]);
      expect(atWrite).toEqual([]);
    });

    it("types nothing for a submit-only Enter and leaves no row: no text, no message", async () => {
      await transport().send(SEAT, "", { submitOnly: true, expectedStagedText: "x" });
      expect(rows()).toHaveLength(0);
    });
  });

  describe("settling, unchanged in its meaning", () => {
    it("a delivered send settles delivered, and is out of the pump's hands", async () => {
      await transport().send(SEAT, "hello", { deliveryId: "m1" });
      expect(rows()[0]).toMatchObject({ delivery_state: "delivered", message_state: null, attempts: 1 });
    });

    it("a refused send settles failed; a caller that retries itself keeps it open", async () => {
      sendTextResult = { ok: false, code: "send_failed", message: "no" };
      const t = transport();
      await t.send(SEAT, "hello", { deliveryId: "m1" });
      await t.send(SEAT, "other", { deliveryId: "m2", keepRowOpenOnRefusal: true });
      expect(rows().map((r) => [r.delivery_state, r.message_state])).toEqual([["failed", null], ["pending", "attempting"]]);
    });

    it("an attempt that throws is neither delivered nor failed: bytes may have left, and the send answers that, typed (43k2.54)", async () => {
      const t = transport();
      Reflect.set(t, "attempt", () => {
        Reflect.deleteProperty(t, "attempt");
        return Promise.reject(new Error("boom"));
      });
      await expect(t.send(SEAT, "hello", { deliveryId: "m1" })).resolves.toMatchObject({ ok: false, reason: "delivery_outcome_unknown" });
      expect(rows()[0]).toMatchObject({ delivery_state: "indeterminate", message_state: null });
    });

    // 43k2.54: the transport answers a throw by the side of the write it fell on, and never throws it on to the caller.
    function settleThrows(): ReturnType<typeof testOutboxPorts> {
      const ports = testOutboxPorts(db);
      const ledgerOf = ports.outbox.messageLedger.bind(ports.outbox);
      Reflect.set(ports.outbox, "messageLedger", () => {
        const ledger = ledgerOf();
        const fail = () => { throw new Error("store gone (injected)"); };
        Reflect.set(ledger, "settleClaimed", fail);
        Reflect.set(ledger, "settle", fail);
        return ledger;
      });
      return ports;
    }

    it("a record that cannot be settled AFTER the paste landed answers delivery_outcome_unknown, never a throw", async () => {
      const t = transport(settleThrows());
      await expect(t.send(SEAT, "hello", { deliveryId: "m1" })).resolves.toMatchObject({ ok: false, reason: "delivery_outcome_unknown" });
      expect(atWrite).toHaveLength(1);
    });

    it("a record that cannot be settled after a send that wrote NOTHING keeps the send's own refusal", async () => {
      const t = transport(settleThrows());
      Reflect.set(t, "attempt", () => Promise.resolve({ ok: false, sessionName: SEAT, sent: false, reason: "session_missing", error: "no seat (injected)" }));
      await expect(t.send(SEAT, "hello", { deliveryId: "m1" })).resolves.toEqual({ ok: false, sessionName: SEAT, sent: false, reason: "session_missing", error: "no seat (injected)" });
      expect(atWrite).toHaveLength(0);
    });

    it("an unguarded direct attempt that throws once input began answers delivery_outcome_unknown, never a throw", async () => {
      const t = transport();
      sendKeysError = new Error("terminal server vanished (injected)");
      // A caller that owns its row (the native fallback) goes straight to the attempt, past the send wrapper's own answer.
      await expect(t.send(SEAT, "hello", { ownsOutboxRow: true })).resolves.toMatchObject({ ok: false, reason: "delivery_outcome_unknown" });
      expect(atWrite).toHaveLength(1);
    });
  });

  describe("invariant 2: one id, one body, across attempts", () => {
    it("a settled retry preserves the prior outcome and delivery time", async () => {
      const t = transport();
      await t.send(SEAT, "hello", { deliveryId: "settled" });
      db.prepare("UPDATE outbox_entries SET delivered_at='2000-01-01T00:00:00.000Z' WHERE outbox_id='settled'").run();
      const before = must(rows()[0]);
      sendTextResult = { ok: false, code: "send_failed", message: "no" };
      await t.send(SEAT, "hello", { deliveryId: "settled" });
      expect(rows()[0]).toMatchObject({ delivery_state: before.delivery_state, delivered_at: before.delivered_at,
        delivery_path: before.delivery_path, ack_evidence: before.ack_evidence, attempts: 1 });
    });
    it("a repeat under an id is one more attempt at the same row, which the next outcome can settle", async () => {
      const t = transport();
      sendTextResult = { ok: false, code: "send_failed", message: "no" };
      await t.send(SEAT, "hello", { deliveryId: "m1" });
      expect(rows()[0]).toMatchObject({ delivery_state: "failed", attempts: 1 });
      sendTextResult = { ok: true };
      await t.send(SEAT, "hello", { deliveryId: "m1" });
      expect(rows()).toHaveLength(1);
      expect(rows()[0]).toMatchObject({ delivery_state: "delivered", attempts: 2, message_state: null });
      expect(must(atWrite[1])[0]).toMatchObject({ delivery_state: "sending", message_state: "attempting", attempts: 2 });
    });

    it.each([
      ["a different body", "other", SEAT, "a@rig"],
      ["a different sender", "hello", SEAT, "b@rig"],
    ])("%s under an id is refused, unwritten", async (_name, text, seat, actor) => {
      const t = transport();
      await t.send(SEAT, "hello", { deliveryId: "m1", actorSession: "a@rig" });
      const result = await t.send(seat, text, { deliveryId: "m1", actorSession: actor });
      expect(result).toMatchObject({ ok: false, sent: false, reason: "delivery_identity_conflict" });
      expect(atWrite).toHaveLength(1);
      expect(rows()[0]).toMatchObject({ attempts: 1, body: "hello" });
    });

    it("a caller that rebuilds its text per attempt carries the first body (freezeBody)", async () => {
      const t = transport();
      sendTextResult = { ok: false, code: "send_failed", message: "no" };
      const seen: string[] = [];
      Reflect.set(t, "attempt", (s: string, text: string) => { seen.push(text); return Promise.resolve({ ok: false, sessionName: s, reason: "send_failed" }); });
      await t.send(SEAT, "stamped 1", { deliveryId: "m1", freezeBody: true });
      await t.send(SEAT, "stamped 2", { deliveryId: "m1", freezeBody: true });
      Reflect.deleteProperty(t, "attempt");
      expect(seen).toEqual(["stamped 1", "stamped 1"]);
    });

    it("a committed wake row is counted, and the drain keeps it: no message state", async () => {
      outbox.record({ messageClass: "content", outboxId: "wake-intent-q1", daemonIdAuthority: daemonOutboxIdAuthority("wake-intent-q1"), senderSession: "a@rig", destinationSession: SEAT, body: "wake" }, targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, SEAT));
      const deliveryCustody = outbox.claimDelivery(["wake-intent-q1"], "wake");
      expect(deliveryCustody).not.toBeNull();
      await transport().send(SEAT, "wake", { committedOutboxIds: ["wake-intent-q1"], deliveryCustody: must(deliveryCustody), actorSession: "a@rig" });
      expect(rows()[0]).toMatchObject({ delivery_state: "sending", attempts: 1, message_state: null });
    });

    it("a Command through the transport keeps no message state, and its class", async () => {
      await transport().send(SEAT, "/compact", { deliveryId: "c1", messageClass: "command", keepRowOpenOnRefusal: true });
      expect(must(atWrite[0])[0]).toMatchObject({ class: "command", message_state: null, lane: null, attempts: 1 });
    });
  });

  describe("a native attempt", () => {
    /** The inbox's own claim and release on the accepted row, with nothing written: what a failed socket write does. */
    const fallingBack = (t: SessionTransport) => {
      Object.assign(t, { nativeInbox: {
        eligibility: () => Promise.resolve().then(() => ({ ok: true, nodeId: (db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev'").get() as { id: string }).id, endpoint: {} })),
        deliver: (input: { deliveryId: string; deliveryCustody: import("../src/domain/outbox-handler.js").DeliveryCustody }) => {
          outbox.claimNative(input.deliveryId, "ab".repeat(8), new Date().toISOString(), null, input.deliveryCustody);
          outbox.releaseNativeClaim(input.deliveryId, false);
          return Promise.resolve({ kind: "fallback", reason: "socket_write_failed", outboxIds: [], acked: false });
        },
      } });
      return t;
    };

    it("that wrote nothing leaves the row open for the tmux attempt, never in a claim nobody owns", async () => {
      await fallingBack(transport()).send(SEAT, "hello", { deliveryId: "m1", actorSession: "a@rig" });
      expect(must(atWrite[0])[0]).toMatchObject({ delivery_state: "sending", message_state: "attempting" });
      expect(rows()[0]).toMatchObject({ delivery_state: "delivered", message_state: null });
    });

    it("that wrote hands the row to the native sweep, out of the pump's hands", async () => {
      const t = transport();
      Object.assign(t, { nativeInbox: {
        eligibility: () => Promise.resolve().then(() => ({ ok: true, nodeId: (db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev'").get() as { id: string }).id, endpoint: {} })),
        deliver: (input: { deliveryId: string; deliveryCustody: import("../src/domain/outbox-handler.js").DeliveryCustody }) => { outbox.claimNative(input.deliveryId, "ab".repeat(8), new Date().toISOString(), null, input.deliveryCustody); outbox.completeNativeWrite(input.deliveryId); return Promise.resolve({ kind: "written", write: "all", outboxIds: [input.deliveryId], acked: false }); },
      } });
      await t.send(SEAT, "hello", { deliveryId: "m1", actorSession: "a@rig" });
      expect(rows()[0]).toMatchObject({ delivery_state: "sending", message_state: null, delivery_path: "native" });
    });
  });

  it("a Command the daemon died on before its first attempt is still not the pump's", () => {
    composeMessageLedger(db, new OutboxHandler(db)).accept({ id: "seat-msg-compaction-a-compact", seat: SEAT, body: "/compact", sender: "daemon@kernel", identityProvenance: "transport:v1", messageClass: "command" }, targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, SEAT));
    expect(rows()[0]).toMatchObject({ class: "command", message_state: null, attempts: 0 });
  });

  it("a message the daemon died on before its first attempt reads accepted, 0 attempts: it certainly never went out", () => {
    composeMessageLedger(db, new OutboxHandler(db)).accept({ messageClass: "content", id: "m1", seat: SEAT, body: "x", sender: "a@rig", identityProvenance: "transport:v1" }, targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, SEAT));
    expect(rows()[0]).toMatchObject({ message_state: "accepted", attempts: 0, delivery_state: "pending" });
  });

  describe("the route", () => {
    function app(t: SessionTransport) {
      const hono: Hono<{ Variables: { sessionTransport: SessionTransport; outboxHandler: OutboxHandler } }> = new Hono();
      hono.use("*", async (c, next) => { c.set("sessionTransport", t); c.set("outboxHandler", outbox); await next(); });
      hono.route("/", transportRoutes());
      return hono;
    }
    const post = (hono: ReturnType<typeof app>, path: string, body: unknown) => hono.request(path, { method: "POST", headers: { "content-type": "application/json", "x-openrig-session": "a@rig" }, body: JSON.stringify(body) });

    it.each(["wake-intent-x", "guard-nudge-x", "seat-msg-x"])("refuses a caller's id under a daemon prefix (%s): a pending `wake-intent-` row would be executed at boot", async (id) => {
      const hono = app(transport());
      for (const path of ["/send", "/broadcast"]) {
        const res = await post(hono, path, { session: SEAT, rig: "rig", text: "hi", deliveryId: id });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ reason: "invalid_delivery_id" });
      }
      expect(rows()).toHaveLength(0);
    });

    it("refuses an id a native marker could not carry", async () => {
      expect((await post(app(transport()), "/send", { session: SEAT, text: "hi", deliveryId: "has space" })).status).toBe(400);
    });

    it("a repeat of a delivered id is unconfirmed without a second write; a different text is 409", async () => {
      const hono = app(transport());
      const first = await post(hono, "/send", { session: SEAT, text: "hi", deliveryId: "job-1" });
      expect(await first.json()).toMatchObject({ messageId: "job-1", ok: true });
      const retry = await post(hono, "/send", { session: SEAT, text: "hi", deliveryId: "job-1" });
      expect(retry.status).toBe(202);
      expect(await retry.json()).toMatchObject({ ok: false, reason: "delivery_outcome_unknown" });
      expect(rows()).toHaveLength(1);
      expect(must(rows()[0]).attempts).toBe(1);
      expect(atWrite).toHaveLength(1);
      expect((await post(hono, "/send", { session: SEAT, text: "changed", deliveryId: "job-1" })).status).toBe(409);
    });

    // workspaces-d7l: the seat is put into the alphabet a gate marker carries (`markableIdPart`): `dev@rig` is `dev_40rig`.
    it("a fan-out uses `<id>:<seat>` and does not resend a delivered id", async () => {
      const hono = app(transport());
      const body = { sessions: [SEAT], text: "hi", deliveryId: "fan-1", envelopeSender: "x" };
      await post(hono, "/broadcast", body);
      const retry = await post(hono, "/broadcast", body);
      expect(await retry.json()).toMatchObject({ results: [expect.objectContaining({ ok: false, reason: "delivery_outcome_unknown" })] });
      expect(rows().map((r) => [r.outbox_id, r.attempts])).toEqual([["fan-1:dev_40rig", 1]]);
      expect(atWrite).toHaveLength(1);
      expect(must(rows()[0]).body).not.toContain("Sent:");
    });
  });

  describe("rollback (design-delivery-s4, section 3)", () => {
    it("every delivery_state an S1 row holds is in the vocabulary 771a08e5 can read", async () => {
      const t = transport();
      await t.send(SEAT, "a", { deliveryId: "m1" });
      sendTextResult = { ok: false, code: "send_failed", message: "no" };
      await t.send(SEAT, "b", { deliveryId: "m2" });
      await t.send(SEAT, "c", { deliveryId: "m3", keepRowOpenOnRefusal: true });
      const live = ["pending", "sending", "delivered", "failed", "indeterminate", "retained", "retired"];
      expect([...OUTBOX_DELIVERY_STATES]).toEqual(live);
      for (const row of rows()) expect(live).toContain(row.delivery_state);
    });

    it("B4a closes every open row by what it is, keeps wake rows pending, and leaves none for the pump", () => {
      const open = (id: string, attempts: number, cls: string) => {
        outbox.record({ outboxId: id, daemonIdAuthority: daemonOutboxIdAuthority(id), senderSession: "a@rig", destinationSession: SEAT, body: id, messageState: attempts ? "attempting" : "accepted", messageClass: cls as "content" }, targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, SEAT));
        db.prepare("UPDATE outbox_entries SET attempts = ? WHERE outbox_id = ?").run(attempts, id);
      };
      open("c-tried", 1, "content"); open("c-new", 0, "content"); open("l", 1, "lifecycle"); open("wake-intent-w", 1, "nudge");
      db.exec(`BEGIN; ${SEAT_MESSAGE_STATE_ROLLBACK_SQL} ${SEAT_MESSAGE_ROLLBACK_SQL} COMMIT;`);
      const state = (id: string) => db.prepare("SELECT delivery_state AS d, ack_evidence AS e, message_state AS m FROM outbox_entries WHERE outbox_id = ?").get(id);
      expect(state("c-tried")).toEqual({ d: "indeterminate", e: "crash_reconciled", m: null });
      expect(state("c-new")).toEqual({ d: "failed", e: "send_failed", m: null });
      expect(state("l")).toEqual({ d: "failed", e: "superseded", m: null });
      expect(state("wake-intent-w")).toEqual({ d: "pending", e: null, m: null });
    });

    it("a held row the pump took goes back to the guard, so the old build holds it and the second forward can judge it again", () => {
      const store = new MessageStore(db);
      outbox.retain({ messageClass: "content", outboxId: "h", senderSession: "lead@rig", destinationSession: SEAT, body: "held" }, { nodeId: mintNodeId("n"), session: SEAT, occupant: "g1", pane: null });
      expect(store.adoptHeld(messageId("h"), parseInstant("1970-01-01T00:00:00.000Z"), "g1")).toBe(true);
      store.claimAttempts([must(store.headOf(SEAT))], 5_000);
      store.recordSocketWrite(messageId("h"), 1);
      db.exec(`BEGIN; ${SEAT_MESSAGE_STATE_ROLLBACK_SQL} ${SEAT_MESSAGE_ROLLBACK_SQL} COMMIT;`);
      expect(outbox.heldForNode(mintNodeId("n")).items.map((e) => e.outboxId)).toEqual(["h"]);  // what the old build lists
      expect(db.prepare("SELECT message_state, message_hold_released_at, message_previous_occupant, next_attempt_at, message_socket_written_ms, delivery_state FROM outbox_entries WHERE outbox_id = 'h'").get())
        .toEqual({ message_state: null, message_hold_released_at: null, message_previous_occupant: null, next_attempt_at: null, message_socket_written_ms: null, delivery_state: "retained" });
      expect(store.listHeld().map((r) => r.id)).toEqual(["h"]);  // at the second forward the pump sees it again
      expect(store.headOf(SEAT)).toBeNull();
    });

    it("an open row's schedule and pause do not outlive the rollback; a closed row's record does", () => {
      const store = new MessageStore(db);
      store.accept({ messageClass: "content", id: messageId("o"), seat: SEAT, sender: "lead@rig", body: "x" }, targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, SEAT));
      store.claimAttempts([must(store.headOf(SEAT))], 5_000);
      store.recordHopPause(messageId("o"), "busy", 9_000);
      store.accept({ messageClass: "content", id: messageId("r"), seat: SEAT, sender: "lead@rig", body: "y" }, targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, SEAT));
      store.recordReceived(gateRecordAt(messageId("r"), "1970-01-01T00:00:00.000Z"), 1);
      db.exec(`BEGIN; ${SEAT_MESSAGE_STATE_ROLLBACK_SQL} ${SEAT_MESSAGE_ROLLBACK_SQL} COMMIT;`);
      const row = (id: string) => db.prepare("SELECT message_state AS m, message_pause_reason AS p, next_attempt_at AS n, gate_recorded_at AS g FROM outbox_entries WHERE outbox_id = ?").get(id);
      expect(row("o")).toEqual({ m: null, p: null, n: null, g: null });
      expect(row("r")).toEqual({ m: "received", p: null, n: null, g: "1970-01-01T00:00:00.000Z" });
    });
  });
});

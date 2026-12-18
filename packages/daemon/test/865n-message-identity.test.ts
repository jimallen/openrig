import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-865n (nzmp F009): the Message aggregate's idempotency rule, written once in seat-messaging/message-identity.ts and asked
// by every entry path. The rule's rows run against the pure predicate; the entry rows run each path with the same offending field, so
// one difference gets one answer everywhere.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { EventBus } from "../src/domain/event-bus.js";
import { queueRoutes } from "../src/routes/queue.js";
import { decideMessageAcceptance, type AcceptInput, type PriorAcceptedMessage } from "../src/domain/seat-messaging/message-ledger.js";
import {
  isSameMessage, storedIdentityOf, type ClaimedMessageIdentity, type StoredMessageIdentity,
} from "../src/domain/seat-messaging/message-identity.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { farSeatName } from "../src/domain/seat-messaging/far-seat.js";
import { formatNonSeatSender } from "../src/domain/seat-messaging/non-seat-sender.js";
import { must } from "./helpers/must.js";

const stored = (over: Partial<StoredMessageIdentity> = {}): StoredMessageIdentity => ({
  sender: "lead@rig", destination: "dev@rig", body: "the text", messageClass: "content", targetNodeId: null,
  farRequestedSeat: null, farBindingMode: null, guardBinding: null, ...over,
});
const claimed = (over: Partial<ClaimedMessageIdentity> = {}): ClaimedMessageIdentity => ({
  sender: "lead@rig", destination: { kind: "seat", seat: "dev@rig" }, body: "the text", messageClass: "content", ...over,
});

describe("isSameMessage: the one rule (workspaces-865n)", () => {
  it("control: the same sender, destination, body and class is the same message", () => {
    expect(isSameMessage(stored(), claimed())).toBe(true);
  });

  it.each([
    ["another sender", claimed({ sender: "qa@rig" })],
    ["another class", claimed({ messageClass: "nudge" })],
    ["another body", claimed({ body: "other text" })],
    ["another seat", claimed({ destination: { kind: "seat", seat: "qa@rig" } })],
  ])("%s is a different message", (_what, offered) => {
    expect(isSameMessage(stored(), offered)).toBe(false);
  });

  it("two non-seat senders match, as senderMatchesPrior says; a seat sender never matches a non-seat one", () => {
    const shell = formatNonSeatSender({ host: "stu", isKnownSeat: () => false });
    expect(isSameMessage(stored({ sender: "unknown" }), claimed({ sender: shell }))).toBe(true);
    expect(isSameMessage(stored({ sender: "unknown" }), claimed({ sender: "lead@rig" }))).toBe(false);
  });

  describe("frozen: one occurrence, which moveToSuccessor may carry to another seat (CoS ruling (i))", () => {
    it("skips body and destination", () => {
      expect(isSameMessage(stored({ destination: "successor@rig", body: "first text" }),
        claimed({ frozen: true, body: "rebuilt text", destination: { kind: "seat", seat: "dev@rig" } }))).toBe(true);
    });
    it("still compares the sender", () => {
      expect(isSameMessage(stored(), claimed({ frozen: true, sender: "qa@rig" }))).toBe(false);
    });
    it("still compares the class", () => {
      expect(isSameMessage(stored(), claimed({ frozen: true, messageClass: "lifecycle" }))).toBe(false);
    });
  });

  describe("constraints a path supplies", () => {
    const node = mintNodeId("n-1");
    it("an optional target node matches an unbound row or the same node, not another node", () => {
      expect(isSameMessage(stored(), claimed({ targetNode: { nodeId: node, required: false } }))).toBe(true);
      expect(isSameMessage(stored({ targetNodeId: node }), claimed({ targetNode: { nodeId: node, required: false } }))).toBe(true);
      expect(isSameMessage(stored({ targetNodeId: mintNodeId("n-2") }), claimed({ targetNode: { nodeId: node, required: false } }))).toBe(false);
      expect(isSameMessage(stored({ targetNodeId: node }), claimed({ targetNode: { nodeId: null, required: false } }))).toBe(true);
    });
    it("a required target node needs exactly that node on the row", () => {
      expect(isSameMessage(stored({ targetNodeId: node }), claimed({ targetNode: { nodeId: node, required: true } }))).toBe(true);
      expect(isSameMessage(stored(), claimed({ targetNode: { nodeId: node, required: true } }))).toBe(false);
      expect(isSameMessage(stored({ targetNodeId: node }), claimed({ targetNode: { nodeId: null, required: true } }))).toBe(false);
    });
    it("a far binding compares the seat asked for and the binding mode", () => {
      const row = stored({ farRequestedSeat: "dev@rig", farBindingMode: "far_unbound" });
      expect(isSameMessage(row, claimed({ farBinding: { requestedSeat: "dev@rig", bindingMode: "far_unbound" } }))).toBe(true);
      expect(isSameMessage(row, claimed({ farBinding: { requestedSeat: "qa@rig", bindingMode: "far_unbound" } }))).toBe(false);
      expect(isSameMessage(row, claimed({ farBinding: { requestedSeat: "dev@rig", bindingMode: null } }))).toBe(false);
    });
    it("a guard binding is compared only when the row has one", () => {
      expect(isSameMessage(stored(), claimed({ guardBinding: "b1" }))).toBe(true);
      expect(isSameMessage(stored({ guardBinding: "b1" }), claimed({ guardBinding: "b1" }))).toBe(true);
      expect(isSameMessage(stored({ guardBinding: "b1" }), claimed({ guardBinding: "b2" }))).toBe(false);
    });
    it("a far destination is the host and the seat asked for there, whatever seat the far side bound", () => {
      const row = stored({ destination: farSeatName("stu", "dev-bound@rig"), farRequestedSeat: "dev@rig" });
      expect(isSameMessage(row, claimed({ destination: { kind: "far", host: "stu", requestedSeat: "dev@rig" } }))).toBe(true);
      expect(isSameMessage(row, claimed({ destination: { kind: "far", host: "mbp", requestedSeat: "dev@rig" } }))).toBe(false);
      expect(isSameMessage(row, claimed({ destination: { kind: "far", host: "stu", requestedSeat: "qa@rig" } }))).toBe(false);
    });
  });

  it("a row whose class could not be read has no identity: storedIdentityOf answers null, which every caller treats as a conflict", () => {
    expect(storedIdentityOf({ senderSession: "a", destinationSession: "b", body: "c", messageClass: null })).toBeNull();
  });
});

describe("the ledger's decision (decideMessageAcceptance) asks the rule (workspaces-865n)", () => {
  const prior: PriorAcceptedMessage = { senderSession: "lead@rig", destinationSession: "dev@rig", body: "the text", messageClass: "content" };
  const input = (over: Partial<AcceptInput> = {}): AcceptInput => ({
    id: "m1", seat: "dev@rig", sender: "lead@rig", body: "the text", identityProvenance: "transport:v1", messageClass: "content", ...over,
  });
  const outcome = (over: Partial<AcceptInput>) => decideMessageAcceptance(prior, input(over), targetNode.noLocalNode()).outcome.kind;

  it("a replay differing only in class is a conflict (it was accepted before 865n)", () => {
    expect(outcome({ messageClass: "nudge" })).toBe("conflict");
  });
  it("a frozen id sent on to another seat is the same message", () => {
    expect(outcome({ freezeBody: true, seat: "successor@rig", body: "rebuilt" })).toBe("accepted");
  });
  it("a frozen id from another sender is a conflict (it was accepted before 865n)", () => {
    expect(outcome({ freezeBody: true, sender: "qa@rig" })).toBe("conflict");
  });
});

describe("the outbox adapter's entry paths ask the rule (workspaces-865n)", () => {
  let db: Database.Database;
  let store: MessageStore;
  let outbox: OutboxHandler;
  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); store = new MessageStore(db); outbox = new OutboxHandler(db); });
  afterEach(() => db.close());

  const accept = (over: Partial<Parameters<MessageStore["accept"]>[0]> = {}) => store.accept({
    id: messageId("m1"), seat: "dev@rig", sender: "watchdog@system", body: "the alert", messageClass: "content", ...over,
  }, targetNode.noLocalNode());

  it("the pump's accept: a replay differing only in class is a delivery_identity_conflict", () => {
    accept();
    expect(() => accept({ messageClass: "nudge" })).toThrow(expect.objectContaining({ code: "delivery_identity_conflict" }));
  });

  it("CoS pin: moveToSuccessor, then a frozen re-fire naming the original seat is accepted, not a delivery_identity_conflict", () => {
    accept({ freezeBody: true });
    expect(store.moveToSuccessor(messageId("m1"), "successor@rig", targetNode.noLocalNode())).toBe(true);
    expect(() => accept({ freezeBody: true, body: "the alert, rebuilt" })).not.toThrow();
    expect(must(outbox.getById("m1")).destinationSession).toBe("successor@rig");
  });

  it("CoS pin: a frozen id re-sent by another sender is refused at the pump's accept", () => {
    accept({ freezeBody: true });
    expect(() => accept({ freezeBody: true, sender: "model-monitor@system" })).toThrow(expect.objectContaining({ code: "delivery_identity_conflict" }));
  });

  it("retention: a replay differing only in class is a delivery_identity_conflict", () => {
    const binding = { nodeId: mintNodeId("n-1"), session: "dev@rig", occupant: "g1", pane: null };
    outbox.retain({ outboxId: "r1", senderSession: "lead@rig", destinationSession: "dev@rig", body: "held", messageClass: "content" }, binding);
    expect(() => outbox.retain({ outboxId: "r1", senderSession: "lead@rig", destinationSession: "dev@rig", body: "held", messageClass: "nudge" }, binding))
      .toThrow(expect.objectContaining({ code: "delivery_identity_conflict" }));
  });

  // workspaces-39r49 (L499, 865n): pin MessageStore.accept required-node & far-binding terms and OutboxHandler.retain guard-binding term.
  it("the pump's accept: requireTargetNode refuses a replay against an unbound stored row", () => {
    store.accept({
      id: messageId("m-req"), seat: "dev@rig", sender: "watchdog@system", body: "the alert", messageClass: "content",
    }, targetNode.noLocalNode());
    expect(() => store.accept({
      id: messageId("m-req"), seat: "dev@rig", sender: "watchdog@system", body: "the alert", messageClass: "content",
      requireTargetNode: true,
    }, targetNode.node(mintNodeId("n-1")))).toThrow(expect.objectContaining({ code: "delivery_identity_conflict" }));
  });

  it("the pump's accept: farBinding refuses a replay naming a different farRequestedSeat", () => {
    store.accept({
      id: messageId("m-far"), seat: "dev@rig", sender: "watchdog@system", body: "the alert", messageClass: "content",
      farRequestedSeat: "dev@far", farBindingMode: "far_unbound",
    }, targetNode.noLocalNode());
    expect(() => store.accept({
      id: messageId("m-far"), seat: "dev@rig", sender: "watchdog@system", body: "the alert", messageClass: "content",
      farRequestedSeat: "other@far", farBindingMode: "far_unbound",
    }, targetNode.noLocalNode())).toThrow(expect.objectContaining({ code: "delivery_identity_conflict" }));
  });

  it("retention: a replay differing only in guardBinding is a delivery_identity_conflict", () => {
    const bindingA = { nodeId: mintNodeId("n-1"), session: "dev@rig", occupant: "g1", pane: "%1" };
    const bindingB = { nodeId: mintNodeId("n-1"), session: "dev@rig", occupant: "g2", pane: "%2" };
    outbox.retain({ outboxId: "r-guard", senderSession: "lead@rig", destinationSession: "dev@rig", body: "held", messageClass: "content" }, bindingA);
    expect(() => outbox.retain({ outboxId: "r-guard", senderSession: "lead@rig", destinationSession: "dev@rig", body: "held", messageClass: "content" }, bindingB))
      .toThrow(expect.objectContaining({ code: "delivery_identity_conflict" }));
  });

  // workspaces-39r49 (L499, 865n): POST /api/queue/outbox/record declares messageClass "content".
  it("POST /api/queue/outbox/record records messageClass content on the stored outbox row", async () => {
    const bus = new EventBus(new SqliteRigEventLog(db));
    const queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    queueRepo.attachOutbox(outbox, { fate: () => ({ kind: "gone" as const, reason: "fixture has no seat bindings" }) });
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("eventBus", bus);
      c.set("queueRepo", queueRepo);
      c.set("outboxHandler", outbox);
      await next();
    });
    app.route("/api/queue", queueRoutes());
    const res = await app.request("/api/queue/outbox/record", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "lead@rig" },
      body: JSON.stringify({ destinationSession: "dev@rig", body: "manual audit row" }),
    });
    expect(res.status).toBe(201);
    const rows = db.prepare("SELECT class FROM outbox_entries WHERE sender_session = 'lead@rig'").all() as { class: string | null }[];
    expect(rows).toEqual([{ class: "content" }]);
  });

  describe("the read mapping: the anti-corruption step for a stored class", () => {
    it("a row stored with no class reads as content", () => {
      accept();
      db.prepare("UPDATE outbox_entries SET class = NULL WHERE outbox_id = 'm1'").run();
      expect(must(outbox.getById("m1")).messageClass).toBe("content");
      expect(() => accept()).not.toThrow();
      expect(() => accept({ messageClass: "nudge" })).toThrow(expect.objectContaining({ code: "delivery_identity_conflict" }));
    });
    it("a row with a class value it does not know is refused, never matched (fail closed)", () => {
      accept();
      db.prepare("UPDATE outbox_entries SET class = 'carrier-pigeon' WHERE outbox_id = 'm1'").run();
      expect(() => accept()).toThrow(expect.objectContaining({ code: "delivery_identity_conflict" }));
    });
  });
});

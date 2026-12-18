import { composeMessageLedger } from "../src/adapters/sqlite-message-ledger-composition.js";
import { targetNode, targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { instantOf } from "../src/domain/time-values.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { FarSeatDirectory } from "../src/domain/seat-messaging/far-daemon.js";
import { PREVIOUS_OCCUPANT_LABEL } from "../src/domain/seat-messaging/message-label.js";
import { messageId, type GateLookup, type GateRecord, type LastHop, type LastHopResult, type MessageId, type SeatGate, type SeatMessage } from "../src/domain/seat-messaging/ports.js";
import type { HeldMessages, SenderReturn, SenderReturnResult } from "../src/domain/seat-messaging/pump-ports.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { gateRecordAt } from "./helpers/gate-record.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
// Deliver, labelled (Jim, decision 65): a message that reaches a different occupant than the one it was sent to carries
// "[sent to the previous occupant of this seat]", whatever state it was in when the seat changed hands. Real proof at cbf6e1ca (Pi seat,
// `rig seat launch --fresh --stop --startup-from stored`, a message taken by the runner during a long turn): it arrived once in the
// successor with no label and message_previous_occupant null, because an ordinary message was never bound to an occupant at all, and the pump
// relabels only a row bound to an occupant generation. Claude's case 7 at 07b21ea6 had the same null. The database, directory, tenures and
// pump are real; the gate and the hop are stubs (the hops' own text is pinned in seat-hops.test.ts), and the clock is far from wall clock.
const T0 = 7_000_000;
const MIN = 60_000;
const SEAT = "dev-impl@r";

class StubGate implements SeatGate {
  readonly version = 3;
  readonly seen: Map<string, GateRecord> = new Map();
  record(id: MessageId): void { this.seen.set(id, gateRecordAt(id, "1970-01-01T02:00:00.000Z")); }
  lookup(_seat: string, id: MessageId): Promise<GateLookup> {
    const record = this.seen.get(id);
    return Promise.resolve(record ? { kind: "seen", record } : { kind: "not_seen" });
  }
}
class StubHop implements LastHop {
  readonly calls: SeatMessage[] = [];
  attempt(message: SeatMessage): Promise<LastHopResult> { this.calls.push(message); return Promise.resolve({ kind: "sent" }); }
}

type Runtime = "claude-code" | "codex" | "pi";
const RUNTIMES: readonly Runtime[] = ["claude-code", "codex", "pi"];
const row = (db: Database.Database, id: string) => db.prepare("SELECT * FROM outbox_entries WHERE outbox_id = ?").get(id) as Record<string, unknown>;

describe.each(RUNTIMES)("a message waiting across an occupant change: %s seat", (runtime) => {
  let db: Database.Database;
  let registry: SessionRegistry;
  let store: MessageStore;
  let nodeId: string;
  let now: number;
  let gate: StubGate;
  let hop: StubHop;
  let returned: { id: string; sender: string; reason: string }[];
  let returnResult: SenderReturnResult;
  let pump: MessagePump;
  let first: string;

  const senders: SenderReturn = { returnToSender: (m, reason) => { returned.push({ id: m.id, sender: m.sender, reason }); return Promise.resolve(returnResult); } };
  const held: HeldMessages = { status: () => "held" };
  const bodies = () => hop.calls.map((c) => c.body);
  /** A new occupant: another native session, so the tenure ledger mints the next generation (a fresh launch). */
  const newOccupant = (native = "native-B") => registry.mintOccupantTenure(mintNodeId(nodeId), "initial", native).generationUuid;
  const send = (id: string, body = `body of ${id}`) => store.accept({ messageClass: "content", id: messageId(id), seat: SEAT, sender: "lead@r", body }, targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), SEAT));
  const tick = async () => { await pump.tick(); };

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    registry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = new RigRepository(new SqliteRigRepositoryRecords(db)).createRig("r");
    nodeId = new RigRepository(new SqliteRigRepositoryRecords(db)).addNode(rig.id, mintLogicalId("dev.impl"), { runtime }).id;
    first = registry.mintOccupantTenure(mintNodeId(nodeId), "initial", "native-A").generationUuid;
    store = new MessageStore(db);
    now = T0; gate = new StubGate(); hop = new StubHop(); returned = []; returnResult = { kind: "returned", qitemId: mintQitemId("qitem-back") };
    pump = new MessagePump({
      store, directory: new DbSeatDirectory(db, new SqliteSessionRecords(db)), held, senders, clock: { now: () => instantOf(new Date(now)) }, log: () => undefined,
      ports: { gateFor: () => gate, hopFor: () => hop },
      sleep: nodeSleep,
      timers: nodeTimerPort,
    });
  });
  afterEach(() => db.close());

  describe("the row is bound to the occupant it was sent to", () => {
    it("by the pump's accept", () => {
      send("m1");
      expect(row(db, "m1")["occupant_generation"]).toBe(first);
    });
    it("by the ledger's accept (a seat the pump does not serve)", () => {
      composeMessageLedger(db, new OutboxHandler(db)).accept({ messageClass: "content", id: "l1", seat: SEAT, body: "x", sender: "lead@r", identityProvenance: "transport:v1" }, targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), SEAT));
      expect(row(db, "l1")["occupant_generation"]).toBe(first);
    });
    it("by a wake or nudge written straight to the outbox", () => {
      new OutboxHandler(db).record({ outboxId: "w1", senderSession: "daemon@kernel", destinationSession: SEAT, body: "wake", messageClass: "nudge" }, targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), SEAT));
      expect(row(db, "w1")["occupant_generation"]).toBe(first);
    });
    it("by a message the typing guard holds", () => {
      new OutboxHandler(db).retain({ messageClass: "content", outboxId: "h1", senderSession: "lead@r", destinationSession: SEAT, body: "held" }, { nodeId: mintNodeId(nodeId), session: SEAT, occupant: first, pane: null });
      expect(row(db, "h1")["occupant_generation"]).toBe(first);
    });
    it("not when the seat has no occupant yet, or is not a seat here", () => {
      store.accept({ messageClass: "content", id: messageId("nobody"), seat: "ghost@nowhere", sender: "lead@r", body: "x" }, targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), "ghost@nowhere"));
      expect(row(db, "nobody")["occupant_generation"]).toBeNull();
    });
    it("never for a seat on another host: its own daemon binds its own row", () => {
      store.accept({ messageClass: "content", id: messageId("far1"), seat: "far:h2:dev-impl@r", sender: "lead@r", body: "x" }, targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), "far:h2:dev-impl@r"));
      expect(row(db, "far1")["occupant_generation"]).toBeNull();
    });
    it("never for a Command, which the pump does not carry, nor for an audit row recorded by hand", () => {
      const outbox = new OutboxHandler(db);
      outbox.record({ outboxId: "c1", senderSession: "lead@r", destinationSession: SEAT, body: "/compact", messageClass: "command" }, targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), SEAT));
      outbox.record({ messageClass: "content", outboxId: "a1", senderSession: "lead@r", destinationSession: SEAT, body: "audit", origin: "manual-record" }, targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), SEAT));
      expect(row(db, "c1")["occupant_generation"]).toBeNull();
      expect(row(db, "a1")["occupant_generation"]).toBeNull();
    });
    it("not when two live nodes answer to the seat's name: which agent it is for cannot be told (review F2)", () => {
      seedSeatBinding(registry, mintNodeId(nodeId), { tmuxSession: SEAT });
      const other = new RigRepository(new SqliteRigRepositoryRecords(db)).addNode(mintRigId(db.prepare("SELECT id FROM rigs WHERE name = 'r'").pluck().get() as string), mintLogicalId("other.node"), { runtime });
      registry.mintOccupantTenure(other.id, "initial", "native-Z");
      seedSeatBinding(registry, other.id, { tmuxSession: SEAT });
      expect(new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate(SEAT).kind).toBe("ambiguous");
      expect(() => targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), SEAT)).toThrow("does not resolve to one seat node");
      expect(db.prepare("SELECT 1 FROM outbox_entries WHERE outbox_id = 'two1'").get()).toBeUndefined();
    });
    it("not for a seat in an archived rig", () => {
      db.prepare("UPDATE rigs SET archived_at = '2026-01-01 00:00:00' WHERE name = 'r'").run();
      store.accept({ messageClass: "content", id: messageId("arch1"), seat: SEAT, sender: "lead@r", body: "x" }, targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), SEAT));
      expect(row(db, "arch1")["occupant_generation"]).toBeNull();
    });
    it("a lifecycle row keeps what its producer bound, or nothing: it is for the occupant that asked, never the latest by default", () => {
      store.accept({ id: messageId("life1"), seat: SEAT, sender: "lead@r", body: "x", messageClass: "lifecycle" }, targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), SEAT));
      expect(row(db, "life1")["occupant_generation"]).toBeNull();
      store.accept({ id: messageId("life2"), seat: SEAT, sender: "lead@r", body: "x", messageClass: "lifecycle", occupantGeneration: "g-explicit" }, targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), SEAT));
      expect(row(db, "life2")["occupant_generation"]).toBe("g-explicit");
    });
  });

  describe("every state a row can be in when the seat changes hands, then arrives once, labelled, with the stored body untouched", () => {
    const labelled = (id: string, n = 1) => {
      expect(bodies().filter((b) => b === `${PREVIOUS_OCCUPANT_LABEL} body of ${id}`)).toHaveLength(n);
      expect(row(db, id)).toMatchObject({ body: `body of ${id}`, message_previous_occupant: first, occupant_generation: null });
    };

    it("accepted, never attempted", async () => {
      send("m1");
      newOccupant();
      await tick();
      labelled("m1");
      expect(returned).toEqual([]);
    });
    it("attempting, attempts 1: the old occupant's runner took it during a long turn, no gate record (the Pi proof)", async () => {
      send("m1");
      await tick();
      expect(bodies()).toEqual(["body of m1"]);
      expect(row(db, "m1")).toMatchObject({ message_state: "attempting", attempts: 1 });
      newOccupant();
      now += 2 * MIN;
      await tick();
      expect(bodies()).toEqual(["body of m1", `${PREVIOUS_OCCUPANT_LABEL} body of m1`]);
      expect(row(db, "m1")).toMatchObject({ attempts: 2, message_previous_occupant: first });
    });
    it("attempting, attempts 0, paused by the typing guard", async () => {
      send("m1");
      db.prepare("UPDATE outbox_entries SET message_state = 'attempting', attempts = 0, message_pause_reason = 'guard_held' WHERE outbox_id = 'm1'").run();
      newOccupant();
      await tick();
      labelled("m1");
    });
    it("attempting after several attempts, backed off", async () => {
      send("m1");
      for (let i = 0; i < 3; i++) { await tick(); now += 30 * MIN; }
      expect(row(db, "m1")["attempts"]).toBe(3);
      newOccupant();
      await tick();
      expect(bodies().at(-1)).toBe(`${PREVIOUS_OCCUPANT_LABEL} body of m1`);
      expect(bodies().slice(0, 3)).toEqual(["body of m1", "body of m1", "body of m1"]);
    });
    it("a long message with its first part already received by the old occupant: the rest goes labelled", async () => {
      send("m1");
      db.prepare("UPDATE outbox_entries SET message_state = 'attempting', attempts = 1, message_parts = 3, message_parts_done = 1 WHERE outbox_id = 'm1'").run();
      newOccupant();
      await tick();
      expect(bodies()).toEqual([`${PREVIOUS_OCCUPANT_LABEL} body of m1`]);
      expect(row(db, "m1")).toMatchObject({ message_parts_done: 1, message_previous_occupant: first });
    });
    it("held by the typing guard, and the guard lifts on the successor", async () => {
      new OutboxHandler(db).retain({ messageClass: "content", outboxId: "h1", senderSession: "lead@r", destinationSession: SEAT, body: "body of h1" }, { nodeId: mintNodeId(nodeId), session: SEAT, occupant: first, pane: null });
      const changed: HeldMessages = { status: () => "occupant_changed" };
      const heldPump = new MessagePump({ store, directory: new DbSeatDirectory(db, new SqliteSessionRecords(db)), held: changed, senders, clock: { now: () => instantOf(new Date(now)) }, log: () => undefined, ports: { gateFor: () => gate, hopFor: () => hop }, sleep: nodeSleep, timers: nodeTimerPort });
      newOccupant();
      await heldPump.tick();
      await heldPump.tick();
      expect(bodies()).toEqual([`${PREVIOUS_OCCUPANT_LABEL} body of h1`]);
      expect(row(db, "h1")["message_previous_occupant"]).not.toBeNull();
      expect(row(db, "h1")["occupant_generation"], "labelled, it is no longer bound to the occupant it was sent to (the pump's rebind)").toBeNull();
    });
    it("a wake or nudge the drain wrote and the pump adopted", async () => {
      new OutboxHandler(db).record({ outboxId: "w1", senderSession: "daemon@kernel", destinationSession: SEAT, body: "body of w1", messageClass: "nudge" }, targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), SEAT));
      store.adoptClaimed([messageId("w1")]);
      newOccupant();
      await tick();
      labelled("w1");
    });
    it("a far seat's row on this daemon: not stopped by the missing local occupant, and not labelled here", async () => {
      store.accept({ messageClass: "content", id: messageId("f1"), seat: "far:h2:dev-impl@r", sender: "lead@r", body: "body of f1" }, targetNode.node(mintNodeId("far-node")));
      const farPump = new MessagePump({ store, directory: new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), held, senders, clock: { now: () => instantOf(new Date(now)) }, log: () => undefined, ports: { gateFor: () => gate, hopFor: () => hop }, sleep: nodeSleep, timers: nodeTimerPort });
      await farPump.tick();
      newOccupant();
      now += 2 * MIN;
      await farPump.tick();
      expect(bodies()).toEqual(["body of f1", "body of f1"]);
    });
  });

  describe("no over-labelling", () => {
    it("a retry on the same occupant carries no label, at any attempt", async () => {
      send("m1");
      for (let i = 0; i < 3; i++) { await tick(); now += 30 * MIN; }
      expect(bodies()).toEqual(["body of m1", "body of m1", "body of m1"]);
      expect(row(db, "m1")["message_previous_occupant"]).toBeNull();
    });
    it("a relaunch that resumes the conversation is the same agent: a new generation, no label (the launch path passes no native session id; see occupant-conversation.test.ts)", async () => {
      send("m1");
      await tick();
      registry.registerSession(mintNodeId(nodeId), mintSessionName(SEAT), "initial", null, false, true);
      expect(must(registry.currentOccupantTenure(mintNodeId(nodeId))).generationUuid).not.toBe(first);
      now += 2 * MIN;
      await tick();
      expect(bodies()).toEqual(["body of m1", "body of m1"]);
      expect(row(db, "m1")).toMatchObject({ message_previous_occupant: null });
    });
    it("a message sent to the new occupant is not labelled by the change before it", async () => {
      newOccupant();
      send("m2");
      await tick();
      expect(bodies()).toEqual(["body of m2"]);
    });
    it("one change labels a message once, and a second change does not unlabel or double it", async () => {
      send("m1");
      newOccupant("native-B");
      await tick();
      newOccupant("native-C");
      now += 2 * MIN;
      await tick();
      expect(bodies()).toEqual([`${PREVIOUS_OCCUPANT_LABEL} body of m1`, `${PREVIOUS_OCCUPANT_LABEL} body of m1`]);
      expect(row(db, "m1")["message_previous_occupant"]).toBe(first);
    });
    it("a message the successor received is not touched by a later change", async () => {
      send("m1");
      await tick();
      gate.record(messageId("m1"));
      await tick();
      expect(row(db, "m1")["message_state"]).toBe("received");
      newOccupant();
      await tick();
      expect(row(db, "m1")).toMatchObject({ message_state: "received", message_previous_occupant: null });
      expect(bodies()).toEqual(["body of m1"]);
    });
  });

  describe("a lifecycle row's return, in each state", () => {
    const lifecycle = (id: string, sender: string) => store.accept({ id: messageId(id), seat: SEAT, sender, body: `body of ${id}`, messageClass: "lifecycle", occupantGeneration: first }, targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), SEAT));
    it("accepted: it never reaches the successor, and goes back to its sender", async () => {
      lifecycle("life1", "lead@r");
      newOccupant();
      await tick();
      expect(bodies()).toEqual([]);
      expect(returned.map((r) => [r.id, r.sender])).toEqual([["life1", "lead@r"]]);
      expect(row(db, "life1")).toMatchObject({ message_state: "undeliverable", delivery_state: "failed" });
      expect(row(db, "life1")["message_previous_occupant"], "it was never labelled for delivery: it ends, it does not go on").toBeNull();
    });
    it("attempting: the same", async () => {
      lifecycle("life1", "lead@r");
      await tick();
      expect(bodies()).toEqual(["body of life1"]);
      newOccupant();
      now += 2 * MIN;
      await tick();
      expect(bodies()).toEqual(["body of life1"]);
      expect(returned.map((r) => r.id)).toEqual(["life1"]);
    });
    it("from a sender no queue can reach (the compaction enforcer sends as `unknown`): never delivered, ended with the reason, not returned", async () => {
      returnResult = { kind: "no_return_path", reason: "no sender a queue can reach (unknown)" };
      lifecycle("life1", "unknown");
      newOccupant();
      await tick();
      expect(bodies()).toEqual([]);
      expect(row(db, "life1")).toMatchObject({ message_state: "undeliverable" });
      const life = row(db, "life1");
      const reason = typeof life["message_end_reason"] === "string"
        ? life["message_end_reason"]
        : typeof life["failure_reason"] === "string"
          ? life["failure_reason"]
          : JSON.stringify(life);
      expect(reason).toContain("not returned");
    });
    it("content ahead of it still goes labelled while the lifecycle row ends: Jim's rule is per class", async () => {
      send("m1");
      lifecycle("life1", "lead@r");
      newOccupant();
      await tick();
      await tick();
      expect(bodies()).toEqual([`${PREVIOUS_OCCUPANT_LABEL} body of m1`]);
      expect(returned.map((r) => r.id)).toEqual(["life1"]);
    });
  });
});

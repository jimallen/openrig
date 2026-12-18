import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFromDate } from "./helpers/clock-from-date.js";
// Seat Messaging S3: the pump's production answers about the fleet (rig records, the typing guard, the sender's queue), and its `rig
// health` rows. Real database, real RigRepository, real SeatDeliveryGuard, real QueueRepository. Times are far from wall clock.
import { beforeEach, describe, expect, it } from "vitest";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { instantOf } from "../src/domain/time-values.js";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { ComposedRetiredTargetHandler } from "../src/adapters/retired-target-handler.js";
import { SqliteReplacementReturns } from "../src/adapters/sqlite-replacement-returns.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { QueueRepository, QueueRepositoryError } from "../src/domain/queue-repository.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { MESSAGE_STUCK_AFTER_MS, SeatMessagingHealthSource } from "../src/domain/seat-messaging/message-health.js";
import { GuardHeldMessages, QueueSenderReturn, returnQitemId } from "../src/domain/seat-messaging/seat-directory.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import type { SeatMessagingPorts } from "../src/domain/seat-messaging/pump-ports.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { gateRecordAt } from "./helpers/gate-record.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { stubOf } from "./helpers/tmux-stub.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
describe("the fleet, as the pump reads it", () => {
  let db: Database.Database;
  let rigs: RigRepository;
  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); rigs = new RigRepository(new SqliteRigRepositoryRecords(db)); });

  const seat = (rigName: string, logical = "dev") => {
    const rig = rigs.createRig(rigName);
    const node = rigs.addNode(rig.id, mintLogicalId(logical), { role: "worker", runtime: "claude-code" });
    const name = `${logical}@${rigName}`;
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const session = registry.registerSession(node.id, mintSessionName(name));
    seedSeatBinding(registry, node.id, { attachmentType: "hc", tmuxSession: name });
    return { rigId: rig.id, nodeId: node.id, name, session };
  };
  const archive = (rigId: string) => db.prepare("UPDATE rigs SET archived_at = ? WHERE id = ?").run("1970-01-02T00:00:00.000Z", rigId);
  const tenure = (nodeId: string, ordinal: number, uuid: string) => db.prepare("INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind) VALUES (?, ?, ?, ?, 'fresh')").run(uuid, nodeId, ordinal, uuid);

  describe("a seat's fate (decision 1)", () => {
    it("a seat of an unarchived rig is live, stopped or not, with its latest occupant", () => {
      const s = seat("r1");
      tenure(s.nodeId, 10, "g1");
      tenure(s.nodeId, 11, "g2");
      // Each tenure is its own conversation unless its launch resumed the one before (occupant-conversation.test.ts).
      expect(new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate(s.name)).toEqual({ kind: "live", occupantGeneration: "g2", conversation: "g2", nodeId: s.nodeId });
    });

    it("an archived rig's seat is gone for good, and the reason names the rig", () => {
      const s = seat("r1");
      archive(s.rigId);
      expect(new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate(s.name)).toEqual({ kind: "gone", reason: "rig r1 is archived" });
    });

    it("a rig recreated under the same name is that seat's successor at the same address, so the seat reads live", () => {
      const old = seat("r1");
      archive(old.rigId);
      db.prepare("UPDATE bindings SET tmux_session = ? WHERE node_id = ?").run(old.name, old.nodeId);
      const rig = rigs.createRig("r1b");
      const node = rigs.addNode(rig.id, mintLogicalId("dev"), { role: "worker", runtime: "claude-code" });
      seedSeatBinding(new SessionRegistry(new SqliteSessionRecords(db)), node.id, { attachmentType: "hc", tmuxSession: old.name });
      expect(new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate(old.name).kind).toBe("live");
    });

    it("a seat no record names is gone: a deleted rig can never be archived", () => {
      expect(new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate("ghost@none")).toEqual({ kind: "gone", reason: "no seat ghost@none exists" });
    });

    it("two live seats under one name prove nothing", () => {
      const a = seat("r1");
      const rig = rigs.createRig("r2");
      const node = rigs.addNode(rig.id, mintLogicalId("dev"), { role: "worker", runtime: "claude-code" });
      seedSeatBinding(new SessionRegistry(new SqliteSessionRecords(db)), node.id, { attachmentType: "hc", tmuxSession: a.name });
      expect(new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate(a.name)).toEqual({ kind: "ambiguous" });
    });
  });

  describe("a held message's guard", () => {
    const guarded = () => { const guard = composeSeatDeliveryGuard(db, (t) => resolveGuardTarget(db, t)); return { guard, held: new GuardHeldMessages(guard) }; };

    it("held while the guard is on, lifted when off with the same occupant, occupant_changed with another", async () => {
      const s = seat("r1");
      tenure(s.nodeId, 10, "g1");
      const { guard, held } = guarded();
      const binding = guard.target(s.name);
      await guard.set(s.nodeId, true, "jim", "typing");
      expect(held.status(binding, s.name)).toBe("held");
      await guard.set(s.nodeId, false, "jim", "done");
      expect(held.status(binding, s.name)).toBe("lifted");
      tenure(s.nodeId, 11, "g2");
      expect(held.status(binding, s.name)).toBe("occupant_changed");
      expect(held.status(null, s.name)).toBe("occupant_changed");
      await guard.set(s.nodeId, true, "jim", "typing");
      expect(held.status(null, s.name)).toBe("held");
    });

    it("an activation still pending counts as held", () => {
      const s = seat("r1");
      const { guard, held } = guarded();
      const binding = guard.target(s.name);
      db.prepare("INSERT INTO seat_delivery_guards (node_id, desired, effective, actor, reason, changed_at) VALUES (?, 0, 1, 'a', 'r', 't')").run(s.nodeId);
      expect(held.status(binding, s.name)).toBe("held");
    });
  });

  describe("back to the sender", () => {
    const queue = () => composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { ...(stubOf<NonNullable<ConstructorParameters<typeof QueueRepository>[2]>>({ validateRig: (s: string) => s.endsWith("@ok") })), clock: systemClock, monotonicClock: nodeMonotonicClock });

    it("returns multiple undelivered messages for the same replacement in one item", () => {
      seat("ok", "lead");
      const repo = queue();
      repo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
      const store = new MessageStore(db);
      const retired = new ComposedRetiredTargetHandler(store, { receiptOf: () => ({ kind: "absent" }) }, new SqliteReplacementReturns(db), repo);
      for (const id of ["m1", "m2"]) {
        store.accept({ id: messageId(id), seat: "dev@gone", sender: "lead@ok", body: `body ${id}`, messageClass: "content" }, targetNode.node(mintNodeId("retired-node")));
      }
      for (let index = 0; index < 2; index += 1) {
        const head = store.headOf("dev@gone");
        expect(head).not.toBeNull();
        expect(retired.settle(must(head), null, { kind: "removed", reason: "the target node was replaced" })).toBe("settled");
      }
      const rows = db.prepare("SELECT body FROM queue_items WHERE destination_session = ?").all("lead@ok") as { body: string }[];
      expect(rows).toHaveLength(1);
      expect(must(rows[0]).body).toContain("body m1");
      expect(must(rows[0]).body).toContain("body m2");
    });

    it("makes one queue item carrying the text, and a crash that repeats it finds the same item", async () => {
      seat("ok", "lead");
      const back = new QueueSenderReturn(queue());
      const message = { id: messageId("m1"), seat: "dev@gone", sender: "lead@ok", body: "the text itself" };
      const first = await back.returnToSender(message, "rig gone is archived");
      const second = await back.returnToSender(message, "rig gone is archived");
      expect(first).toEqual({ kind: "returned", qitemId: returnQitemId("m1") });
      expect(second).toEqual(first);
      const rows = db.prepare("SELECT destination_session, body FROM queue_items").all() as { destination_session: string; body: string }[];
      expect(rows).toHaveLength(1);
      expect(must(rows[0]).destination_session).toBe("lead@ok");
      expect(must(rows[0]).body).toContain("the text itself");
      expect(must(rows[0]).body).toContain("rig gone is archived");
    });

    it("no queue item is made for a sender with no queue", async () => {
      const back = new QueueSenderReturn({ create: () => { return Promise.reject(new Error("must not be asked")); } });
      for (const sender of ["unknown", "watchdog@system", "model-monitor@system", "daemon@kernel"]) {
        const result = await back.returnToSender({ id: messageId("m1"), seat: "dev@r", sender, body: "t" }, "gone");
        expect(result).toMatchObject({ kind: "no_return_path" });
      }
      expect(await new QueueSenderReturn({ create: () => Promise.resolve(stubOf<Awaited<ReturnType<ConstructorParameters<typeof QueueSenderReturn>[0]["create"]>>>({})) }).returnToSender({ id: messageId("m1"), seat: "dev@r", sender: "human@kernel", body: "t" }, "gone")).toMatchObject({ kind: "returned" });
    });

    it("a sender no queue can admit has no return path; any other failure is 'not now'", async () => {
      const refused = new QueueSenderReturn({ create: () => { return Promise.reject(new QueueRepositoryError("unknown_destination_rig", "no such rig")); } });
      const message = { id: messageId("m1"), seat: "dev@gone", sender: "x@nowhere", body: "t" };
      expect(await refused.returnToSender(message, "r")).toEqual({ kind: "no_return_path", reason: "no such rig" });
      const busy = new QueueSenderReturn({ create: () => { return Promise.reject(new QueueRepositoryError("human_registry_unavailable", "registry down")); } });
      await expect(busy.returnToSender(message, "r")).rejects.toThrow("registry down");
    });
  });

  describe("rig health", () => {
    const NOW = new Date("1999-06-01T12:00:00.000Z");
        const gated: SeatMessagingPorts = { gateFor: (s) => (s === "dev@r" ? { version: 1, lookup: () => Promise.resolve({ kind: "not_seen" }) } : null), hopFor: () => null };
    const source = () => new SeatMessagingHealthSource(new MessageStore(db), gated, clockFromDate(() => NOW));
    const reasons = () => source().coverage().map((c) => (c as { reason: string }).reason);
    const age = (id: string, ms: number) => db.prepare("UPDATE outbox_entries SET ts_dispatched = ? WHERE outbox_id = ?").run(new Date(NOW.getTime() - ms).toISOString(), id);
    const accept = (id: string, s = "dev@r") => new MessageStore(db).accept({ messageClass: "content", id: messageId(id), seat: s, sender: "lead@r", body: "x" }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), s));

    it("says nothing with nothing to say", () => {
      expect(source().coverage()).toEqual([]);
      accept("fresh");
      age("fresh", MESSAGE_STUCK_AFTER_MS);
      expect(source().coverage()).toEqual([]);
    });

    it("names received and undeliverable rows of the last 24 h, and not older ones", () => {
      const store = new MessageStore(db);
      accept("r1"); accept("r2"); accept("u1"); accept("u2");
      store.recordReceived(gateRecordAt(messageId("r1"), new Date(NOW.getTime() - 1000).toISOString()), 1);
      store.recordReceived(gateRecordAt(messageId("r2"), new Date(NOW.getTime() - 25 * 3_600_000).toISOString()), 1);
      store.recordUndeliverable(messageId("u1"), "x", null, instantOf(new Date(NOW.getTime() - 1000)));
      store.recordUndeliverable(messageId("u2"), "x", null, instantOf(new Date(NOW.getTime() - 25 * 3_600_000)));
      const row = reasons();
      expect(row[0]).toBe("1 message(s) received and 0 returned to their senders as undeliverable, in the last 24 h.");
      expect(row[1]).toContain("1 message(s) could not be delivered and have no sender to return them to");
      expect(row[1]).toContain("u1");
      expect(row).toHaveLength(2);
      expect(source().coverage()[0]).toMatchObject({ source: "seat-messaging", status: "notice", partial: false });
      accept("u3");
      store.recordUndeliverable(messageId("u3"), "x", "q1", instantOf(new Date(NOW.getTime() - 1000)));
      expect(reasons()[0]).toBe("1 message(s) received and 1 returned to their senders as undeliverable, in the last 24 h.");
      expect(reasons()[1]).toContain("1 message(s) could not");
    });

    it("names a stuck seat's head message, its attempts and why it is paused, one row per seat", () => {
      const store = new MessageStore(db);
      accept("old"); accept("new");
      age("old", MESSAGE_STUCK_AFTER_MS + 60_000);
      age("new", MESSAGE_STUCK_AFTER_MS + 30_000);
      store.claimAttempts([must(store.headOf("dev@r"))], 1);
      store.recordHopPause(messageId("old"), "busy", 2);
      store.claimAttempts([must(store.headOf("dev@r"))], 3);
      store.claimAttempts([must(store.headOf("dev@r"))], 3);
      store.recordRefusal(messageId("old"), "no");
      const row = reasons();
      expect(row).toHaveLength(1);
      expect(row[0]).toContain("2 message(s) to dev@r not received (head old, 16 min, 2 attempt(s), last refused: no)");
    });

    it("names a seat with no agent at once, and says trying alone will not help", () => {
      const store = new MessageStore(db);
      accept("a1");
      store.claimAttempts([must(store.headOf("dev@r"))], 1);
      store.recordHopPause(messageId("a1"), "agent_absent", 2);
      const row = reasons();
      expect(row).toHaveLength(1);
      expect(row[0]).toContain("its agent is not running in its terminal");
      expect(row[0]).toContain("a1");
    });

    it("names a long message with no socket at once, and old rows with a reason this build does not know read as no reason", () => {
      const store = new MessageStore(db);
      accept("long1");
      store.claimAttempts([must(store.headOf("dev@r"))], 1);
      store.recordHopPause(messageId("long1"), "long_no_socket", 2);
      expect(must(store.headOf("dev@r")).pauseReason).toBe("long_no_socket");
      const row = reasons();
      expect(row).toHaveLength(1);
      expect(row[0]).toContain("too long to paste");
      expect(row[0]).toContain("long1");
      db.prepare("UPDATE outbox_entries SET message_pause_reason = 'from_the_future' WHERE outbox_id = 'long1'").run();
      expect(must(store.headOf("dev@r")).pauseReason).toBeNull();
    });

    it("a long message with no socket names why the socket refused it (workspaces-7w59 b)", () => {
      const store = new MessageStore(db);
      accept("long2");
      store.claimAttempts([must(store.headOf("dev@r"))], 1);
      store.recordHopPause(messageId("long2"), "long_no_socket", 2);
      store.recordRefusal(messageId("long2"), "claude_pid_dead");
      const row = reasons();
      expect(row).toHaveLength(1);
      expect(row[0]).toContain("too long to paste");
      expect(row[0]).toContain("(socket: claude_pid_dead)");
      // workspaces-7w59 (a): it no longer waits for the socket for ever, and health says what happens next.
      expect(row[0]).toContain("in parts pasted whole after 5 min");
      expect(row[0]).not.toContain("never pasted");
    });

    it("a refusal that means the registered Claude process is gone says the endpoint is lost and what brings it back (workspaces-7w59 d)", () => {
      const store = new MessageStore(db);
      accept("long3");
      store.claimAttempts([must(store.headOf("dev@r"))], 1);
      store.recordHopPause(messageId("long3"), "long_no_socket", 2);
      store.recordRefusal(messageId("long3"), "claude_pid_dead");
      const lost = reasons();
      expect(lost).toHaveLength(1);
      expect(lost[0]).toContain("(socket: claude_pid_dead); its endpoint is lost");
      expect(lost[0]).toContain("comes back when OpenRig launches the seat again");
      // A refusal that is not a lost endpoint (no process ever registered) does not say so.
      store.recordRefusal(messageId("long3"), "no_endpoint");
      const other = reasons();
      expect(other[0]).toContain("(socket: no_endpoint)");
      expect(other[0]).not.toContain("endpoint is lost");
    });

    it("a cleared record of a caller's id with a part's shape reopens that row, not its namesake", () => {
      const store = new MessageStore(db);
      accept("q.part1of1");
      store.claimAttempts([must(store.headOf("dev@r"))], 1);
      const nonce = must(store.nonceOf(messageId("q.part1of1")));
      store.recordReceived(gateRecordAt(messageId("q.part1of1"), "1999-01-01T00:00:00.000Z", nonce), 2);
      expect(store.reopenCleared(messageId("q.part1of1"), nonce)).toBe(true);
      expect(store.outcomeOf(messageId("q.part1of1"))).toBe("open");
    });

    it("a far seat with no gate is named at once", () => {
      const store = new MessageStore(db);
      accept("f1");
      store.claimAttempts([must(store.headOf("dev@r"))], 1);
      store.recordHopPause(messageId("f1"), "far_not_gated", 2);
      expect(reasons()[0]).toContain("no gate on its host");
    });

    it("a cleared part reopens its whole message", () => {
      const store = new MessageStore(db);
      accept("p1");
      store.claimAttempts([must(store.headOf("dev@r"))], 1);
      const nonce = must(store.nonceOf(messageId("p1")));
      store.recordReceived(gateRecordAt(messageId("p1"), "1999-01-01T00:00:00.000Z", nonce), 2);
      expect(store.reopenCleared(messageId("p1.part2of3"), nonce)).toBe(true);
      expect(store.outcomeOf(messageId("p1"))).toBe("open");
    });

    it("names a screen with no composer, and a stopped terminal, at once", () => {
      const store = new MessageStore(db);
      accept("s1");
      store.claimAttempts([must(store.headOf("dev@r"))], 1);
      store.recordHopPause(messageId("s1"), "screen_unreadable", 2);
      expect(reasons()[0]).toContain("shows no composer");
      store.claimAttempts([must(store.headOf("dev@r"))], 3);
      store.recordHopPause(messageId("s1"), "seat_stopped", 4);
      expect(reasons()[0]).toContain("its terminal is not running");
    });

    it("OF-214: a message the seat's runner holds through a long turn is named once it is old, and is not described as retried", () => {
      const store = new MessageStore(db);
      accept("h1");
      store.claimAttempts([must(store.headOf("dev@r"))], 1);
      store.recordHopPause(messageId("h1"), "runner_held", 2);
      expect(must(store.headOf("dev@r")).pauseReason).toBe("runner_held");
      age("h1", MESSAGE_STUCK_AFTER_MS - 60_000);
      expect(reasons()).toEqual([]);
      age("h1", MESSAGE_STUCK_AFTER_MS + 60_000);
      const row = reasons();
      expect(row).toHaveLength(1);
      expect(row[0]).toContain("its runner holds the head (h1");
      expect(row[0]).toContain("not sent again");
      expect(row[0]).not.toContain("keeps trying");
      // F1 of the review: a stuck hold names its way out. Each command is on its own line, with this row's own seat and id filled in.
      expect(row[0]).toContain("stays held until Pi's current turn ends");
      expect(row[0]).toContain('\n  rig seat stop dev@r --reason "<why>"\n  rig launch <rig id> <logical id>\n');
      expect(row[0]).toContain('\n  rig seat cancel-message dev@r h1 --reason "<why>"');
      expect(row[0]).toContain("then not delivered");
    });

    it("OF-214: the restart command is filled from the seat's rig id and logical id, quoted as the seat.lost advice quotes them", () => {
      const store = new MessageStore(db);
      accept("h2");
      store.claimAttempts([must(store.headOf("dev@r"))], 1);
      store.recordHopPause(messageId("h2"), "runner_held", 2);
      age("h2", MESSAGE_STUCK_AFTER_MS + 60_000);
      const asked: string[] = [];
      const ref = (seat: string) => { asked.push(seat); return { rigId: mintRigId("01 RIG"), logicalId: mintLogicalId("it's odd") }; };
      const row = new SeatMessagingHealthSource(new MessageStore(db), gated, clockFromDate(() => NOW), ref).coverage().map((c) => (c as { reason: string }).reason);
      expect(asked).toEqual(["dev@r"]);
      expect(row[0]).toContain("\n  rig seat stop dev@r --reason \"<why>\"\n  rig launch '01 RIG' 'it'\"'\"'s odd'\n");
    });

    it("OF-214: a seat name that is not plain name characters is quoted in both commands, as a pasted line must not run it", () => {
      const store = new MessageStore(db);
      const odd = "a b@r";
      accept("h3", odd);
      store.claimAttempts([must(store.headOf(odd))], 1);
      store.recordHopPause(messageId("h3"), "runner_held", 2);
      age("h3", MESSAGE_STUCK_AFTER_MS + 60_000);
      const [row] = reasons();
      expect(row).toContain("\n  rig seat stop 'a b@r' --reason");
      expect(row).toContain("\n  rig seat cancel-message 'a b@r' h3 --reason");
    });

    it("names a dialog at once: nothing moves until a person answers it", () => {
      const store = new MessageStore(db);
      accept("b1");
      store.claimAttempts([must(store.headOf("dev@r"))], 1);
      store.recordHopPause(messageId("b1"), "blocked", 2);
      const row = reasons();
      expect(row).toHaveLength(1);
      expect(row[0]).toContain("waiting on a dialog");
      expect(row[0]).toContain("b1");
    });

    it("names a draft at once: only a person can clear it, and they may not know a message waits behind it", () => {
      const store = new MessageStore(db);
      accept("d1");
      store.claimAttempts([must(store.headOf("dev@r"))], 1);
      store.recordHopPause(messageId("d1"), "draft", 2);
      const row = reasons();
      expect(row).toHaveLength(1);
      expect(row[0]).toContain("wait behind a draft");
      expect(row[0]).toContain("d1");
    });

    it("says a stuck seat has no gate, so nobody thinks the pump is on it", () => {
      accept("u1", "ungated@r");
      age("u1", MESSAGE_STUCK_AFTER_MS + 60_000);
      expect(reasons()[0]).toContain("declares no gate");
    });
  });
});

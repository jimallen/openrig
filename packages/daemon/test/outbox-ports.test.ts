// workspaces-pocg.9 U11a-1 (build-arch 05:34Z, CoS 06:51Z option a): the outbox row's two lifecycles are two domain PORTS, OutboxCustody (delivery_state) and
// SeatMessages (message_state). The classes stay in the domain until the orchestrator chain is injected (U11a-3); consumers that can hold a port hold it.
// The routes used to build a MessageStore from `outbox.db`, so a route could not run without the outbox handler's database handle. These rows pin
// that they read the lane through the port, and the same-connection question the queue repository asks of a custody.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createApp } from "../src/server.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { QueueRepository, QueueRepositoryError } from "../src/domain/queue-repository.js";
import { OutboxHandler, type OutboxCustody, type OutboxEntry, type OutboxRecordInput } from "../src/domain/outbox-handler.js";
import { MessageLedger } from "../src/domain/seat-messaging/message-ledger.js";
import { MessageStore, type MessageOutcome, type SeatMessages, type StoredMessage } from "../src/domain/seat-messaging/message-store.js";
import { crossHostMessageId } from "../src/domain/seat-messaging/far-daemon.js";
import { messageId, type MessageId } from "../src/domain/seat-messaging/ports.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

/** The seat-message lane with no database behind it: only the outcome question is answered, anything else a route might wrongly ask throws. */
class FakeSeatMessages implements SeatMessages {
  readonly isOpen = true;
  constructor(private readonly outcomes: ReadonlyMap<MessageId, MessageOutcome>) {}
  private unused(name: string): never { throw new Error(`the route asked the lane for ${name}`); }
  accept() { return this.unused("accept"); }
  seatsWithOpenMessages() { return this.unused("seatsWithOpenMessages"); }
  headOf(): StoredMessage | null { return null; }
  groupOf() { return this.unused("groupOf"); }
  claimAttempt() { return this.unused("claimAttempt"); }
  claimAttempts() { return this.unused("claimAttempts"); }
  nonceOf() { return this.unused("nonceOf"); }
  isRedeliveryTo() { return this.unused("isRedeliveryTo"); }
  openRedeliveries() { return this.unused("openRedeliveries"); }
  senderOf() { return this.unused("senderOf"); }
  recordSocketWrite() { return this.unused("recordSocketWrite"); }
  markParts() { return this.unused("markParts"); }
  partsOf() { return this.unused("partsOf"); }
  recordPartsDone() { return this.unused("recordPartsDone"); }
  lastSocketWriteMs() { return this.unused("lastSocketWriteMs"); }
  reopenCleared() { return this.unused("reopenCleared"); }
  recordHopPause() { return this.unused("recordHopPause"); }
  recordGateUnavailable() { return this.unused("recordGateUnavailable"); }
  releaseClaim() { return this.unused("releaseClaim"); }
  seatOf() { return this.unused("seatOf"); }
  recordLaneHeld() { return this.unused("recordLaneHeld"); }
  recordRefusal() { return this.unused("recordRefusal"); }
  recordSent() { return this.unused("recordSent"); }
  recordReceived() { return this.unused("recordReceived"); }
  recordUndeliverable() { return this.unused("recordUndeliverable"); }
  cancel() { return this.unused("cancel"); }
  outcomeOf(id: MessageId): MessageOutcome { return this.outcomes.get(id) ?? "unknown"; }
  rebindToNewOccupant() { return this.unused("rebindToNewOccupant"); }
  moveToSuccessor() { return this.unused("moveToSuccessor"); }
  handOverFromRetiringOccupant() { return this.unused("handOverFromRetiringOccupant"); }
  countTakenSince() { return this.unused("countTakenSince"); }
  deliveredSinceUnpumped() { return this.unused("deliveredSinceUnpumped"); }
  listHeld() { return this.unused("listHeld"); }
  adoptHeld() { return this.unused("adoptHeld"); }
  adoptClaimed() { return this.unused("adoptClaimed"); }
  openFor() { return this.unused("openFor"); }
  openBySeat() { return this.unused("openBySeat"); }
  endedSince() { return this.unused("endedSince"); }
  unreturnedSince() { return this.unused("unreturnedSince"); }
}

describe("the routes read the seat-message lane through its port", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { if (db.open) db.close(); });

  it("GET /api/messages/:id answers a cross-host id from the lane port: no outbox handler, no database handle borrowed from one", async () => {
    const id = crossHostMessageId("far-host", "m1");
    const fake = new FakeSeatMessages(new Map([[messageId(id), "received"]]));
    const app = createApp({ ...createTestApp(db), seatMessages: fake });
    const res = await app.request(`/api/messages/${id}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id, state: "received" });
  });

  it("the same route says not found for a cross-host id the lane does not know (the port's own answer, not an absent outbox)", async () => {
    const app = createApp({ ...createTestApp(db), seatMessages: new FakeSeatMessages(new Map()) });
    const res = await app.request(`/api/messages/${crossHostMessageId("far-host", "unknown")}`);
    expect(res.status).toBe(404);
  });

  it("with no lane wired the route says the outbox is unavailable, as it did without an outbox", async () => {
    const res = await createApp({ ...createTestApp(db) }).request(`/api/messages/${crossHostMessageId("far-host", "m1")}`);
    expect(res.status).toBe(503);
  });
});

describe("OutboxCustody.sharesConnectionWith: the transitional same-connection question", () => {
  let db: Database.Database;
  let other: Database.Database;
  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); other = createDb(); migrate(other, ALL_MIGRATIONS); });
  afterEach(() => { db.close(); other.close(); });

  it("a custody shares the connection it was built on and no other", () => {
    const custody: OutboxCustody = new OutboxHandler(db);
    expect(custody.sharesConnectionWith(db)).toBe(true);
    expect(custody.sharesConnectionWith(other)).toBe(false);
  });

  it("the queue repository refuses a custody on another connection and accepts one on its own", () => {
    const repo = new QueueRepository(db, createTestApp(db).eventBus, { validateRig: () => true });
    expect(() => repo.attachOutbox(new OutboxHandler(other))).toThrowError(QueueRepositoryError);
    expect(() => repo.attachOutbox(new OutboxHandler(db))).not.toThrow();
  });

  it("MessageStore is the SeatMessages port: open while its database is, not after", () => {
    const lane: SeatMessages = new MessageStore(db);
    const head: StoredMessage | null = lane.headOf("nobody@r");
    expect(head).toBeNull();
    expect(lane.isOpen).toBe(true);
    db.close();
    expect(lane.isOpen).toBe(false);
    db = createDb();   // so afterEach has an open handle to close
  });
});

describe("MessageLedger takes its outbox as a port", () => {
  /** A real custody that remembers which rows the ledger wrote through it. */
  class SpyCustody extends OutboxHandler {
    readonly recorded: string[] = [];
    override record(input: OutboxRecordInput): OutboxEntry {
      this.recorded.push(input.outboxId ?? "");
      return super.record(input);
    }
  }

  it("a message accepted by the ledger is written through the custody it was given, not one it builds from its database", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const spy = new SpyCustody(db);
      new MessageLedger(db, spy).accept({ id: "ledger-port-1", seat: "worker@r", sender: "lead@r", body: "x", identityProvenance: "transport:v1" });
      expect(spy.recorded).toEqual(["ledger-port-1"]);
    } finally { db.close(); }
  });
});

describe("no route borrows the outbox handler's database to build the lane (the handle leak U11a-1 closes)", () => {
  const routesDir = join(fileURLToPath(new URL("../src/routes/", import.meta.url)));
  const files = readdirSync(routesDir).filter((n) => n.endsWith(".ts")).map((n) => ({ n, text: readFileSync(join(routesDir, n), "utf8") }));

  it("the census reads every route file (population printed), and its pattern finds the leak it hunts (positive control)", () => {
    expect(files.length, `route files scanned: ${files.length}`).toBeGreaterThan(30);
    const LEAK = /new MessageStore\(|\boutbox\.db\b|"outboxHandler"[^)]*\)\)?\.db\b/;
    expect(LEAK.test("const store = new MessageStore(outbox.db);")).toBe(true);
    expect(LEAK.test('new MessageStore(c.get("outboxHandler").db)')).toBe(true);
    expect(LEAK.test('const store = c.get("seatMessages");')).toBe(false);
  });

  it("no route builds a MessageStore or reads `.db` off the outbox handler", () => {
    const LEAK = /new MessageStore\(|\boutbox\.db\b|"outboxHandler"[^)]*\)\)?\.db\b/;
    expect(files.filter((f) => LEAK.test(f.text)).map((f) => f.n), `route files scanned: ${files.length}`).toEqual([]);
  });
});

describe("the composition root hands the server the lane port", () => {
  const startup = readFileSync(fileURLToPath(new URL("../src/startup.ts", import.meta.url)), "utf8");

  it("startup.ts passes the one SeatMessages it built to the server deps, next to the outbox handler (pinned as text: nothing boots the whole daemon here)", () => {
    const WIRED = /outboxHandler: outboxHandlerInstance,\s*seatMessages,/;
    expect(WIRED.test("    outboxHandler: outboxHandlerInstance,\n    seatMessages,\n")).toBe(true);          // positive control
    expect(WIRED.test("    outboxHandler: outboxHandlerInstance,\n    settingsStore,\n")).toBe(false);       // negative control
    expect(WIRED.test(startup)).toBe(true);
  });
});

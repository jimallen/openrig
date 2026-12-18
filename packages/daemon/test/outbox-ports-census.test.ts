import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { composeMessageLedger } from "../src/adapters/sqlite-message-ledger-composition.js";
import { SqliteNativeEndpoints } from "../src/adapters/sqlite-native-endpoints.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
// workspaces-pocg.9 U11a-1 (build-arch 05:34Z, CoS 06:51Z option a): the outbox row's two lifecycles are two domain PORTS, OutboxCustody (delivery_state) and
// SeatMessages (message_state). The classes stay in the domain until the orchestrator chain is injected (U11a-3); consumers that can hold a port hold it.
// The routes used to build a MessageStore from `outbox.db`, so a route could not run without the outbox handler's database handle. These rows pin
// that they read the lane through the port, and the same-connection question the queue repository asks of a custody.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import ts from "typescript";
import type Database from "better-sqlite3";
import { createApp } from "../src/server.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { QueueRepositoryError } from "../src/domain/queue-repository.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { type OutboxCustody, type OutboxEntry, type OutboxRecordInput } from "../src/domain/outbox-handler.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import { assertNativeInboxConnections } from "../src/adapters/native-inbox-connections.js";
import type { NativeInboxDeps } from "../src/domain/claude-native-inbox.js";
import { SqliteQueuedMessages } from "../src/adapters/sqlite-queued-messages.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { targetNode, type TargetNode } from "../src/domain/seat-messaging/target-node.js";
import { MessageLedger, type AcceptDecision, type MessageLedgerOutbox, type MessageLedgerStorage, type PriorAcceptedMessage } from "../src/domain/seat-messaging/message-ledger.js";
import { type MessageOutcome, type SeatMessages, type StoredMessage } from "../src/domain/seat-messaging/message-store.js";
import { crossHostMessageId } from "../src/domain/seat-messaging/far-daemon.js";
import { messageId, type MessageId } from "../src/domain/seat-messaging/ports.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

/** The seat-message lane with no database behind it: only the outcome question is answered, anything else a route might wrongly ask throws. */
class FakeSeatMessages implements SeatMessages {
  private readonly outcomes: ReadonlyMap<MessageId, MessageOutcome>;
  readonly isOpen = true;
  constructor(outcomes: ReadonlyMap<MessageId, MessageOutcome>) {
    this.outcomes = outcomes;
  }
  private unused(name: string): never { throw new Error(`the route asked the lane for ${name}`); }
  accept() { return this.unused("accept"); }
  seatsWithOpenMessages() { return this.unused("seatsWithOpenMessages"); }
  headOf(): StoredMessage | null { return null; }
  urgentBehind() { return this.unused("urgentBehind"); }
  sendersWaiting() { return this.unused("sendersWaiting"); }
  openMessageIds() { return this.unused("openMessageIds"); }
  groupOf() { return this.unused("groupOf"); }
  claimAttempts() { return this.unused("claimAttempts"); }
  nonceOf() { return this.unused("nonceOf"); }
  isRedeliveryTo() { return this.unused("isRedeliveryTo"); }
  actorSharesRigWith() { return this.unused("actorSharesRigWith"); }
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
  recordUnknown() { return this.unused("recordUnknown"); }
  expireUnknown() { return this.unused("expireUnknown"); }
  recordSent() { return this.unused("recordSent"); }
  markPathUncertain() { return this.unused("markPathUncertain"); }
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
  unboundRemoteClosedSince() { return this.unused("unboundRemoteClosedSince"); }
}

describe("the routes read the seat-message lane through its port", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { if (db.open) db.close(); });

  it("GET /api/messages/:id answers a cross-host id from the lane port: no outbox handler, no database handle borrowed from one", async () => {
    const id = crossHostMessageId("far-host", "m1");
    const fake = new FakeSeatMessages(new Map([[messageId(id), "received"]]));
    const app = createApp({ ...createTestApp(db).appDependencies, seatMessages: fake });
    const res = await app.request(`/api/messages/${id}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id, state: "received" });
  });

  it("the same route says not found for a cross-host id the lane does not know (the port's own answer, not an absent outbox)", async () => {
    const app = createApp({ ...createTestApp(db).appDependencies, seatMessages: new FakeSeatMessages(new Map()) });
    const res = await app.request(`/api/messages/${crossHostMessageId("far-host", "unknown")}`);
    expect(res.status).toBe(404);
  });

  it("with no lane wired the route says the outbox is unavailable, as it did without an outbox", async () => {
    const res = await createApp({ ...createTestApp(db).appDependencies }).request(`/api/messages/${crossHostMessageId("far-host", "m1")}`);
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
    expect(sqliteConnectionOf(custody).sharesConnectionWith(db)).toBe(true);
    expect(sqliteConnectionOf(custody).sharesConnectionWith(other)).toBe(false);
  });

  it("the queue repository refuses a custody on another connection and accepts one on its own", () => {
    const repo = composeQueueRepository(db, createTestApp(db).eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    expect(() => { repo.attachOutbox(new OutboxHandler(other), testOutboxPorts(db).seatDirectory); }).toThrow(QueueRepositoryError);
    expect(() => { repo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory); }).not.toThrow();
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
    override record(input: OutboxRecordInput, target: TargetNode): OutboxEntry {
      this.recorded.push(input.outboxId ?? "");
      return super.record(input, target);
    }
  }

  it("a message accepted by the ledger is written through the custody it was given, not one it builds from its database", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const spy = new SpyCustody(db);
      composeMessageLedger(db, spy).accept({ messageClass: "content", id: "ledger-port-1", seat: "worker@r", sender: "lead@r", body: "x", identityProvenance: "transport:v1" }, targetNode.noLocalNode());
      expect(spy.recorded).toEqual(["ledger-port-1"]);
    } finally { db.close(); }
  });

  it("S22 (workspaces-pocg.9): domain/seat-messaging/message-ledger.ts holds zero runInTransaction identifiers and uses the acceptMessage decider port", () => {
    const full = fileURLToPath(new URL("../src/domain/seat-messaging/message-ledger.ts", import.meta.url));
    const sf = ts.createSourceFile(full, readFileSync(full, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const ids: Set<string> = new Set();
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) ids.add(node.text);
      ts.forEachChild(node, visit);
    };
    visit(sf);
    expect(ids.has("runInTransaction")).toBe(false);
    expect(ids.has("acceptMessage")).toBe(true);
    expect(ids.has("decideMessageAcceptance")).toBe(true);
  });

  it("S22: in-memory MessageLedgerStorage drives accept decider (new, idempotent repeat, conflict, freezeBody, no_table) without SQLite", () => {
    const rows: Map<string, PriorAcceptedMessage> = new Map();
    const recorded: OutboxRecordInput[] = [];
    let acceptCalls = 0;
    const memStorage: MessageLedgerStorage = {
      hasTable: true,
      acceptMessage(id, decide) {
        acceptCalls++;
        const decision: AcceptDecision = decide(rows.get(id));
        if (decision.kind === "record") {
          recorded.push(decision.entry);
          rows.set(id, { messageClass: "content",
            body: decision.entry.body,
            destinationSession: decision.entry.destinationSession,
            senderSession: decision.entry.senderSession,
          });
        }
        return decision.outcome;
      },
    };
    const unusedOutbox: MessageLedgerOutbox = {
      getById: () => null,
      claimDelivery: () => { throw new Error("unexpected"); },
      finalizeClaimed: () => { throw new Error("unexpected"); },
      releaseDelivery: () => { throw new Error("unexpected"); },
      returnToPending: () => { throw new Error("unexpected"); },
      markDelivered: () => { throw new Error("unexpected"); },
      markIndeterminate: () => { throw new Error("unexpected"); },
      markFailed: () => { throw new Error("unexpected"); },
      closeMessageState: () => { throw new Error("unexpected"); },
    };
    const ledger = new MessageLedger(memStorage, unusedOutbox);
    const base = { id: "m-s22-1", seat: "worker@r", sender: "lead@r", body: "hello", identityProvenance: "transport:v1", messageClass: "content" as const };
    expect(ledger.accept(base, targetNode.noLocalNode())).toEqual({ kind: "accepted", id: "m-s22-1", body: "hello" });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.messageState).toBe("accepted");
    // Identical repeat reuses prior without re-recording
    expect(ledger.accept(base, targetNode.noLocalNode())).toEqual({ kind: "accepted", id: "m-s22-1", body: "hello" });
    expect(recorded).toHaveLength(1);
    // Body mismatch without freezeBody is a conflict
    expect(ledger.accept({ ...base, body: "changed" }, targetNode.noLocalNode())).toEqual({ kind: "conflict", id: "m-s22-1" });
    // freezeBody returns prior body verbatim
    expect(ledger.accept({ ...base, body: "changed", freezeBody: true }, targetNode.noLocalNode())).toEqual({ kind: "accepted", id: "m-s22-1", body: "hello" });
    expect(acceptCalls).toBe(4);

    // hasTable=false short-circuits to no_table without calling acceptMessage
    let noTableCalls = 0;
    const noTableLedger = new MessageLedger({ hasTable: false, acceptMessage: () => { noTableCalls++; throw new Error("should not call"); } }, unusedOutbox);
    expect(noTableLedger.accept(base, targetNode.noLocalNode())).toEqual({ kind: "no_table", id: "m-s22-1", body: "hello" });
    expect(noTableCalls).toBe(0);
  });
});

describe("a class that runs custody calls inside its own transaction refuses a custody on another connection (verify-sec2 F1)", () => {
  let db: Database.Database;
  let other: Database.Database;
  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); other = createDb(); migrate(other, ALL_MIGRATIONS); });
  afterEach(() => { db.close(); other.close(); });

  it("MessageLedger refuses a custody built on another database, and accepts one on its own (control)", () => {
    expect(() => composeMessageLedger(db, new OutboxHandler(other))).toThrow(/SAME database connection/);
    expect(() => composeMessageLedger(db, new OutboxHandler(db))).not.toThrow();
  });

  it("MessageLedger's refusal is at construction: nothing is written to either database", () => {
    try { composeMessageLedger(db, new OutboxHandler(other)); } catch { /* refused */ }
    expect((other.prepare("SELECT COUNT(*) AS n FROM outbox_entries").get() as { n: number }).n).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS n FROM outbox_entries").get() as { n: number }).n).toBe(0);
  });

  const nativeDeps = (d: Database.Database, outbox: OutboxCustody): NativeInboxDeps => ({
    clock: systemClock,
    monotonicClock: { nowMs: () => Date.now() },
    endpoints: new SqliteNativeEndpoints(d), sessionNames: new SqliteSessionNameLookup(d), seatDirectory: testOutboxPorts(d).seatDirectory, eventLog: new SqliteRigEventLog(d), outbox, enabled: () => false, panePid: () => Promise.resolve(null), listProcesses: () => Promise.resolve([]), socketExists: () => false,
    write: () => Promise.resolve("none"), fileIncludes: () => false, probeBinary: () => Promise.resolve({ version: "0", literal: true, replacedSinceStart: false }),
    liveGeneration: () => null,
  });

  it("ClaudeNativeInbox refuses a custody built on another database, and accepts one on its own (control)", () => {
    expect(() => { assertNativeInboxConnections(db, nativeDeps(db, new OutboxHandler(other))); }).toThrow(/SAME database connection/);
    expect(() => { assertNativeInboxConnections(db, nativeDeps(db, new OutboxHandler(db))); }).not.toThrow();
  });
});

describe("both transport routes, with an outbox and no seatMessages dep, answer as the original base did, on the outbox's own connection (verify-sec2 F3, F4)", () => {
  // Original base 102eb7946, measured by verify-sec2 on both routes: no outbox 503; an outbox on the app's connection 200; an outbox on ANOTHER
  // connection 200 (the routes built a MessageStore over the outbox's own database). createApp accepts the split composition, so it is reachable.
  let db: Database.Database;
  let other: Database.Database;
  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); other = createDb(); migrate(other, ALL_MIGRATIONS); });
  afterEach(() => { if (db.open) db.close(); if (other.open) other.close(); });

  // These calls carry no seat identity: from a trusted peer (in-process here) they are the person at the shell (workspaces-06u5: no bearer).
  const post = (app: ReturnType<typeof createApp>, path: string) =>
    app.request(`/api/transport/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "test" }) });
  const seed = (outbox: OutboxHandler, id: string) => outbox.record({ messageClass: "content",
    outboxId: id, senderSession: "lead@r", destinationSession: "worker@r", body: "x", identityProvenance: "transport:v1", messageState: "accepted", lane: null,
  }, targetNode.noLocalNode());
  const stateIn = (d: Database.Database, id: string) => (d.prepare("SELECT message_state AS s FROM outbox_entries WHERE outbox_id = ?").get(id) as { s: string } | undefined)?.s;

  it("no outbox and no lane dep: both routes answer 503 (unchanged from the base)", async () => {
    const app = createApp({ ...createTestApp(db).appDependencies });
    expect((await post(app, "cancel-redeliveries/worker@r")).status).toBe(503);
    expect((await post(app, "cancel-message/worker@r/m-f4-0")).status).toBe(503);
  });

  for (const [label, outboxDb] of [["the app's own connection", () => db], ["ANOTHER connection (a split composition)", () => other]] as const) {
    it(`an outbox on ${label}: cancel-redeliveries answers 200 with nothing cancelled, as the base did`, async () => {
      const app = createApp({ ...createTestApp(db).appDependencies, outboxHandler: new OutboxHandler(outboxDb()) });
      const res = await post(app, "cancel-redeliveries/worker@r");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, seat: "worker@r", cancelled: [] });
    });

    it(`an outbox on ${label}: cancel-message cancels the message in THE OUTBOX'S database (the lane is over the outbox's own connection), as the base did`, async () => {
      const target = outboxDb();
      const outbox = new OutboxHandler(target);
      seed(outbox, "m-f4-1");
      const app = createApp({ ...createTestApp(db).appDependencies, outboxHandler: outbox });
      expect(stateIn(target, "m-f4-1"), "positive control: the row is open before the call").toBe("accepted");
      const res = await post(app, "cancel-message/worker@r/m-f4-1");
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await res.json()).toEqual({ ok: true, id: "m-f4-1" });
      expect(stateIn(target, "m-f4-1"), "the row in the outbox's own database was closed").not.toBe("accepted");
      if (target !== db) expect(stateIn(db, "m-f4-1"), "the app's own database never held the row").toBeUndefined();
    });
  }
});

describe("no route borrows the outbox handler's database to build the lane (the handle leak U11a-1 closes)", () => {
  const routesDir = join(fileURLToPath(new URL("../src/routes/", import.meta.url)));
  const files = readdirSync(routesDir).filter((n) => n.endsWith(".ts")).map((n) => ({ n, text: readFileSync(join(routesDir, n), "utf8") }));

  it("the census reads every route file (population printed), and its pattern finds the leak it hunts (positive control)", () => {
    expect(files.length, `route files scanned: ${String(files.length)}`).toBeGreaterThan(30);
    const LEAK = /new MessageStore\(|\boutbox\.db\b|"outboxHandler"[^)]*\)\)?\.db\b/;
    expect(LEAK.test("const store = new MessageStore(outbox.db);")).toBe(true);
    expect(LEAK.test('new MessageStore(c.get("outboxHandler").db)')).toBe(true);
    expect(LEAK.test('const store = c.get("seatMessages");')).toBe(false);
  });

  it("no route builds a MessageStore or reads `.db` off the outbox handler", () => {
    const LEAK = /new MessageStore\(|\boutbox\.db\b|"outboxHandler"[^)]*\)\)?\.db\b/;
    expect(files.filter((f) => LEAK.test(f.text)).map((f) => f.n), `route files scanned: ${String(files.length)}`).toEqual([]);
  });
});

// workspaces-pocg.9 U13a: the message family is built from a raw database handle only by an adapter or a composition root. Positional predicate:
// every .ts under src, minus adapters/ and the two roots, so a new file is covered the day it appears.
describe("no file outside the adapters and the composition roots builds the message family from a database handle (U13a)", () => {
  const srcDir = fileURLToPath(new URL("../src/", import.meta.url));
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []);
  const rel = (f: string) => f.slice(srcDir.length);
  const all = walk(srcDir).map((f) => ({ n: rel(f), text: readFileSync(f, "utf8") }));
  const ROOTS = new Set(["startup.ts", "server.ts"]);
  const BUILD = /new (?:OutboxHandler|SqliteOutboxEntries|MessageStore|MessageLedger|SqliteQueuedMessages)\(|\bMessageStore\.openFor\(/;
  const code = (t: string) => t.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
  const inScope = (n: string) => !n.startsWith("adapters/") && !ROOTS.has(n);

  it("the pattern finds each construction it hunts and not a port name (positive and negative control)", () => {
    expect(BUILD.test("const o = new OutboxHandler(guard.db);")).toBe(true);
    expect(BUILD.test("listQueued(new SqliteQueuedMessages(db), s, 1)")).toBe(true);
    expect(BUILD.test("new MessageLedger(this.db, outbox)")).toBe(true);
    expect(BUILD.test("MessageStore.openFor(name)")).toBe(true);
    expect(BUILD.test("const o = c.get(\"outboxHandler\") as OutboxCustody;")).toBe(false);
  });

  it("the population is the whole tree (printed), and the pattern does find constructions in the exempt files (positive control for the zero)", () => {
    expect(all.length, `files scanned: ${String(all.length)}`).toBeGreaterThan(300);
    const exempt = all.filter((f) => !inScope(f.n) && BUILD.test(code(f.text))).map((f) => f.n);
    expect(exempt.length, `exempt files that construct: ${exempt.join(", ")}`).toBeGreaterThan(0);
  });

  it("the routes construct none of them (routes/seat.ts was the last, with four)", () => {
    const hits = all.filter((f) => f.n.startsWith("routes/") && BUILD.test(code(f.text))).map((f) => f.n);
    expect(hits, `route files scanned: ${String(all.filter((f) => f.n.startsWith("routes/")).length)}`).toEqual([]);
  });

  // The ledger factory is composed at startup; domain consumers hold the injected bundle.
  // pocg.17 moved the classes to adapters/ and handed in the two fallbacks pocg.20 left (queue-repository's pump reader, the RSI outbox source's questions).
  const PENDING: Set<string> = new Set();
  it("outside the routes, only the files still owed to pocg.17 and U13b construct them (the list only falls)", () => {
    const hits = all.filter((f) => inScope(f.n) && !f.n.startsWith("routes/") && BUILD.test(code(f.text))).map((f) => f.n).sort();
    expect(hits.filter((n) => !PENDING.has(n)), "a new construction site outside the pinned list").toEqual([]);
    for (const n of PENDING) expect(hits, `${n} no longer constructs: remove it from PENDING`).toContain(n);
  });
});

describe("the seat routes read the outbox and the open rows through their ports (U13a)", () => {
  const PATH = "/api/seat/queued/worker@r";
  let db: Database.Database;
  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); });
  afterEach(() => { if (db.open) db.close(); });

  it("GET queued answers 503 where the reader is not wired", async () => {
    const app = createApp({ ...createTestApp(db).appDependencies, outboxHandler: new OutboxHandler(db) });
    const res = await app.request(PATH);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Queued messages unavailable" });
  });

  it("GET queued still answers the outbox as unavailable first, and lists once both are wired (control)", async () => {
    const bare = createApp({ ...createTestApp(db).appDependencies });
    expect(await (await bare.request(PATH)).json()).toEqual({ error: "Outbox unavailable" });
    const wired = createApp({ ...createTestApp(db).appDependencies, outboxHandler: new OutboxHandler(db), queuedMessages: new SqliteQueuedMessages(db) });
    expect((await wired.request(PATH)).status).toBe(200);
  });
});

describe("the six consumers verify-sec2 named hold the ports, not the classes (F2)", () => {
  const SIX = ["routes/queue.ts", "domain/claude-native-inbox.ts", "domain/terminal/hc-unsettled-health.ts", "domain/terminal/hc-unsettled-sweep.ts", "domain/seat-messaging/hand-off.ts", "domain/seat-messaging/message-health.ts"];
  const CLASS = /\b(OutboxHandler|MessageStore)\b(?!Error)/;

  it("the pattern finds a class name and not a port name (positive and negative control)", () => {
    expect(CLASS.test("outbox: OutboxHandler;")).toBe(true);
    expect(CLASS.test("private readonly store: MessageStore,")).toBe(true);
    expect(CLASS.test("outbox: OutboxCustody; store: SeatMessages")).toBe(false);
  });

  it("none of the six names the OutboxHandler or MessageStore class in code (population printed)", () => {
    const hits = SIX.map((f) => ({ f, lines: readFileSync(fileURLToPath(new URL(`../src/${f}`, import.meta.url)), "utf8").split("\n")
      .filter((l) => CLASS.test(l) && !/^\s*(\/\/|\*|\/\*)/.test(l)) }))
      .filter((x) => x.lines.length > 0);
    expect(hits, `files scanned: ${String(SIX.length)}`).toEqual([]);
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

  it("startup.ts builds the open-rows reader on its own database and hands it to the server deps (U13a; pinned as text for the same reason)", () => {
    const WIRED = /seatMessages,\s*queuedMessages: new SqliteQueuedMessages\(db\),/;
    expect(WIRED.test("    seatMessages,\n    queuedMessages: new SqliteQueuedMessages(db),\n")).toBe(true);     // positive control
    expect(WIRED.test("    seatMessages,\n    shadowCapture: shadow.capture,\n")).toBe(false);                   // negative control
    expect(WIRED.test(startup)).toBe(true);
  });
});

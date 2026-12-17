import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFromDate } from "./helpers/clock-from-date.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
// workspaces-7w59 (c): a seat blocked by a pause that ends only when someone acts is pushed to its senders and the human inbox, once per head.
import type Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { BlockedSeatNotices, NOTICE_PAUSES, type BlockedSeatNote } from "../src/domain/seat-messaging/blocked-seat-notice.js";
import { SeatMessagingHealthSource } from "../src/domain/seat-messaging/message-health.js";
import { NO_SEAT_MESSAGING_PORTS } from "../src/domain/seat-messaging/pump-ports.js";
import type { OpenSeatSummary } from "../src/domain/seat-messaging/message-store.js";
import { QueueBlockedSeatTeller, blockedSeatQitemId } from "../src/domain/seat-messaging/seat-directory.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { instantOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

const T0 = Date.parse("2031-03-04T09:00:00.000Z");
const AFTER = 15 * 60_000;
const HUMAN = "human@kernel";

function summary(over: Partial<OpenSeatSummary> = {}): OpenSeatSummary {
  return {
    seat: "cos@eztrack", open: 21, farUnboundCount: 0, headId: "m-head", oldestAcceptedAt: new Date(T0).toISOString() as OpenSeatSummary["oldestAcceptedAt"],
    oldestAcceptedAtText: new Date(T0).toISOString(), headAcceptedAt: new Date(T0).toISOString() as OpenSeatSummary["headAcceptedAt"], headAcceptedAtText: new Date(T0).toISOString(), attempts: 3, pauseReason: "long_no_socket", lastRefusal: "socket_missing", state: "attempting", ...over,
  };
}

describe("blocked-seat notices (the domain)", () => {
  let seats: OpenSeatSummary[];
  let senders: Record<string, string[]>;
  let told: BlockedSeatNote[];
  let now: number;
  let failing: boolean;
  const notices = () => new BlockedSeatNotices({
    store: { openBySeat: () => seats, sendersWaiting: (seat) => senders[seat] ?? [] },
    teller: { tell: (note) => { if (failing) return Promise.reject(new Error("queue down")); told.push(note); return Promise.resolve(); } },
    human: HUMAN, afterMs: AFTER, clock: { now: () => instantOf(new Date(now)) }, log: () => undefined,
  });
  beforeEach(() => {
    seats = [summary()];
    senders = { "cos@eztrack": ["impl@eztrack", "qa@eztrack", "impl@eztrack"] };
    told = [];
    now = T0 + AFTER + 60_000;
    failing = false;
  });

  it("past the wait, tells each distinct sender once and the human inbox, naming the head, the pause and the socket's refusal", async () => {
    await notices().pass();
    expect(told.map((n) => n.destination)).toEqual(["impl@eztrack", "qa@eztrack", HUMAN]);
    expect(told.map((n) => n.toHuman)).toEqual([false, false, true]);
    for (const note of told) {
      expect(note).toMatchObject({ seat: "cos@eztrack", headId: "m-head", pauseReason: "long_no_socket", socketRefusal: "socket_missing", open: 21, since: new Date(T0).toISOString() });
    }
  });

  it("at exactly the wait, tells (the wait is the age health calls stuck, inclusive)", async () => {
    now = T0 + AFTER;
    await notices().pass();
    expect(told.map((n) => n.destination)).toEqual(["impl@eztrack", "qa@eztrack", HUMAN]);
  });

  it("before the wait, tells nobody", async () => {
    now = T0 + AFTER - 1_000;
    await notices().pass();
    expect(told).toEqual([]);
  });

  for (const reason of [null, "busy", "guard_held", "blocked", "draft", "runner_held", "lane_held"]) it(`a pause that ends by itself or is a person's (${reason ?? "null"}) tells nobody`, async () => {
    seats = [summary({ pauseReason: reason })];
    await notices().pass();
    expect(told).toEqual([]);
  });

  it("every pause that needs someone to act is told", async () => {
    for (const reason of ["long_no_socket", "agent_absent", "seat_stopped", "screen_unreadable", "far_not_gated"]) {
      told = [];
      seats = [summary({ pauseReason: reason, headId: `m-${reason}` })];
      await notices().pass();
      expect(told.length, reason).toBe(3);
    }
    expect([...NOTICE_PAUSES].sort()).toEqual(["agent_absent", "far_not_gated", "long_no_socket", "screen_unreadable", "seat_stopped"]);
  });

  it("the same head is told once across passes; a new head is told again", async () => {
    const n = notices();
    await n.pass();
    await n.pass();
    expect(told).toHaveLength(3);
    seats = [summary({ headId: "m-next" })];
    await n.pass();
    expect(told).toHaveLength(6);
    expect(told.slice(3).every((note) => note.headId === "m-next")).toBe(true);
  });

  it("a head whose pause reads otherwise for a pass (an attempt in flight) is not told again when it is back", async () => {
    const n = notices();
    await n.pass();
    seats = [summary({ pauseReason: null, state: "attempting" })];
    await n.pass();
    seats = [summary()];
    await n.pass();
    expect(told).toHaveLength(3);
  });

  it("the blocked seat itself and the human inbox, as senders, are not told as senders", async () => {
    senders = { "cos@eztrack": ["cos@eztrack", HUMAN, "impl@eztrack"] };
    await notices().pass();
    expect(told.map((n) => n.destination)).toEqual(["impl@eztrack", HUMAN]);
  });

  it("a notice the teller could not carry is tried again on the next pass, and the pass does not throw", async () => {
    const n = notices();
    failing = true;
    await expect(n.pass()).resolves.toBeUndefined();
    expect(told).toEqual([]);
    failing = false;
    await n.pass();
    expect(told).toHaveLength(3);
  });
});

describe("blocked-seat notices (the store and the queue)", () => {
  let db: Database.Database;
  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); });
  const queue = () => composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: (s: string) => s.endsWith("@ok") || s === HUMAN });

  it("the store names who sent the seat's open messages, each once, oldest first, and no one whose message ended", () => {
    const store = new MessageStore(db);
    for (const [id, sender] of [["a", "qa@r"], ["b", "lead@r"], ["c", "qa@r"], ["d", "ux@r"]] as const) store.accept({ messageClass: "content", id: messageId(id), seat: "dev@r", sender, body: "x" }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), "dev@r"));
    store.accept({ messageClass: "content", id: messageId("e"), seat: "other@r", sender: "ops@r", body: "x" }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), "other@r"));
    db.prepare("UPDATE outbox_entries SET message_state = 'received' WHERE outbox_id = 'd'").run();
    expect(store.sendersWaiting("dev@r")).toEqual(["qa@r", "lead@r"]);
    expect(store.sendersWaiting("nobody@r")).toEqual([]);
  });

  const note = (over: Partial<BlockedSeatNote> = {}): BlockedSeatNote => ({
    seat: "cos@ok", headId: "m-head", destination: "lead@ok", toHuman: false, pauseReason: "long_no_socket", socketRefusal: "claude_pid_dead", open: 21,
    since: "2031-03-04T09:00:00.000Z", ...over,
  });
  const items = () => db.prepare("SELECT qitem_id, destination_session, source_session, body, summary FROM queue_items ORDER BY rowid").all() as Record<string, string | null>[];

  it("names an urgent head and its own acceptance time when an older routine message waits behind it", async () => {
    const store = new MessageStore(db);
    const target = targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), "cos@ok");
    store.accept({ messageClass: "content", id: messageId("routine"), seat: "cos@ok", sender: "lead@ok", body: "old" }, target);
    store.accept({ messageClass: "content", id: messageId("urgent"), seat: "cos@ok", sender: "lead@ok", body: "new", urgency: "urgent" }, target);
    db.prepare("UPDATE outbox_entries SET ts_dispatched = ? WHERE outbox_id = ?").run("2031-03-04T09:00:00.000Z", "routine");
    db.prepare("UPDATE outbox_entries SET ts_dispatched = ?, message_pause_reason = ? WHERE outbox_id = ?")
      .run("2031-03-04T09:01:00.000Z", "seat_stopped", "urgent");
    await new BlockedSeatNotices({ store, teller: new QueueBlockedSeatTeller(queue()), human: HUMAN, clock: { now: () => instantOf(new Date(T0 + AFTER + 60_000)) } }).pass();
    const body = items()[0]?.["body"];
    expect(body).toContain("head (urgent, accepted 2031-03-04T09:01:00.000Z)");
    expect(body).not.toContain("oldest (urgent");
    db.prepare("UPDATE outbox_entries SET message_pause_reason = NULL WHERE outbox_id = ?").run("urgent");
    const health = new SeatMessagingHealthSource(store, NO_SEAT_MESSAGING_PORTS, clockFromDate(() => new Date(T0 + AFTER + 60_000))).coverage();
    expect(health.flatMap((row) => "reason" in row ? [row.reason] : []).join(" ")).toContain("head urgent, 15 min");
  });

  it("one queue item per (head, destination), from the daemon, saying what waits, why, and how to see it; a repeat is the same item", async () => {
    const teller = new QueueBlockedSeatTeller(queue());
    await teller.tell(note());
    await teller.tell(note());
    await teller.tell(note({ destination: HUMAN, toHuman: true }));
    const rows = items();
    expect(rows.map((r) => [r["qitem_id"], r["destination_session"], r["source_session"]])).toEqual([
      [blockedSeatQitemId("m-head", "lead@ok"), "lead@ok", "daemon@kernel"],
      [blockedSeatQitemId("m-head", HUMAN), HUMAN, "daemon@kernel"],
    ]);
    for (const row of rows) {
      expect(row["body"]).toContain("21 message(s) to cos@ok");
      expect(row["body"]).toContain("m-head");
      expect(row["body"]).toContain("long_no_socket (socket: claude_pid_dead)");
      expect(row["body"]).toContain("rig seat queued cos@ok");
    }
    expect(must(rows[1])["summary"]).toContain("cos@ok");
  });

  it("a notice whose refusal means the registered Claude process is gone says the endpoint is lost; another refusal does not (workspaces-7w59 d)", async () => {
    const teller = new QueueBlockedSeatTeller(queue());
    await teller.tell(note({ headId: "m-lost", socketRefusal: "claude_pid_dead" }));
    await teller.tell(note({ headId: "m-other", socketRefusal: "no_endpoint" }));
    const [lost, other] = items();
    expect(must(lost)["body"]).toContain("long_no_socket (socket: claude_pid_dead); its endpoint is lost");
    expect(must(lost)["body"]).toContain("comes back when OpenRig launches the seat again");
    expect(must(other)["body"]).toContain("long_no_socket (socket: no_endpoint)");
    expect(must(other)["body"]).not.toContain("endpoint is lost");
  });

  it("a seat whose live Claude lacks the accept setting is not called lost: the notice says the endpoint is live but lacks the setting (workspaces-7w59 N1)", async () => {
    const teller = new QueueBlockedSeatTeller(queue());
    await teller.tell(note({ headId: "m-accept", socketRefusal: "seat_lacks_accept_setting" }));
    const [row] = items();
    expect(must(row)["body"]).toContain("long_no_socket (socket: seat_lacks_accept_setting); its endpoint is live, but the Claude process running there was launched without the accept setting");
    expect(must(row)["body"]).not.toContain("endpoint is lost");
    expect(must(row)["body"]).not.toContain("is gone");
  });

  it("the human inbox's item is read, not woken: it is never nudged; a sender's item is", async () => {
    const woken: string[] = [];
    const send = (session: string) => { woken.push(session); return Promise.resolve({ ok: true, verified: true }); };
    const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: (r: string) => r.endsWith("@ok") || r === HUMAN, transport: { send } });
    const teller = new QueueBlockedSeatTeller(repo);
    await teller.tell(note());
    await teller.tell(note({ destination: HUMAN, toHuman: true }));
    expect(items().map((r) => r["destination_session"])).toEqual(["lead@ok", HUMAN]);  // control: both items exist
    expect(woken).toEqual(["lead@ok"]);
  });

  it("a sender no queue can reach, or on a rig this host does not know, gets nothing and is no error", async () => {
    const teller = new QueueBlockedSeatTeller(queue());
    for (const destination of ["unknown", "watchdog@system", "daemon@kernel", "lead@elsewhere"]) await teller.tell(note({ destination }));
    expect(items()).toEqual([]);
  });

  it("the id differs by head and by destination", () => {
    expect(new Set([blockedSeatQitemId("a", "x@r"), blockedSeatQitemId("b", "x@r"), blockedSeatQitemId("a", "y@r")]).size).toBe(3);
  });
});

// The notices are constructed deep in startup, which no test constructs: a dropped line would ship a silent pass, so the enable path is pinned at source.
describe("blocked-seat notices (the wiring)", () => {
  const src = readFileSync(fileURLToPath(new URL("../src/startup.ts", import.meta.url)), "utf-8");
  it("startup builds them over the real store, the queue teller and the local human inbox, and runs a pass on a timer", () => {
    expect(src).toMatch(/new BlockedSeatNotices\(\{\s*store: seatMessages, teller: new QueueBlockedSeatTeller\(queueRepoInstance\), human: LOCAL_HUMAN_INBOX_ADDRESS,/);
    expect(src).toMatch(/setInterval\(\(\) => \{ blockedSeatNotices\.pass\(\)\.catch\(/);
  });
});

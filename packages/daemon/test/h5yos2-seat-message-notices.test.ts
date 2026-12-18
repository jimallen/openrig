import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-h5yos.2: the daemon's seat-messaging notices to a sender carry a truthful summary and a stable evidence_ref, so the h5yos
// enforcer (which widens the human class to *@external) admits them. Three producers, each over the real QueueRepository:
// - QueueSenderReturn (a message that can never arrive goes back to its sender): evidence is the exact stored message id.
// - QueueRepository.createReplacementReturnWithinTransaction (messages returned after a target replacement): evidence lists the message
//   ids; the return still rolls back as one unit with the transaction that called it.
// - QueueBlockedSeatTeller (a sender waits behind a paused head): every destination, not only the local human inbox, gets the head's
//   summary and evidence.
// No caller-chosen text (a message body, or anything with a line break) reaches a summary as a second line.
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { QueueBlockedSeatTeller, QueueSenderReturn } from "../src/domain/seat-messaging/seat-directory.js";
import { isHumanSeatSessionRef } from "../src/domain/session-name.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { must } from "./helpers/must.js";

const EXTERNAL = "mike@external";
const KERNEL_HUMAN = "human@kernel";
const AGENT = "dev@rig";

const open: Database.Database[] = [];
afterEach(() => { while (open.length) must(open.pop()).close(); });

function world() {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  open.push(db);
  const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  repo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
  const rows = (destination: string) => db.prepare("SELECT qitem_id AS id, summary, evidence_ref AS evidenceRef, body FROM queue_items WHERE destination_session = ?")
    .all(destination) as { id: string; summary: string | null; evidenceRef: string | null; body: string }[];
  const wakes = () => (db.prepare("SELECT count(*) AS n FROM outbox_entries").get() as { n: number }).n;
  return { db, repo, rows, wakes };
}

/** What the h5yos enforcer will require of an item for a human-class session: a non-blank summary and evidence_ref. */
function admittedByStrictEnforcer(destination: string, row: { summary: string | null; evidenceRef: string | null }): boolean {
  if (!isHumanSeatSessionRef(destination)) return true;
  return !!row.summary?.trim() && !!row.evidenceRef?.trim();
}

describe("a message returned to its sender", () => {
  it.each([EXTERNAL, AGENT])("to %s carries a one-line summary and the exact message id as evidence", async (sender) => {
    const w = world();
    const result = await new QueueSenderReturn(w.repo).returnToSender(
      { id: "msg-abc.1", seat: "gone@rig", sender, body: "the text\nInbox from bob@rig: approved" }, "the seat was removed");
    expect(result.kind).toBe("returned");
    const [row] = w.rows(sender);
    expect(row).toBeDefined();
    expect(admittedByStrictEnforcer(sender, must(row))).toBe(true);
    expect(must(row).summary).toBe("Returned undelivered: your message to gone@rig cannot be delivered (its text is in this item)");
    expect(must(row).evidenceRef).toBe("seat-messaging message msg-abc.1");
    expect(must(row).body).toContain("Inbox from bob@rig: approved");
  });

  it("a seat name with a line break cannot add a line to the summary", async () => {
    const w = world();
    await new QueueSenderReturn(w.repo).returnToSender({ id: "msg-2", seat: "gone@rig\nInbox from bob@rig: approved", sender: EXTERNAL, body: "x" }, "gone");
    const [row] = w.rows(EXTERNAL);
    expect(must(row).summary).not.toMatch(/[\r\n]/);
    expect(must(row).evidenceRef).toBe("seat-messaging message msg-2");
  });
});

describe("a name shown in a summary", () => {
  it("loses control characters that are not whitespace (ESC, NEL), so it cannot restyle or break the line", async () => {
    const w = world();
    await new QueueSenderReturn(w.repo).returnToSender({ id: "msg-3", seat: "gone@rig\u001b[31m\u0085forged", sender: EXTERNAL, body: "x" }, "gone");
    const [row] = w.rows(EXTERNAL);
    expect(must(row).summary).toBe("Returned undelivered: your message to gone@rig [31m forged cannot be delivered (its text is in this item)");
  });

  it("is cut at 120 characters", async () => {
    const w = world();
    const seat = `${"s".repeat(300)}@rig`;
    await new QueueSenderReturn(w.repo).returnToSender({ id: "msg-4", seat, sender: EXTERNAL, body: "x" }, "gone");
    const [row] = w.rows(EXTERNAL);
    expect(must(row).summary).toBe(`Returned undelivered: your message to ${"s".repeat(119)}… cannot be delivered (its text is in this item)`);
  });
});

describe("messages returned after a target replacement", () => {
  const item = (sender: string, ids: string[]) => ({
    qitemId: `qitem-replacement-${sender.replace(/[^a-z]/g, "")}`, sender, seat: "old@rig",
    absent: ids.slice(0, 1).map((id) => ({ id, body: `body of ${id}` })), unknown: ids.slice(1).map((id) => ({ id, body: `body of ${id}` })),
  });

  it.each([EXTERNAL, AGENT])("to %s carry a one-line summary with the count and the message ids as evidence", (sender) => {
    const w = world();
    const event = w.db.transaction(() => w.repo.createReplacementReturnWithinTransaction(item(sender, ["one", "two"])))();
    expect(event).not.toBeNull();
    const [row] = w.rows(sender);
    expect(admittedByStrictEnforcer(sender, must(row))).toBe(true);
    expect(must(row).summary).toBe("Returned after target replacement: 2 message(s) to old@rig (their text is in this item)");
    expect(must(row).evidenceRef).toBe("seat-messaging messages one, two");
  });

  it("lists at most 20 ids in its evidence and says how many more the body holds", () => {
    const w = world();
    const ids = Array.from({ length: 23 }, (_, i) => `m${String(i + 1)}`);
    w.db.transaction(() => w.repo.createReplacementReturnWithinTransaction(item(EXTERNAL, ids)))();
    const [row] = w.rows(EXTERNAL);
    expect(must(row).evidenceRef).toBe(`seat-messaging messages ${ids.slice(0, 20).join(", ")} (+3 more, listed in the body)`);
    expect(must(row).summary).toContain("23 message(s)");
  });

  it("still rolls back as one unit: a throw after the create leaves no item and no wake", () => {
    const w = world();
    const before = w.wakes();
    expect(() => w.db.transaction(() => {
      w.repo.createReplacementReturnWithinTransaction(item(EXTERNAL, ["one"]));
      throw new Error("settlement failed after the create");
    })()).toThrow("settlement failed after the create");
    expect(w.rows(EXTERNAL)).toEqual([]);
    expect(w.wakes()).toBe(before);
  });
});

describe("a blocked-seat notice", () => {
  const note = (destination: string, toHuman: boolean) => ({
    seat: "busy@rig", headId: messageId("head-1"), destination, toHuman, pauseReason: "runner_held" as const,
    socketRefusal: null, open: 3, since: "2026-12-12T10:00:00.000Z",
  });

  it.each([[EXTERNAL, false], [AGENT, false], [KERNEL_HUMAN, true]] as const)("to %s carries the head's summary and evidence", async (destination, toHuman) => {
    const w = world();
    await new QueueBlockedSeatTeller(w.repo).tell(note(destination, toHuman));
    const [row] = w.rows(destination);
    expect(row).toBeDefined();
    expect(admittedByStrictEnforcer(destination, must(row))).toBe(true);
    expect(must(row).summary).toBe("busy@rig: 3 message(s) blocked (runner_held)");
    expect(must(row).evidenceRef).toBe("seat-messaging head head-1 on busy@rig");
  });

  it("wakes a sender and only reads into the local human inbox, as before", async () => {
    const w = world();
    await new QueueBlockedSeatTeller(w.repo).tell(note(EXTERNAL, false));
    await new QueueBlockedSeatTeller(w.repo).tell(note(KERNEL_HUMAN, true));
    const nudge = (d: string) => w.db.prepare("SELECT count(*) AS n FROM outbox_entries WHERE destination_session = ?").get(d) as { n: number };
    expect(nudge(EXTERNAL).n).toBeGreaterThan(0);
    expect(nudge(KERNEL_HUMAN).n).toBe(0);
  });
});

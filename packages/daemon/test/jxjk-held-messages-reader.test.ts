import { DeliveryAttributionLedger } from "../src/domain/seat-messaging/delivery-attribution.js";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteQueuedMessages } from "../src/adapters/sqlite-queued-messages.js";
import { createApp } from "../src/server.js";
import { createTestApp } from "./helpers/test-app.js";

// workspaces-jxjk: the typing guard's held messages show their bodies only to the seat they are held for (the 4lga reader rule,
// domain/message-body-access.ts). threat: in scope a seat's own CLI or a cooperative peer reading another seat's held bodies through
// GET /api/seat/held-messages/:seatRef (list and ?id=) or the entry POST /api/seat/retire-held-message returns; out of scope a forged
// X-OpenRig-Session header and any remote reader (reads open on the tailnet by Jim's design, 2026-11-26). The caller is the
// X-OpenRig-Session header; the seat is the guard's target session for :seatRef.

const OWNER = "worker@test";
// A body text found nowhere else in a response, built at runtime (no credential-shaped literal).
const SECRET = ["jxjk", "held", "body", "41c9"].join("-");

function fixture() {
  const db = new Database(":memory:"); migrate(db, ALL_MIGRATIONS);
  db.exec(`INSERT INTO rigs(id,name) VALUES ('rig','test');
    INSERT INTO nodes(id,rig_id,logical_id) VALUES ('a','rig','worker'),('b','rig','sibling');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('ba','a','worker@test','%1'),('bb','b','sibling@test','%2');
    INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('ga','a',1,'g1','fresh'),('gb','b',1,'g2','fresh');
    INSERT INTO sessions(id,node_id,session_name,status) VALUES ('sa','a','worker@test','running'),('sb','b','sibling@test','running');`);
  const guard = new SeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
  const tmux = new TmuxAdapter(() => Promise.resolve(""));
  tmux.deliveryGuard = guard;
  const outbox = new OutboxHandler(db, new DeliveryAttributionLedger());
  const setup = createTestApp(db, { tmux });
  const app = createApp({ ...setup, outboxHandler: outbox, seatMessages: new MessageStore(db, new DeliveryAttributionLedger()), queuedMessages: new SqliteQueuedMessages(db) });
  outbox.retain({ outboxId: "held-1", senderSession: "lead@test", destinationSession: OWNER, body: `${SECRET}-1` }, guard.target("a"));
  outbox.retain({ outboxId: "held-2", senderSession: "lead@test", destinationSession: OWNER, body: `${SECRET}-2` }, guard.target("a"));
  const send = (method: "GET" | "POST", path: string, session: string | null, body?: unknown) => app.request(path, {
    method,
    headers: { "content-type": "application/json", ...(session ? { "x-openrig-session": session } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { send };
}

const LIST = `/api/seat/held-messages/${encodeURIComponent(OWNER)}`;
const ONE = `${LIST}?id=held-1`;
// Readers that are not the seat: another seat that sent the messages, a seat of the same rig, the operator seat, no seat at all.
const OTHERS: Array<[string, string | null]> = [["the sender", "lead@test"], ["a seat of the same rig", "sibling@test"], ["the operator seat", "operator@kernel"], ["no seat", null]];

describe("workspaces-jxjk: held messages show their bodies only to the seat they are held for", () => {
  it("the seat itself reads every held body, in the list and by id", async () => {
    const f = fixture();
    const list = await f.send("GET", LIST, OWNER);
    expect(list.status).toBe(200);
    const page = await list.json() as { items: Array<{ outboxId: string; body?: string; bodyWithheld?: unknown }>; total: number };
    expect(page.total).toBe(2);
    expect(page.items.map((r) => r.body)).toEqual([`${SECRET}-1`, `${SECRET}-2`]);
    expect(page.items.some((r) => "bodyWithheld" in r)).toBe(false);
    const one = await f.send("GET", ONE, OWNER);
    expect(one.status).toBe(200);
    expect((await one.json() as { entry: { body?: string } }).entry.body).toBe(`${SECRET}-1`);
  });

  it.each(OTHERS)("the list withholds every body from %s, keeps the rows and marks them", async (_who, reader) => {
    const f = fixture();
    const res = await f.send("GET", LIST, reader);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(SECRET);
    const page = JSON.parse(text) as { items: Array<Record<string, unknown>>; total: number };
    expect(page.total).toBe(2);
    expect(page.items.map((r) => r["outboxId"])).toEqual(["held-1", "held-2"]);
    for (const row of page.items) {
      expect(row).not.toHaveProperty("body");
      expect(row["bodyWithheld"]).toEqual({ shownOnlyTo: OWNER });
    }
  });

  it.each(OTHERS)("by id, the entry's body is withheld from %s and marked", async (_who, reader) => {
    const f = fixture();
    const res = await f.send("GET", ONE, reader);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(SECRET);
    const { entry } = JSON.parse(text) as { entry: Record<string, unknown> };
    expect(entry["outboxId"]).toBe("held-1");
    expect(entry).not.toHaveProperty("body");
    expect(entry["bodyWithheld"]).toEqual({ shownOnlyTo: OWNER });
  });

  it("the seat is the guard's target session, not the reference in the path: a caller naming itself by an alias sees nothing", async () => {
    const f = fixture();
    // "a" is the node id, which the guard resolves to worker@test. A caller that sends "a" as its identity is not the seat.
    const alias = await f.send("GET", "/api/seat/held-messages/a", "a");
    expect(alias.status).toBe(200);
    const text = await alias.text();
    expect(text).not.toContain(SECRET);
    expect((JSON.parse(text) as { items: Array<Record<string, unknown>> }).items.every((r) => (r["bodyWithheld"] as { shownOnlyTo?: string } | undefined)?.shownOnlyTo === OWNER)).toBe(true);
    const seat = await f.send("GET", "/api/seat/held-messages/a", OWNER);
    expect((await seat.json() as { items: Array<{ body?: string }> }).items.map((r) => r.body)).toEqual([`${SECRET}-1`, `${SECRET}-2`]);
  });

  it("retiring a held message returns its body only to the seat; anyone else gets the entry marked", async () => {
    const f = fixture();
    const other = await f.send("POST", `/api/seat/retire-held-message/${encodeURIComponent(OWNER)}/held-1`, "lead@test", { reason: "read" });
    expect(other.status).toBe(200);
    const otherText = await other.text();
    expect(otherText).not.toContain(SECRET);
    expect((JSON.parse(otherText) as { entry: Record<string, unknown> }).entry["bodyWithheld"]).toEqual({ shownOnlyTo: OWNER });
    const own = await f.send("POST", `/api/seat/retire-held-message/${encodeURIComponent(OWNER)}/held-2`, OWNER, { reason: "read" });
    expect(own.status).toBe(200);
    expect((await own.json() as { entry: { body?: string } }).entry.body).toBe(`${SECRET}-2`);
  });
});

import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { instantOf, parseInstant } from "../src/domain/time-values.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { redeliveryLabel } from "../src/domain/seat-messaging/message-store.js";
import { QUEUED_PREVIEW_CHARS } from "../src/domain/seat-messaging/queued-messages.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteQueuedMessages } from "../src/adapters/sqlite-queued-messages.js";
import { createApp } from "../src/server.js";
import { createTestApp } from "./helpers/test-app.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { objectsOf } from "./helpers/json-values.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

/**
 * workspaces-o9o.9: since d0303ca8 `rig send` tells a sender "N queued (seat busy)", but nothing listed those rows: `rig seat held-messages`
 * lists only the typing guard's retained rows. An operator deciding whether to relaunch a seat could not see what waits for it.
 * `GET /api/seat/queued/:seat` lists the seat's open rows (the ones the pump still owes a delivery), in the order the pump takes them.
 */
const SECRET = "sk-" + "Q".repeat(12) + "z".repeat(12); // the transcript policy's sk- pattern; built so no literal key sits in the tree

function fixture() {
  const db = new Database(":memory:"); migrate(db, ALL_MIGRATIONS);
  db.exec(`INSERT INTO rigs(id,name) VALUES ('rig','test');
    INSERT INTO nodes(id,rig_id,logical_id) VALUES ('a','rig','worker'), ('b','rig','lead');
    INSERT INTO rigs(id,name) VALUES ('else','else');
    INSERT INTO nodes(id,rig_id,logical_id) VALUES ('c','else','outsider');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('ba','a','worker@test','%1');
    INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('ga','a',1,'g1','fresh');
    INSERT INTO sessions(id,node_id,session_name,status) VALUES ('sa','a','worker@test','running'), ('sb','b','lead@test','running'), ('sc','c','outsider@else','running');`);
  const guard = composeSeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
  const tmux = new TmuxAdapter(() => Promise.resolve(""));
  tmux.deliveryGuard = guard;
  const outbox = new OutboxHandler(db);
  const setup = createTestApp(db, { tmux });
  const store = new MessageStore(db);
  const app = createApp(stubOf<Parameters<typeof createApp>[0]>({
    ...setup.appDependencies,
    outboxHandler: outbox,
    seatMessages: store,
    queuedMessages: new SqliteQueuedMessages(db),
    settingsStore: stubOf<NonNullable<Parameters<typeof createApp>[0]["settingsStore"]>>({
      resolveOne: () => stubOf<ReturnType<NonNullable<Parameters<typeof createApp>[0]["settingsStore"]>["resolveOne"]>>({ value: "operator@else" }),
    }),
  }));
  const get = async (path: string, headers: Record<string, string> = {}, env?: object) => { const res = await app.request(path, { headers }, env); return { status: res.status, body: await res.json() as Record<string, unknown> }; };
  return { db, guard, outbox, store, get };
}

type Fixture = ReturnType<typeof fixture>;

function seed(f: Fixture): void {
  // Open, content lane.
  f.store.accept({ messageClass: "content", id: messageId("c1"), seat: "worker@test", sender: "lead@test", body: "first content message" }, targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), "worker@test"));
  f.store.accept({ messageClass: "content", id: messageId("c2"), seat: "worker@test", sender: "qa@test", body: `token ${SECRET} inside` }, targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), "worker@test"));
  // c1 (the head while it is the oldest open row) has had one attempt claimed: it is attempting.
  expect(f.store.claimAttempts([must(f.store.headOf("worker@test"))], Date.parse("2031-03-04T10:00:00Z"))).not.toBeNull();
  // Open, startup lane, accepted after c1/c2: the pump takes it first (lowest lane), so the list shows it first.
  f.store.accept({ id: messageId("s1"), seat: "worker@test", sender: "daemon@test", body: "startup packet", messageClass: "lifecycle" }, targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), "worker@test"));
  // Settled: received. Not open.
  f.store.accept({ messageClass: "content", id: messageId("r1"), seat: "worker@test", sender: "lead@test", body: "already arrived" }, targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), "worker@test"));
  f.db.prepare("UPDATE outbox_entries SET message_state = 'received', delivery_state = 'delivered' WHERE outbox_id = 'r1'").run();
  // Guard-retained and not released: held-messages lists it, this does not.
  f.outbox.retain({ messageClass: "content", outboxId: "h1", senderSession: "lead@test", destinationSession: "worker@test", body: "held body" }, f.guard.target("a"));
  // Another seat's open row.
  f.store.accept({ messageClass: "content", id: messageId("o1"), seat: "other@test", sender: "lead@test", body: "not for worker" }, targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), "other@test"));
}

describe("GET /api/seat/queued/:seat lists the rows `rig send` calls queued", () => {
  it("lets a seat read the full text of one waiting message beyond its preview", async () => {
    const f = fixture();
    const body = `${"short words ".repeat(20)}\nEND OF QUEUED MESSAGE`;
    f.store.accept({ messageClass: "content", id: messageId("long-read"), seat: "worker@test", sender: "lead@test", body }, targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), "worker@test"));
    const res = await f.get("/api/seat/queued/worker%40test?id=long-read", { Authorization: "Bearer fixture-terminal-token", "X-OpenRig-Session": "worker@test" });
    expect(res.status).toBe(200);
    expect(res.body["body"]).toBe(body);
    f.db.close();
  });

  // workspaces-06u5 (Jim, 2026-12-03: "Trust the tailnet"; "writes and reads need no token"): the full read needed the terminal bearer
  // (and, with no seat identity, a held bearer: kzjz D2). Now an outside peer is refused by the peer-trust gate, and a trusted plain
  // shell (no seat identity, no bearer) reads the body under the transcript redaction.
  const at = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress, localAddress: "100.64.7.8" } }, outgoing: {} });
  it.each([
    ["no bearer", {}], ["a bearer", { Authorization: "Bearer anything" }],
  ])("an outside peer is refused a full read, with %s, and sees nothing of the body", async (_name, headers) => {
    const f = fixture(); seed(f);
    const res = await f.get("/api/seat/queued/worker%40test?id=c2", headers, at("192.168.1.20"));
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: "outside_tailnet" });
    expect(JSON.stringify(res.body)).not.toContain("inside");
    f.db.close();
  });

  it("a trusted plain shell with no bearer reads the full body, with the secret redacted", async () => {
    const f = fixture(); seed(f);
    const res = await f.get("/api/seat/queued/worker%40test?id=c2", {}, at("100.64.0.9"));
    expect(res.status).toBe(200);
    expect(res.body["body"]).toBe("token [REDACTED] inside");
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    f.db.close();
  });

  it("reads an attempting message and preserves its complete text", async () => {
    const f = fixture(); seed(f);
    const res = await f.get("/api/seat/queued/worker%40test?id=c1", {
      Authorization: "Bearer fixture-terminal-token", "X-OpenRig-Session": "worker@test",
    });
    expect(res.status).toBe(200);
    expect(res.body["body"]).toBe("first content message");
    f.db.close();
  });

  it("keeps the preview listing open and redacted", async () => {
    const f = fixture(); seed(f);
    const listing = await f.get("/api/seat/queued/worker%40test");
    expect(listing.status).toBe(200);
    expect(JSON.stringify(listing.body)).not.toContain(SECRET);
    expect(JSON.stringify(listing.body)).toContain("[REDACTED]");
    f.db.close();
  });

  it.each([
    ["worker@test", 200], ["lead@test", 200], ["operator@else", 200], [null, 200], ["outsider@else", 403],
  ] as const)("full read access for %s", async (actor, status) => {
    const f = fixture(); seed(f);
    const headers: Record<string, string> = { Authorization: "Bearer fixture-terminal-token" };
    if (actor) headers["X-OpenRig-Session"] = actor;
    const res = await f.get("/api/seat/queued/worker%40test?id=c2", headers);
    expect(res.status).toBe(status);
    if (status === 200) {
      expect(JSON.stringify(res.body)).toContain("token [REDACTED] inside");
      expect(JSON.stringify(res.body)).not.toContain(SECRET);
    } else {
      expect(JSON.stringify(res.body)).not.toContain("token [REDACTED] inside");
      expect(JSON.stringify(res.body)).not.toContain(SECRET);
    }
    f.db.close();
  });

  it("lets an unknown-here destination read its own open message", async () => {
    const f = fixture(); seed(f);
    const res = await f.get("/api/seat/queued/other%40test?id=o1", {
      Authorization: "Bearer fixture-terminal-token", "X-OpenRig-Session": "other@test",
    });
    expect(res.status).toBe(200);
    expect(res.body["body"]).toBe("not for worker");
    f.db.close();
  });

  it("returns identical 404 bodies for another seat's id and a missing id", async () => {
    const f = fixture(); seed(f);
    const headers = { Authorization: "Bearer fixture-terminal-token", "X-OpenRig-Session": "worker@test" };
    const other = await f.get("/api/seat/queued/worker%40test?id=o1", headers);
    const missing = await f.get("/api/seat/queued/worker%40test?id=missing", headers);
    expect(other.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(other.body).toEqual(missing.body);
    f.db.close();
  });

  it.each(["o1", "r1", "h1", "missing"])("refuses a non-open or other-seat message %s", async (id) => {
    const f = fixture(); seed(f);
    const headers = { Authorization: "Bearer fixture-terminal-token", "X-OpenRig-Session": "worker@test" };
    const res = await f.get(`/api/seat/queued/worker%40test?id=${id}`, headers);
    expect(res.status).toBe(404);
    for (const body of ["not for worker", "already arrived", "held body"]) expect(JSON.stringify(res.body)).not.toContain(body);
    f.db.close();
  });

  it("lists exactly the seat's open rows, in the pump's order, with sender, time, state and attempts", async () => {
    const f = fixture(); seed(f);
    expect(f.store.headOf("worker@test")?.id).toBe("s1"); // control: the store's own head is the startup row, the order the list must match
    const res = await f.get("/api/seat/queued/worker%40test");
    expect(res.status).toBe(200);
    const items = res.body["items"] as Record<string, unknown>[];
    expect(items.map((i) => i["id"])).toEqual(["s1", "c1", "c2"]);
    expect(res.body["total"]).toBe(3);
    expect(items[1]).toMatchObject({ id: "c1", sender: "lead@test", state: "attempting", attempts: 1 });
    expect(items[2]).toMatchObject({ id: "c2", sender: "qa@test", state: "accepted", attempts: 0 });
    expect(typeof must(items[1])["recordedAt"]).toBe("string");
    f.db.close();
  });

  it("serves each row's dispatch and next-attempt times as the text the store holds, in their own positions (workspaces-pocg.15)", async () => {
    const f = fixture(); seed(f);
    f.db.prepare("UPDATE outbox_entries SET ts_dispatched = ?, next_attempt_at = ? WHERE outbox_id = 'c1'").run("2026-05-04 01:00:00", "2026-05-04 01:05:00");
    const res = await f.get("/api/seat/queued/worker%40test");
    const c1 = must(objectsOf(res.body["items"], "items").find((i) => i["id"] === "c1"));
    expect([c1["recordedAt"], c1["nextAttemptAt"]]).toEqual(["2026-05-04 01:00:00", "2026-05-04 01:05:00"]);
    expect(Object.keys(c1)).toEqual(["id", "sender", "recordedAt", "state", "attempts", "lane", "pauseReason", "lastRefusal", "nextAttemptAt", "previousOccupant", "redeliveryOf", "preview", "bodyBytes", "endpointLost", "waitReason", "ageMs"]);
    expect(c1["waitReason"]).toEqual({ kind: "behind_head", headId: "s1", headPauseReason: null });
    f.db.close();
  });

  it("says per row whether its socket refusal means a lost endpoint, so the CLI need not know the rule (workspaces-7w59 d)", async () => {
    const f = fixture(); seed(f);
    f.store.recordRefusal(messageId("c1"), "claude_not_in_seat_pane");
    f.store.recordRefusal(messageId("c2"), "socket_pid_mismatch");
    const items = (await f.get("/api/seat/queued/worker%40test")).body["items"] as Record<string, unknown>[];
    const byId = new Map(items.map((i) => [i["id"], i]));
    expect(byId.get("c1")).toMatchObject({ lastRefusal: "claude_not_in_seat_pane", endpointLost: true });
    expect(byId.get("c2")).toMatchObject({ lastRefusal: "socket_pid_mismatch", endpointLost: false });
    expect(byId.get("s1")).toMatchObject({ lastRefusal: null, endpointLost: false });
    f.db.close();
  });

  it("a seat whose live Claude lacks the accept setting is listed with endpointLost false (workspaces-7w59 N1)", async () => {
    const f = fixture(); seed(f);
    f.store.recordRefusal(messageId("c1"), "seat_lacks_accept_setting");
    f.store.recordRefusal(messageId("c2"), "claude_pid_dead");  // control: a gone process is still lost
    const items = (await f.get("/api/seat/queued/worker%40test")).body["items"] as Record<string, unknown>[];
    const byId = new Map(items.map((i) => [i["id"], i]));
    expect(byId.get("c1")).toMatchObject({ lastRefusal: "seat_lacks_accept_setting", endpointLost: false });
    expect(byId.get("c2")).toMatchObject({ lastRefusal: "claude_pid_dead", endpointLost: true });
    f.db.close();
  });

  it("previews each body through the transcript redaction, so a secret in a queued message is not shown", async () => {
    const f = fixture(); seed(f);
    const res = await f.get("/api/seat/queued/worker%40test");
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(SECRET);
    const c2 = must((res.body["items"] as Record<string, unknown>[]).find((i) => i["id"] === "c2"));
    expect(c2["preview"]).toBe("token [REDACTED] inside");
    f.db.close();
  });

  it("leaves out the guard's held row until its hold is released, and lists it from then on, as the pump does", async () => {
    const f = fixture(); seed(f);
    expect(f.outbox.heldForNode(mintNodeId("a"), 10).total).toBe(1); // control: the held row is there, and held-messages lists it
    const before = await f.get("/api/seat/queued/worker%40test");
    expect((before.body["items"] as Record<string, unknown>[]).map((i) => i["id"])).not.toContain("h1");
    expect(f.store.adoptHeld(messageId("h1"), instantOf(new Date()), null)).toBe(true);
    const after = await f.get("/api/seat/queued/worker%40test");
    expect((after.body["items"] as Record<string, unknown>[]).map((i) => i["id"])).toEqual(["s1", "c1", "c2", "h1"]);
    f.db.close();
  });

  it("redacts the whole body before cutting it: a secret that straddles the preview's end leaves no part of itself", async () => {
    const f = fixture();
    expect(QUEUED_PREVIEW_CHARS).toBe(120);
    // Short words: a run of 40 or more letters is itself a secret to the transcript policy (its base64 rule), and would be redacted whole.
    const lead = "ab ".repeat(37); // 111 characters
    const body = `${lead}${SECRET} tail`; // the secret starts at 111 and runs past 120
    expect(body.indexOf(SECRET)).toBeLessThan(QUEUED_PREVIEW_CHARS);
    expect(body.indexOf(SECRET) + SECRET.length).toBeGreaterThan(QUEUED_PREVIEW_CHARS);
    f.store.accept({ messageClass: "content", id: messageId("long1"), seat: "worker@test", sender: "lead@test", body }, targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), "worker@test"));
    const res = await f.get("/api/seat/queued/worker%40test");
    const item = must((res.body["items"] as Record<string, unknown>[])[0]);
    expect(item["preview"]).toBe(`${lead}[REDACTE…`); // 119 characters and the ellipsis: the cut lands inside the redaction marker, never inside the secret
    expect(JSON.stringify(res.body)).not.toMatch(/sk-Q|QQQQ|zzzz/);
    expect(item["bodyBytes"]).toBe(Buffer.byteLength(body, "utf8"));
    f.db.close();
  });

  it("names a relaunch's re-delivery row (o9o.7's id shape) and the message it carries; any other id is not one; with the original gone it previews its own body", async () => {
    const f = fixture();
    // Rows of o9o.7's shape whose originals this store no longer keeps: the id still names the original, and the preview falls back to the row's own body.
    const insertCarry = f.db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, delivery_state, message_state, message_id, class, lane, message_pump_owned, ts_dispatched, message_redelivery_of)
      VALUES (?, 'cos@test', 'worker@test', ?, 'pending', 'accepted', ?, 'content', 2, 1, '2031-03-04T09:00:00.000Z', ?)`);
    // The persisted provenance (migration 134), as the carry path writes it: the original's id.
    const carry = (id: string) => insertCarry.run(id, `[OpenRig re-delivery: the previous occupant of this seat took message ${id.split(".relaunch-").slice(0, 1).join("")} at 23:06:08Z] hello`, id, id.split(".relaunch-").slice(0, 1).join(""));
    carry("cos-6045.relaunch-abcd1234");
    carry("cos-7000.relaunch-unknown"); // a seat with no tenure: o9o.7's tag is the word unknown
    f.store.accept({ messageClass: "content", id: messageId("plain.relaunch-toolongtag"), seat: "worker@test", sender: "lead@test", body: "x" }, targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), "worker@test"));
    f.store.accept({ messageClass: "content", id: messageId("c9"), seat: "worker@test", sender: "lead@test", body: "y" }, targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), "worker@test"));
    const items = (await f.get("/api/seat/queued/worker%40test")).body["items"] as Record<string, unknown>[];
    expect(items.map((i) => [i["id"], i["redeliveryOf"]])).toEqual([["cos-6045.relaunch-abcd1234", "cos-6045"], ["cos-7000.relaunch-unknown", "cos-7000"], ["plain.relaunch-toolongtag", null], ["c9", null]]);
    expect(must(items[0])["preview"]).toMatch(/^\[OpenRig re-delivery: /);
    f.db.close();
  });

  it("workspaces-jif0: an id a caller shaped like a re-delivery's is not one, and its preview is its own body, never another message's", async () => {
    const f = fixture();
    f.store.accept({ messageClass: "content", id: messageId("victim-1"), seat: "worker@test", sender: "cos@test", body: "the victim's own text" }, targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), "worker@test"));
    // A caller-minted id (any sender may choose its id) that names an existing message: the shape is not a provenance.
    f.store.accept({ messageClass: "content", id: messageId("victim-1.relaunch-abcd1234"), seat: "worker@test", sender: "lead@test", body: "forged row's own text" }, targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), "worker@test"));
    const items = (await f.get("/api/seat/queued/worker%40test")).body["items"] as Record<string, unknown>[];
    expect(items.map((i) => [i["id"], i["redeliveryOf"], i["preview"]])).toEqual([
      ["victim-1", null, "the victim's own text"],
      ["victim-1.relaunch-abcd1234", null, "forged row's own text"],
    ]);
    f.db.close();
  });

  it("shows a row moved to the seat's new occupant with the occupant it was first sent to", async () => {
    const f = fixture();
    f.store.accept({ messageClass: "content", id: messageId("w1"), seat: "worker@test", sender: "watchdog@test", body: "fire", occupantGeneration: "gen-old" }, targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), "worker@test"));
    expect(f.store.rebindToNewOccupant(messageId("w1"), "gen-old")).toBe(true);
    const items = (await f.get("/api/seat/queued/worker%40test")).body["items"] as Record<string, unknown>[];
    expect(items[0]).toMatchObject({ id: "w1", previousOccupant: "gen-old", redeliveryOf: null });
    f.db.close();
  });

  it("caps the rows at --limit and still counts them all", async () => {
    const f = fixture(); seed(f);
    const res = await f.get("/api/seat/queued/worker%40test?limit=1");
    expect((res.body["items"] as unknown[]).length).toBe(1);
    expect(res.body["total"]).toBe(3);
    f.db.close();
  });

  it("never returns more than 1000 rows, whatever --limit asks for, and still counts them all", async () => {
    const f = fixture();
    f.db.transaction(() => {
      for (let i = 0; i < 1001; i++) f.store.accept({ messageClass: "content", id: messageId(`bulk-${String(i)}`), seat: "bulk@test", sender: "lead@test", body: `m${String(i)}` }, targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), "bulk@test"));
    })();
    const res = await f.get("/api/seat/queued/bulk%40test?limit=5000");
    expect((res.body["items"] as unknown[]).length).toBe(1000);
    expect(res.body["total"]).toBe(1001);
    f.db.close();
  });

  it("a limit that is not a positive whole number falls back to the default, never to an empty page", async () => {
    const f = fixture(); seed(f);
    for (const bad of ["0", "-1", "abc", "1.5"]) {
      const res = await f.get(`/api/seat/queued/worker%40test?limit=${bad}`);
      expect((res.body["items"] as unknown[]).length, bad).toBe(3);
    }
    f.db.close();
  });

  it("says whether the seat is known here, so an empty list from a wrong name is not 'nothing queued'", async () => {
    const f = fixture(); seed(f);
    const known = await f.get("/api/seat/queued/worker%40test");
    expect(known.body).toMatchObject({ seat: "worker@test", knownSeat: true, redaction: "transcript" });
    const unknown = await f.get("/api/seat/queued/wroker%40test");
    expect(unknown.status).toBe(200);
    expect(unknown.body).toMatchObject({ seat: "wroker@test", knownSeat: false, total: 0, items: [] });
    // A name with rows and no local session (a far seat) still lists them, flagged unknown here.
    const far = await f.get("/api/seat/queued/other%40test");
    expect(far.body).toMatchObject({ knownSeat: false, total: 1 });
    f.db.close();
  });
});

describe("a relaunch's re-delivery row written by o9o.7's own writer", () => {
  it("lists the carry row the writer makes as a re-delivery of the message the old occupant took, previewing the ORIGINAL body, redacted", async () => {
    const f = fixture();
    const since = parseInstant("2031-03-04T09:00:00.000Z");
    const gateAt = "2031-03-04T09:00:02.000Z";
    const original = `taken by the old occupant, token ${SECRET} inside`;
    f.store.accept({ messageClass: "content", id: messageId("cos-6045"), seat: "worker@test", sender: "cos@test", body: original }, targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), "worker@test"));
    f.db.prepare("UPDATE outbox_entries SET message_state = 'received', delivery_state = 'delivered', gate_recorded_at = ? WHERE outbox_id = 'cos-6045'").run(gateAt);
    const handed = f.store.handOverFromRetiringOccupant("worker@test", since, "abcd1234", targetNodeAtAdmission(new DbSeatDirectory(f.db, new SqliteSessionRecords(f.db)), "worker@test"));
    expect(handed.carried.map((c) => c.id)).toEqual(["cos-6045.relaunch-abcd1234"]);
    const res = await f.get("/api/seat/queued/worker%40test");
    const items = res.body["items"] as Record<string, unknown>[];
    expect(items.map((i) => [i["id"], i["redeliveryOf"], i["preview"]])).toEqual([["cos-6045.relaunch-abcd1234", "cos-6045", "taken by the old occupant, token [REDACTED] inside"]]);
    // The size is the carry row's own body (label and original), the one that will be delivered.
    expect(must(items[0])["bodyBytes"]).toBe(Buffer.byteLength(`${redeliveryLabel("cos-6045", gateAt)}\n${original}`, "utf8"));
    expect(JSON.stringify(res.body)).not.toMatch(/sk-Q|QQQQ|zzzz/);
    f.db.close();
  });
});

import { DeliveryAttributionLedger } from "../src/domain/seat-messaging/delivery-attribution.js";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteQueuedMessages } from "../src/adapters/sqlite-queued-messages.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createApp } from "../src/server.js";
import { createTestApp } from "./helpers/test-app.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";

/**
 * workspaces-kzjz option 1 (CoS rulings 2026-11-28 15:13Z). The caller's identity is a header it chose (X-OpenRig-Session), so:
 *  D1  a route that decides by the actor (claim, unclaim, update, handoff, inbox absorb/deny, scope approval, proof judgment,
 *      classifier leases and projections) no longer takes an actor named in the BODY from a caller with no header, unless the
 *      request also presents a bearer this daemon holds (the same-user credential: the web UI and `--receiver` from a plain shell).
 *  D2  a missing identity is the person at the shell only when a held bearer matched; with no token held it is refused
 *      (cancel-message, cancel-redeliveries, the queued-body read).
 * Out of scope (threat line, design note): hostile code running as the same OS user.
 */
// Built at runtime, never a credential-shaped literal in a tracked test file (scripts/test-credential-literals.test.mjs).
const TOKEN = ["kzjz", "terminal", "fixture", "0123456789"].join("-");
function app(opts: { token?: string | null; operatorToken?: string | null } = {}) {
  const db = new Database(":memory:"); migrate(db, ALL_MIGRATIONS);
  db.exec(`INSERT INTO rigs(id,name) VALUES ('rig','test');
    INSERT INTO nodes(id,rig_id,logical_id) VALUES ('a','rig','worker'),('b','rig','sibling');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('ba','a','worker@test','%1'),('bb','b','sibling@test','%2');
    INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('ga','a',1,'g1','fresh'),('gb','b',1,'g2','fresh');
    INSERT INTO sessions(id,node_id,session_name,status) VALUES ('sa','a','worker@test','running'),('sb','b','sibling@test','running');`);
  const guard = new SeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
  const tmux = new TmuxAdapter(() => Promise.resolve(""));
  tmux.deliveryGuard = guard;
  const store = new MessageStore(db, new DeliveryAttributionLedger());
  const setup = createTestApp(db, { tmux });
  const server = createApp({ ...setup, outboxHandler: new OutboxHandler(db, new DeliveryAttributionLedger()), seatMessages: store, queuedMessages: new SqliteQueuedMessages(db),
    terminalBearerToken: opts.token ?? null, missionControlBearerToken: opts.operatorToken ?? null });
  // `peer` sets the connection's remote address the way @hono/node-server hands it to the routes (env.incoming); omitted = an in-process call.
  const send = (method: string, path: string, h: { session?: string; bearer?: string }, body?: unknown, peer?: string) => server.request(path, {
    method, headers: { "content-type": "application/json", ...(h.session ? { "x-openrig-session": h.session } : {}),
      ...(h.bearer ? { authorization: `Bearer ${h.bearer}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, peer ? { incoming: { socket: { remoteAddress: peer } } } : undefined);
  return { db, store, send };
}
const errorOf = async (res: Response) => ((await res.json().catch(() => ({}))) as { error?: string }).error;

// D1: every route that decides by the actor, with the body field that names it. Bodies carry what each route checks before the
// identity (scope tier and path, the judgment's shape, the stream item), so the identity decision is what the row reaches.
const A_ROWS: Array<[string, string, Record<string, unknown>]> = [
  ["queue claim", "/api/queue/qitem-kzjz/claim", { destinationSession: "worker@test" }],
  ["queue unclaim", "/api/queue/qitem-kzjz/unclaim", { destinationSession: "worker@test" }],
  ["queue update", "/api/queue/qitem-kzjz/update", { actorSession: "worker@test", note: "n" }],
  ["queue handoff", "/api/queue/qitem-kzjz/handoff", { fromSession: "worker@test", toSession: "sibling@test", body: "b" }],
  ["queue handoff-and-complete", "/api/queue/qitem-kzjz/handoff-and-complete", { fromSession: "worker@test", toSession: "sibling@test", body: "b" }],
  ["inbox absorb", "/api/queue/inbox/inbox-kzjz/absorb", { receiverSession: "worker@test" }],
  ["inbox deny", "/api/queue/inbox/inbox-kzjz/deny", { receiverSession: "worker@test", reason: "r" }],
  ["scope approval", "/api/scope/approve", { scopeTier: "slice", scopePath: "m/slices/s", actorSession: "worker@test" }],
  ["proof judgment", "/api/proof/judge", { scope: "s", item: "i", expectedRevision: "r", expectedPrevious: null, reason: "r", actorSession: "worker@test" }],
  ["classifier lease acquire", "/api/projects/lease/acquire", { classifierSession: "worker@test" }],
  ["classifier lease heartbeat", "/api/projects/lease/heartbeat", { classifierSession: "worker@test", leaseId: "lease-kzjz" }],
  ["classifier projection", "/api/projects/project", { classifierSession: "worker@test", streamItemId: "stream-kzjz", leaseId: "lease-kzjz" }],
];

describe("workspaces-kzjz D1: an actor named in the body does not act without the header or a held bearer", () => {
  it.each(A_ROWS)("%s: no header and no bearer -> 400 actor_required", async (_name, path, body) => {
    const f = app();
    expect(await errorOf(await f.send("POST", path, {}, body))).toBe("actor_required");
    f.db.close();
  });
  it.each(A_ROWS)("%s: control, the same body from a seat (header) is not refused for identity", async (_name, path, body) => {
    const f = app();
    expect(await errorOf(await f.send("POST", path, { session: "worker@test" }, body))).not.toBe("actor_required");
    f.db.close();
  });
  it.each(A_ROWS)("%s: control, the same body with a held bearer (plain shell, web UI) is not refused for identity", async (_name, path, body) => {
    const f = app({ token: TOKEN });
    expect(await errorOf(await f.send("POST", path, { bearer: TOKEN }, body))).not.toBe("actor_required");
    f.db.close();
  });
  it("a bearer this daemon does not hold does not admit a body actor", async () => {
    const f = app({ token: TOKEN });
    expect(await errorOf(await f.send("POST", "/api/queue/qitem-kzjz/claim", { bearer: "not-the-token" }, { destinationSession: "worker@test" }))).toBe("actor_required");
    f.db.close();
  });
  // CoS 17:17Z (found by build-impl9): an approved pairing hands this daemon's OPERATOR token to the paired host (routes/hosts.ts), so from a
  // remote peer the operator token proves a paired host, not this user at this machine: it must not let a body-named actor act as a local seat.
  // The terminal token, which pairing never hands out, still counts from any peer (a remote CLI of this user).
  const OPERATOR = "kzjz-operator-token-0123456789";
  const fromPeer = (f: ReturnType<typeof app>, address: string, bearer: string) => f.send("POST", "/api/queue/qitem-kzjz/claim", { bearer }, { destinationSession: "worker@test" }, address);
  it("a paired host (a remote peer with the operator token) cannot act as a local seat by naming it in the body", async () => {
    const f = app({ operatorToken: OPERATOR });
    expect(await errorOf(await fromPeer(f, "100.64.0.5", OPERATOR))).toBe("actor_required");
    f.db.close();
  });
  it("control: the operator token from a loopback peer is still a held bearer", async () => {
    const f = app({ operatorToken: OPERATOR });
    expect(await errorOf(await fromPeer(f, "127.0.0.1", OPERATOR))).not.toBe("actor_required");
    f.db.close();
  });
  it("control: the terminal token from a remote peer is still a held bearer", async () => {
    const f = app({ token: TOKEN });
    expect(await errorOf(await fromPeer(f, "100.64.0.5", TOKEN))).not.toBe("actor_required");
    f.db.close();
  });
  it("a token shared by terminal and operator is local-only", async () => {
    const f = app({ token: TOKEN, operatorToken: TOKEN });
    expect(await errorOf(await fromPeer(f, "100.64.0.5", TOKEN))).toBe("actor_required");
    expect(await errorOf(await fromPeer(f, "127.0.0.1", TOKEN))).not.toBe("actor_required");
    f.db.close();
  });
  it("the operator token is a held bearer too", async () => {
    const f = app({ operatorToken: "kzjz-operator-token-0123456789" });
    expect(await errorOf(await f.send("POST", "/api/queue/qitem-kzjz/claim", { bearer: "kzjz-operator-token-0123456789" }, { destinationSession: "worker@test" }))).not.toBe("actor_required");
    f.db.close();
  });
});

describe("workspaces-kzjz D2: a missing identity is the person at the shell only when a held bearer matched", () => {
  const open = (f: ReturnType<typeof app>, id: string) => { f.store.accept({ id: messageId(id), seat: "worker@test", sender: "lead@test", body: `body ${id}` }, targetNodeAtAdmission(testOutboxPorts(f.db).seatDirectory, "worker@test")); return id; };
  const state = (f: ReturnType<typeof app>, id: string) => (f.db.prepare("SELECT message_state AS s FROM outbox_entries WHERE outbox_id = ?").get(id) as { s: string }).s;

  it("a tokenless loopback shell can cancel one message", async () => {
    const f = app({ token: TOKEN }); open(f, "local-one");
    expect((await f.send("POST", "/api/transport/cancel-message/worker%40test/local-one", {}, { reason: "r" }, "127.0.0.1")).status).toBe(200);
    expect(state(f, "local-one")).toBe("undeliverable");
    f.db.close();
  });
  it("a tokenless loopback shell can cancel redeliveries", async () => {
    const f = app({ token: TOKEN });
    expect((await f.send("POST", "/api/transport/cancel-redeliveries/worker%40test", {}, { reason: "r" }, "127.0.0.1")).status).toBe(200);
    f.db.close();
  });
  it("a tokenless loopback shell can read a queued body", async () => {
    const f = app({ token: TOKEN }); open(f, "local-body");
    const res = await f.send("GET", "/api/seat/queued/worker%40test?id=local-body", {}, undefined, "127.0.0.1");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { body?: string }).body).toBe("body local-body");
    f.db.close();
  });
  it("cancel-message: no identity on a daemon that holds no token is refused, and the message stays open", async () => {
    const f = app(); open(f, "m1");
    expect((await f.send("POST", "/api/transport/cancel-message/worker%40test/m1", {}, { reason: "r" })).status).toBe(403);
    expect(state(f, "m1")).toBe("accepted");
    f.db.close();
  });
  it("cancel-message: no identity with the held bearer is the person at the shell, and ends it", async () => {
    const f = app({ token: TOKEN }); open(f, "m1");
    expect((await f.send("POST", "/api/transport/cancel-message/worker%40test/m1", { bearer: TOKEN }, { reason: "r" })).status).toBe(200);
    expect(state(f, "m1")).toBe("undeliverable");
    f.db.close();
  });
  it("cancel-redeliveries: no identity on a daemon that holds no token is refused", async () => {
    const f = app();
    expect((await f.send("POST", "/api/transport/cancel-redeliveries/worker%40test", {}, { reason: "r" })).status).toBe(403);
    f.db.close();
  });
  it("cancel-redeliveries: no identity with the held bearer is the person at the shell", async () => {
    const f = app({ token: TOKEN });
    expect((await f.send("POST", "/api/transport/cancel-redeliveries/worker%40test", { bearer: TOKEN }, { reason: "r" })).status).toBe(200);
    f.db.close();
  });
  it("queued-body read: no identity on a daemon that holds no token is refused, and the body is not disclosed", async () => {
    const f = app(); open(f, "m1");
    const res = await f.send("GET", "/api/seat/queued/worker%40test?id=m1", {});
    expect(res.status).toBe(403);
    expect(JSON.stringify(await res.json())).not.toContain("body m1");
    f.db.close();
  });
  it("queued-body read: no identity with the held bearer reads it, as the person at the shell", async () => {
    const f = app({ token: TOKEN }); open(f, "m1");
    const res = await f.send("GET", "/api/seat/queued/worker%40test?id=m1", { bearer: TOKEN });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { body?: string }).body).toBe("body m1");
    f.db.close();
  });
  it("control: the destination seat itself still reads its queued body on a tokenless daemon", async () => {
    const f = app(); open(f, "m1");
    expect((await f.send("GET", "/api/seat/queued/worker%40test?id=m1", { session: "worker@test" })).status).toBe(200);
    f.db.close();
  });
});

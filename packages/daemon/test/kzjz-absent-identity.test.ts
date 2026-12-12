import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteQueuedMessages } from "../src/adapters/sqlite-queued-messages.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createApp } from "../src/server.js";
import { createTestApp } from "./helpers/test-app.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";

/**
 * workspaces-kzjz option 1, as workspaces-06u5 changes it (Jim, 2026-12-03: "Trust the tailnet"; "writes and reads need no token").
 * The caller's identity is a header it chose (X-OpenRig-Session). kzjz let an actor named in the BODY act (D1), and a missing identity
 * stand for the person at the shell (D2), only with a bearer this daemon held. The daemon now holds none: the /api peer-trust gate admits
 * this host, another tailnet host and an in-process call, and refuses everything else, so both rules become "from a trusted peer".
 * Out of scope (threat line): a hostile or compromised tailnet node, same-host processes.
 */
const THIS_HOST = "100.64.0.5";
/** Where a connection came from: the remote address and the listener address it arrived on, as @hono/node-server hands them (env.incoming). */
type Peer = { remote: string; local: string };
const PEERS: Array<[string, Peer | undefined]> = [
  ["in-process (no listener)", undefined],
  ["this host, through the tailnet address", { remote: THIS_HOST, local: THIS_HOST }],
  ["another tailnet host", { remote: "100.64.0.9", local: THIS_HOST }],
  ["the test listener, loopback", { remote: "127.0.0.1", local: "127.0.0.1" }],
];
const OUTSIDE: Array<[string, Peer, Record<string, string>]> = [
  ["a LAN address on the tailnet listener", { remote: "192.168.1.20", local: THIS_HOST }, {}],
  ["a tailnet peer whose request carries a proxy mark", { remote: "100.64.0.9", local: THIS_HOST }, { "x-forwarded-for": "100.64.0.9" }],
];
function app() {
  const db = new Database(":memory:"); migrate(db, ALL_MIGRATIONS);
  db.exec(`INSERT INTO rigs(id,name) VALUES ('rig','test');
    INSERT INTO nodes(id,rig_id,logical_id) VALUES ('a','rig','worker'),('b','rig','sibling');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('ba','a','worker@test','%1'),('bb','b','sibling@test','%2');
    INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('ga','a',1,'g1','fresh'),('gb','b',1,'g2','fresh');
    INSERT INTO sessions(id,node_id,session_name,status) VALUES ('sa','a','worker@test','running'),('sb','b','sibling@test','running');`);
  const guard = composeSeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
  const tmux = new TmuxAdapter(() => Promise.resolve(""));
  tmux.deliveryGuard = guard;
  const store = new MessageStore(db);
  const setup = createTestApp(db, { tmux });
  const server = createApp({ ...setup.appDependencies, outboxHandler: new OutboxHandler(db), seatMessages: store, queuedMessages: new SqliteQueuedMessages(db) });
  const send = (method: string, path: string, h: { session?: string | undefined; extra?: Record<string, string> }, body?: unknown, peer?: Peer) => server.request(path, {
    method, headers: { "content-type": "application/json", ...(h.session ? { "x-openrig-session": h.session } : {}), ...(h.extra ?? {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, peer ? { incoming: { socket: { remoteAddress: peer.remote, localAddress: peer.local } } } : undefined);
  return { db, store, send };
}
const errorOf = async (res: Response) => ((await res.json().catch(() => ({}))) as { error?: string }).error;

// D1: every route that decides by the actor, with the body field that names it. Bodies carry what each route checks before the
// identity (scope tier and path, the judgment's shape, the stream item), so the identity decision is what the row reaches.
const A_ROWS: Array<[string, string, Record<string, unknown>, string]> = [
  ["queue claim", "/api/queue/qitem-kzjz/claim", { destinationSession: "worker@test" }, "destinationSession"],
  ["queue unclaim", "/api/queue/qitem-kzjz/unclaim", { destinationSession: "worker@test" }, "destinationSession"],
  ["queue update", "/api/queue/qitem-kzjz/update", { actorSession: "worker@test", note: "n" }, "actorSession"],
  ["queue handoff", "/api/queue/qitem-kzjz/handoff", { fromSession: "worker@test", toSession: "sibling@test", body: "b" }, "fromSession"],
  ["queue handoff-and-complete", "/api/queue/qitem-kzjz/handoff-and-complete", { fromSession: "worker@test", toSession: "sibling@test", body: "b" }, "fromSession"],
  // workspaces-yet9: fallback reroutes another seat's item, so it acts as a named seat like the verbs above.
  ["queue fallback", "/api/queue/qitem-kzjz/fallback", { actorSession: "worker@test", fallbackDestination: "sibling@test" }, "actorSession"],
  ["inbox absorb", "/api/queue/inbox/inbox-kzjz/absorb", { receiverSession: "worker@test" }, "receiverSession"],
  ["inbox deny", "/api/queue/inbox/inbox-kzjz/deny", { receiverSession: "worker@test", reason: "r" }, "receiverSession"],
  ["scope approval", "/api/scope/approve", { scopeTier: "slice", scopePath: "m/slices/s", actorSession: "worker@test" }, "actorSession"],
  ["proof judgment", "/api/proof/judge", { scope: "s", item: "i", expectedRevision: "r", expectedPrevious: null, reason: "r", actorSession: "worker@test" }, "actorSession"],
  ["classifier lease acquire", "/api/projects/lease/acquire", { classifierSession: "worker@test" }, "classifierSession"],
  ["classifier lease heartbeat", "/api/projects/lease/heartbeat", { classifierSession: "worker@test", leaseId: "lease-kzjz" }, "classifierSession"],
  ["classifier projection", "/api/projects/project", { classifierSession: "worker@test", streamItemId: "stream-kzjz", leaseId: "lease-kzjz" }, "classifierSession"],
];
const without = (body: Record<string, unknown>, key: string) => Object.fromEntries(Object.entries(body).filter(([k]) => k !== key));

describe("workspaces-kzjz D1 under 06u5: an actor named in the body acts for a trusted peer, never for an outside one", () => {
  it.each(A_ROWS)("%s: no header and no actor named -> 400 actor_required", async (_name, path, body, key) => {
    const f = app();
    expect(await errorOf(await f.send("POST", path, {}, without(body, key)))).toBe("actor_required");
    f.db.close();
  });
  it.each(A_ROWS)("%s: control, the same body from a seat (header) is not refused for identity", async (_name, path, body) => {
    const f = app();
    expect(await errorOf(await f.send("POST", path, { session: "worker@test" }, body))).not.toBe("actor_required");
    f.db.close();
  });
  for (const [peerName, peer] of PEERS) {
    it.each(A_ROWS)(`%s: a body-named actor from ${peerName}, with no header or bearer, is not refused for identity`, async (_name, path, body) => {
      const f = app();
      const res = await f.send("POST", path, {}, body, peer);
      expect(res.status).not.toBe(403);
      expect(await errorOf(res)).not.toBe("actor_required");
      f.db.close();
    });
  }
  for (const [peerName, peer, extra] of OUTSIDE) {
    it.each(A_ROWS)(`%s: ${peerName} is refused at the gate, header or not`, async (_name, path, body) => {
      const f = app();
      for (const session of [undefined, "worker@test"]) {
        const res = await f.send("POST", path, { session, extra }, body, peer);
        expect(res.status).toBe(403);
        expect(await errorOf(res)).toBe("outside_tailnet");
      }
      f.db.close();
    });
  }
});

describe("workspaces-kzjz D2 under 06u5: a missing identity from a trusted peer is the person at the shell; an outside peer is refused", () => {
  const open = (f: ReturnType<typeof app>, id: string) => { f.store.accept({ messageClass: "content", id: messageId(id), seat: "worker@test", sender: "lead@test", body: `body ${id}` }, targetNodeAtAdmission(testOutboxPorts(f.db).seatDirectory, "worker@test")); return id; };
  const state = (f: ReturnType<typeof app>, id: string) => (f.db.prepare("SELECT message_state AS s FROM outbox_entries WHERE outbox_id = ?").get(id) as { s: string }).s;

  for (const [peerName, peer] of PEERS) {
    it(`${peerName}: cancel-message with no identity ends the message`, async () => {
      const f = app(); open(f, "m1");
      expect((await f.send("POST", "/api/transport/cancel-message/worker%40test/m1", {}, { reason: "r" }, peer)).status).toBe(200);
      expect(state(f, "m1")).toBe("undeliverable");
      f.db.close();
    });
    it(`${peerName}: cancel-redeliveries with no identity is allowed`, async () => {
      const f = app();
      expect((await f.send("POST", "/api/transport/cancel-redeliveries/worker%40test", {}, { reason: "r" }, peer)).status).toBe(200);
      f.db.close();
    });
    it(`${peerName}: the queued-body read with no identity reads it`, async () => {
      const f = app(); open(f, "m1");
      const res = await f.send("GET", "/api/seat/queued/worker%40test?id=m1", {}, undefined, peer);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { body?: string }).body).toBe("body m1");
      f.db.close();
    });
  }
  for (const [peerName, peer, extra] of OUTSIDE) {
    it(`${peerName}: cancel-message is refused and the message stays open`, async () => {
      const f = app(); open(f, "m1");
      expect((await f.send("POST", "/api/transport/cancel-message/worker%40test/m1", { extra }, { reason: "r" }, peer)).status).toBe(403);
      expect(state(f, "m1")).toBe("accepted");
      f.db.close();
    });
    it(`${peerName}: cancel-redeliveries is refused`, async () => {
      const f = app();
      expect((await f.send("POST", "/api/transport/cancel-redeliveries/worker%40test", { extra }, { reason: "r" }, peer)).status).toBe(403);
      f.db.close();
    });
    it(`${peerName}: the queued-body read is refused, even from the destination seat, and the body is not disclosed`, async () => {
      const f = app(); open(f, "m1");
      for (const session of [undefined, "worker@test"]) {
        const res = await f.send("GET", "/api/seat/queued/worker%40test?id=m1", { session, extra }, undefined, peer);
        expect(res.status).toBe(403);
        expect(JSON.stringify(await res.json())).not.toContain("body m1");
      }
      f.db.close();
    });
  }
});

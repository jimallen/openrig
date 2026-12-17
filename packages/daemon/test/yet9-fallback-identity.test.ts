// workspaces-yet9: POST /api/queue/:qitemId/fallback acts as a named seat, and never reroutes a closed item.
// At ce8692113 the route checked no identity: any caller the peer-trust gate admits (this host, another tailnet host, in-process) rerouted
// any seat's claimed or closed item, and the transition read `system:queue-fallback` (verify-sec, handoffs/workspaces-yet9-review-verify-sec.md).
// A non-owner may still reroute an OPEN item (the repository's own refusals direct it there), but only as a named actor.
// Threat line: in scope, a trusted peer or seat calling the route with no identity, or rerouting a closed item; out of scope, callers outside
// the peer-trust gate (it refuses them; kzjz-absent-identity.test.ts).
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteQueuedMessages } from "../src/adapters/sqlite-queued-messages.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createApp } from "../src/server.js";
import { QUEUE_STATES } from "../src/domain/queue/queue-states.js";
import { parseSeatCredentialEnforce } from "../src/domain/seat-identity/seat-acting-routes.js";
import { createTestApp } from "./helpers/test-app.js";
import { must } from "./helpers/must.js";

const THIS_HOST = "100.64.0.5";
interface Peer { remote: string; local: string }
const ANOTHER_TAILNET_HOST: Peer = { remote: "100.64.0.9", local: THIS_HOST };

function world() {
  const db = new Database(":memory:"); migrate(db, ALL_MIGRATIONS);
  db.exec(`INSERT INTO rigs(id,name) VALUES ('rig','test');
    INSERT INTO nodes(id,rig_id,logical_id) VALUES ('a','rig','worker'),('b','rig','sibling'),('c','rig','boss');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('ba','a','worker@test','%1'),('bb','b','sibling@test','%2'),('bc','c','boss@test','%3');
    INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('ga','a',1,'g1','fresh'),('gb','b',1,'g2','fresh'),('gc','c',1,'g3','fresh');
    INSERT INTO sessions(id,node_id,session_name,status) VALUES ('sa','a','worker@test','running'),('sb','b','sibling@test','running'),('sc','c','boss@test','running');`);
  const guard = composeSeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
  const tmux = new TmuxAdapter(() => Promise.resolve(""));
  tmux.deliveryGuard = guard;
  const setup = createTestApp(db, { tmux });
  const server = createApp({ ...setup.appDependencies, outboxHandler: new OutboxHandler(db), seatMessages: new MessageStore(db), queuedMessages: new SqliteQueuedMessages(db) });
  const send = (path: string, h: { session?: string }, body: unknown, peer?: Peer) => server.request(path, {
    method: "POST", headers: { "content-type": "application/json", ...(h.session ? { "x-openrig-session": h.session } : {}) }, body: JSON.stringify(body),
  }, peer ? { incoming: { socket: { remoteAddress: peer.remote, localAddress: peer.local } } } : undefined);
  /** boss@test sends worker@test an item, and worker@test claims it. */
  const claimedItem = async (): Promise<string> => {
    const created = await send("/api/queue/create", { session: "boss@test" }, { sourceSession: "boss@test", destinationSession: "worker@test", body: "work" });
    expect(created.status, await created.clone().text()).toBeLessThan(300);
    const json = (await created.json()) as { qitemId?: string; created?: { qitemId: string } };
    const qitemId = json.qitemId ?? must(json.created).qitemId;
    const claimed = await send(`/api/queue/${qitemId}/claim`, { session: "worker@test" }, { destinationSession: "worker@test" });
    expect(claimed.status, await claimed.clone().text()).toBe(200);
    return qitemId;
  };
  const row = (qitemId: string) => db.prepare("SELECT destination_session AS dest, state FROM queue_items WHERE qitem_id = ?").get(qitemId) as { dest: string; state: string };
  const last = (qitemId: string) => db.prepare("SELECT actor_session AS actor, identity_provenance AS provenance, transition_note AS note FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id DESC LIMIT 1")
    .get(qitemId) as { actor: string; provenance: string | null; note: string };
  const setState = (qitemId: string, state: string) => db.prepare("UPDATE queue_items SET state = ? WHERE qitem_id = ?").run(state, qitemId);
  return { send, claimedItem, row, last, setState };
}
const errorOf = async (res: Response) => ((await res.clone().json().catch(() => ({}))) as { error?: string }).error;

describe("workspaces-yet9: fallback acts as a named seat", () => {
  it("refuses an authenticated human fallback without fields and leaves the claim and transition unchanged", async () => {
    const w = world();
    const qitemId = await w.claimedItem();
    const before = w.row(qitemId);
    const last = w.last(qitemId);
    const res = await w.send(`/api/queue/${qitemId}/fallback`, { session: "boss@test" },
      { fallbackDestination: "human-founder@external", reason: "operator escalation" });
    expect(res.status, await res.clone().text()).toBe(400);
    expect(await res.json()).toMatchObject({ error: "human_route_fields_required", missingFields: ["summary", "evidence_ref"] });
    expect(w.row(qitemId)).toEqual(before);
    expect(w.last(qitemId)).toEqual(last);
  });

  it("RED (verify-sec P1): another tailnet host with no identity is refused, and the item stays where it was", async () => {
    const w = world();
    const qitemId = await w.claimedItem();
    const res = await w.send(`/api/queue/${qitemId}/fallback`, {}, { fallbackDestination: "sibling@test", reason: "anon" }, ANOTHER_TAILNET_HOST);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe("actor_required");
    expect(w.row(qitemId)).toEqual({ dest: "worker@test", state: "in-progress" });
  });

  it("a seat (its header) that is not the owner reroutes an open item, and the transition names it", async () => {
    const w = world();
    const qitemId = await w.claimedItem();
    const res = await w.send(`/api/queue/${qitemId}/fallback`, { session: "boss@test" }, { fallbackDestination: "sibling@test", reason: "worker is down" });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(w.row(qitemId)).toEqual({ dest: "sibling@test", state: "pending" });
    expect(w.last(qitemId)).toMatchObject({ actor: "boss@test", provenance: "transport:v1" });
    expect(w.last(qitemId).note).toContain("worker@test → sibling@test (worker is down)");
  });

  it("a body-named actor from a trusted peer, with no header, reroutes and is recorded as claimed:v1", async () => {
    const w = world();
    const qitemId = await w.claimedItem();
    const res = await w.send(`/api/queue/${qitemId}/fallback`, {}, { fallbackDestination: "sibling@test", actorSession: "boss@test" }, ANOTHER_TAILNET_HOST);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(w.last(qitemId)).toMatchObject({ actor: "boss@test", provenance: "claimed:v1" });
  });

  it("a header naming a seat of this host, sent from another tailnet host with no credential, is refused (as claim is)", async () => {
    const w = world();
    const qitemId = await w.claimedItem();
    const res = await w.send(`/api/queue/${qitemId}/fallback`, { session: "boss@test" }, { fallbackDestination: "sibling@test" }, ANOTHER_TAILNET_HOST);
    expect(res.status).toBe(403);
    expect(await errorOf(res)).toBe("seat_credential_required");
    expect(w.row(qitemId)).toEqual({ dest: "worker@test", state: "in-progress" });
  });

  it("the daemon setting identity.seat_credential.enforce can name queue.fallback (it is an acting route, not an unknown id)", () => {
    expect(parseSeatCredentialEnforce("queue.fallback")).toEqual({ routes: new Set(["queue.fallback"]), unknown: [] });
  });

  it("the identity is decided before the body is read: no identity and no destination is actor_required, not a destination error", async () => {
    const w = world();
    const qitemId = await w.claimedItem();
    const res = await w.send(`/api/queue/${qitemId}/fallback`, {}, {}, ANOTHER_TAILNET_HOST);
    expect(await errorOf(res)).toBe("actor_required");
  });
});

// Every queue state is classified: the open ones reroute, every other is closed and refused. A state added to QUEUE_STATES lands in the
// closed set (refused) unless it is named open here, so the table cannot fall behind silently.
const OPEN = ["pending", "in-progress", "blocked"] as const;
const CLOSED = QUEUE_STATES.filter((state) => !(OPEN as readonly string[]).includes(state));

describe("workspaces-yet9: a closed item is never rerouted", () => {
  it("the closed set is every queue state but the three open ones", () => {
    expect([...CLOSED].sort()).toEqual(["canceled", "denied", "done", "failed", "handed-off"]);
  });

  it.each(CLOSED)("refuses a %s item (409 qitem_already_terminal), leaving its destination and state alone", async (state) => {
    const w = world();
    const qitemId = await w.claimedItem();
    w.setState(qitemId, state);
    const res = await w.send(`/api/queue/${qitemId}/fallback`, { session: "boss@test" }, { fallbackDestination: "sibling@test" });
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toBe("qitem_already_terminal");
    expect(w.row(qitemId)).toEqual({ dest: "worker@test", state });
  });

  it.each(OPEN)("reroutes a %s item", async (state) => {
    const w = world();
    const qitemId = await w.claimedItem();
    w.setState(qitemId, state);
    const res = await w.send(`/api/queue/${qitemId}/fallback`, { session: "boss@test" }, { fallbackDestination: "sibling@test" });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(w.row(qitemId).dest).toBe("sibling@test");
  });
});

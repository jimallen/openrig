import { fakeCredentialProtection } from "./helpers/xow7-protection.js";
// workspaces-pocg.8 F5, verify-sec's finding and the CoS ruling (2026-11-23): `targetRepo` is absent, null, or a non-empty string. Anything else (0, false, "",
// an object, an array) is refused with 400 at request validation, on every path that takes a target_repo: create, handoff, handoff-and-complete, and the
// cross-host forms of the first two (before anything is forwarded). A non-empty string always goes through the source-workspace rule. Before this a falsy value
// (0, false, "") returned early, skipped the rule and was stored as a non-empty text target: `c.req.json<T>()` is only a type annotation.
import { describe, it, expect, afterEach } from "vitest";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { queueTargetRepoSchema } from "../src/db/migrations/039_queue_target_repo.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { queueRoutes } from "../src/routes/queue.js";
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";

const REGISTRY: HostRegistry = { hosts: [{ id: "vps-b", transport: "http", url: "http://vps-b:7433" }] };
process.env["F5B"] = "remote-token";

function harness() {
  const db = createDb();
  migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueTargetRepoSchema]);
  const bus = new EventBus(new SqliteRigEventLog(db));
  const repo = composeQueueRepository(db, bus, { validateRig: () => true });
  let forwards = 0;
  const app = new Hono();
  app.use("*", async (c, next) => {
    const set = c.set.bind(c) as (k: string, v: unknown) => void;
    set("eventBus", bus);
    set("queueRepo", repo);
    set("rigRepo", {
      findRigById: (id: string) => (id === "a1" ? { rig: { id: "a1", name: "rig-a" }, archived: false } : null),
      findUnarchivedRigsByName: (name: string) => (name === "rig-a" ? [{ id: "a1", name: "rig-a" }] : []),
      findRigsByName: (name: string) => (name === "rig-a" ? [{ id: "a1", name: "rig-a" }] : []),
      getRigWorkspace: () => ({ repos: [{ name: "repo-ok" }] }),
    });
    set("hostRegistryLoader", () => ({ ok: true, registry: REGISTRY }));
    set("remoteFetchProtection", fakeCredentialProtection);
    set("remoteFetchImpl", () => { forwards += 1; return Promise.resolve(new Response(JSON.stringify({ qitemId: "q" }), { status: 201, headers: { "Content-Type": "application/json" } })); });
    await next();
  });
  app.route("/api/queue", queueRoutes());
  const post = (path: string, body: { sourceSession?: string; fromSession?: string; [key: string]: unknown }) => {
    const sender = body.sourceSession ?? body.fromSession;
    return app.request(path, { method: "POST", headers: { "Content-Type": "application/json", ...(sender ? { "X-OpenRig-Session": sender } : {}) }, body: JSON.stringify(body) });
  };
  const rows = () => (db.prepare("SELECT COUNT(*) c FROM queue_items").get() as { c: number }).c;
  const stored = () => (db.prepare("SELECT target_repo AS t FROM queue_items WHERE target_repo IS NOT NULL").all() as { t: string }[]).map((r) => r.t);
  return { db, repo, post, rows, stored, forwards: () => forwards };
}

const show = async (r: Response) => ({ status: r.status, body: await r.json() });
const INVALID = { error: "invalid_target_repo", message: "target_repo must be a non-empty string when it is given" };
// every shape that is neither absent, null, nor a non-empty string
const BAD: unknown[] = [0, 1, false, true, "", {}, [], ["repo-ok"], { name: "repo-ok" }];

describe("an invalid target_repo is refused at request validation (workspaces-pocg.8 F5, verify-sec)", () => {
  let h: ReturnType<typeof harness>;
  afterEach(() => h?.db.close());

  it.each(BAD.map((value) => [value]))("create refuses %j with 400 and writes nothing", async (bad) => {
    h = harness();
    expect(await show(await h.post("/api/queue/create", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "x", targetRepo: bad, nudge: false })))
      .toEqual({ status: 400, body: INVALID });
    expect(h.rows()).toBe(0);
    expect(h.stored()).toEqual([]);
  });

  it.each(["handoff", "handoff-and-complete"] as const)("%s refuses every invalid value with 400, writes no successor and leaves the source open", async (verb) => {
    h = harness();
    await h.repo.create({ qitemId: qitemId("src"), sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "work", nudge: false });
    for (const bad of BAD) {
      expect(await show(await h.post(`/api/queue/src/${verb}`, { fromSession: "dev@rig-a", toSession: "next@rig-a", targetRepo: bad, nudge: false })), JSON.stringify(bad))
        .toEqual({ status: 400, body: INVALID });
    }
    expect(h.rows()).toBe(1);
    expect(h.stored()).toEqual([]);
    expect((h.db.prepare("SELECT state FROM queue_items WHERE qitem_id = 'src'").get() as { state: string }).state).toBe("pending");
  });

  it("the cross-host forms are refused BEFORE anything is forwarded", async () => {
    h = harness();
    await h.repo.create({ qitemId: qitemId("src"), sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "work", nudge: false });
    for (const bad of BAD) {
      expect((await h.post("/api/queue/create", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "x", hostId: "vps-b", targetRepo: bad, nudge: false })).status, `create ${JSON.stringify(bad)}`).toBe(400);
      expect((await h.post("/api/queue/src/handoff", { fromSession: "dev@rig-a", toSession: "next@rig-b", hostId: "vps-b", targetRepo: bad, nudge: false })).status, `handoff ${JSON.stringify(bad)}`).toBe(400);
      expect((await h.post("/api/queue/src/handoff-and-complete", { fromSession: "dev@rig-a", toSession: "next@rig-b", hostId: "vps-b", targetRepo: bad, nudge: false })).status, `h-and-c ${JSON.stringify(bad)}`).toBe(400);
    }
    expect(h.forwards()).toBe(0);
    expect(h.rows()).toBe(1);
  });

  it("the required fields are still checked first, and absent, null and a declared string still go through", async () => {
    h = harness();
    expect(await show(await h.post("/api/queue/create", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", targetRepo: 0, nudge: false })))
      .toEqual({ status: 400, body: { error: "body is required" } });
    for (const ok of [undefined, null, "repo-ok"]) {
      expect((await h.post("/api/queue/create", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "x", ...(ok === undefined ? {} : { targetRepo: ok }), nudge: false })).status, String(ok)).toBe(201);
    }
    expect(h.stored()).toEqual(["repo-ok"]);
  });

  it("a non-empty string is still decided by the source-workspace rule, not accepted for being a string", async () => {
    h = harness();
    expect((await h.post("/api/queue/create", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "x", targetRepo: "repo-BOGUS", nudge: false })).status).toBe(400);
    expect(h.rows()).toBe(0);
  });
});

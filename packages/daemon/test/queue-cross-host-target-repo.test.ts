import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { fakeCredentialProtection } from "./helpers/xow7-protection.js";
// OPR.0.4.6.MH3 guard fixback (review of 86ba8b42, Finding 1) — PL-007
// target_repo validation must run on the SOURCE host BEFORE any cross-host
// forward. The validation authority is the source rig's typed workspace,
// which lives HERE; the target daemon passes-through when it doesn't know
// the source rig, so a bypass is not recoverable remotely. Pins:
//   - cross-host create/handoff/handoff-and-complete with an INVALID explicit
//     targetRepo → 400 unknown_target_repo, NO forward fired, no local write,
//     and (handoff variants) the source NOT closed;
//   - a VALID explicit targetRepo still forwards (the check gates, it does
//     not block the feature);
//   - an INHERITED source.targetRepo (no explicit override) is NOT
//     re-validated on handoff — it was already accepted on the source row
//     (guard fix shape, point 2).

import { describe, it, expect, afterEach } from "vitest";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { sourceWorkspacesFromRigs } from "../src/domain/queue/queue-target-repo.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { must } from "./helpers/must.js";

const REGISTRY: HostRegistry = {
  hosts: [{ id: "vps-b", transport: "http", url: "http://vps-b:7433" }],
};
process.env["MH3B"] = "remote-token";

function makeHarness() {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  const bus = new EventBus(new SqliteRigEventLog(db));
  const composedRigRepo = composeRigRepository(db);
  const repo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true, sourceWorkspaces: sourceWorkspacesFromRigs(composedRigRepo.repository) });
  const rigA = composedRigRepo.repository.createRig("rig-a");
  composedRigRepo.connection.setRigWorkspace(rigA.id, {
    workspaceRoot: "/tmp/ws",
    repos: [{ name: "repo-ok", path: "/tmp/ws/repo-ok", kind: "project" }],
  });
  let forwardCount = 0;
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("eventBus", bus);
    c.set("queueRepo", repo);
    c.set("rigRepo", composedRigRepo.repository);
    c.set("hostRegistryLoader", () => ({ ok: true, registry: REGISTRY }));
    c.set("remoteFetchProtection", fakeCredentialProtection);
    c.set("remoteFetchImpl", (_u, init) => {
      forwardCount += 1;
      const b = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>;
      return Promise.resolve(new Response(JSON.stringify({ qitemId: b["qitemId"] ?? "qitem-origin" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      }));
    });
    await next();
  });
  app.route("/api/queue", queueRoutes());
  const post = (path: string, body: Record<string, unknown>) => {
    // P21 I3: create/handoff derive the sender from the transport header; header==body claim ⇒ tolerated.
    const sender = body["sourceSession"] ?? body["fromSession"] ?? body["actorSession"];
    return app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(typeof sender === "string" && sender ? { "X-OpenRig-Session": sender } : {}) },
      body: JSON.stringify(body),
    });
  };
  const rowCount = () => (db.prepare("SELECT COUNT(*) c FROM queue_items").get() as { c: number }).c;
  return { db, repo, post, rowCount, forwards: () => forwardCount };
}

describe("MH-3 guard fixback — PL-007 target_repo validates BEFORE any cross-host forward", () => {
  let h: ReturnType<typeof makeHarness> | undefined;
  afterEach(() => { h?.db.close(); h = undefined; });

  it("cross-host CREATE with an invalid explicit targetRepo: 400 unknown_target_repo, NO forward, no local write", async () => {
    h = makeHarness();
    const res = await h.post("/api/queue/create", {
      sourceSession: "orch@rig-a", destinationSession: "dev@rig-b",
      body: "x", hostId: "vps-b", targetRepo: "repo-BOGUS", nudge: false,
    });
    expect(res.status).toBe(400);
    const refusal = (await res.json()) as { error: string; message: string; knownRepos?: string[] };
    expect(refusal).toMatchObject({ error: "unknown_target_repo" });
    // Slice 15 fold-in: compact `whoami --json` has no workspace; the hint names the form that does.
    expect(refusal.message).toContain("rig whoami --full --json | jq .workspace.repos");
    expect(refusal.message).not.toContain("rig whoami --json |");
    expect(h.forwards()).toBe(0);
    expect(h.rowCount()).toBe(0);
  });

  it("cross-host CREATE with a valid explicit targetRepo: validated, then forwarded (no local row)", async () => {
    h = makeHarness();
    const res = await h.post("/api/queue/create", {
      sourceSession: "orch@rig-a", destinationSession: "dev@rig-b",
      body: "x", hostId: "vps-b", targetRepo: "repo-ok", nudge: false,
    });
    expect(res.status).toBe(201);
    expect(h.forwards()).toBe(1);
    expect(h.rowCount()).toBe(0);
  });

  it("cross-host HANDOFF with an invalid explicit targetRepo: 400 BEFORE the forward; source NOT closed", async () => {
    h = makeHarness();
    await h.repo.create({ qitemId: mintQitemId("qitem-src"), sourceSession: "orch@rig-a", destinationSession: "worker@rig-a", body: "src", nudge: false });
    const res = await h.post("/api/queue/qitem-src/handoff", {
      fromSession: "worker@rig-a", toSession: "dev@rig-b",
      hostId: "vps-b", targetRepo: "repo-BOGUS", nudge: false,
    });
    expect(res.status).toBe(400);
    expect((await res.json()) as { error: string }).toMatchObject({ error: "unknown_target_repo" });
    expect(h.forwards()).toBe(0);
    const source = must(h.repo.getById(mintQitemId("qitem-src")));
    expect(source.state).toBe("pending");
    expect(source.closureTarget).toBeNull();
  });

  it("cross-host HANDOFF-AND-COMPLETE with an invalid explicit targetRepo: 400 BEFORE the forward; source NOT closed", async () => {
    h = makeHarness();
    await h.repo.create({ qitemId: mintQitemId("qitem-src2"), sourceSession: "orch@rig-a", destinationSession: "worker@rig-a", body: "src", nudge: false });
    const res = await h.post("/api/queue/qitem-src2/handoff-and-complete", {
      fromSession: "worker@rig-a", toSession: "dev@rig-b",
      hostId: "vps-b", targetRepo: "repo-BOGUS", nudge: false,
    });
    expect(res.status).toBe(400);
    expect(h.forwards()).toBe(0);
    expect(must(h.repo.getById(mintQitemId("qitem-src2"))).state).toBe("pending");
  });

  it("cross-host HANDOFF with a valid explicit targetRepo: validated, forwarded, source closed", async () => {
    h = makeHarness();
    await h.repo.create({ qitemId: mintQitemId("qitem-src3"), sourceSession: "orch@rig-a", destinationSession: "worker@rig-a", body: "src", nudge: false });
    const res = await h.post("/api/queue/qitem-src3/handoff", {
      fromSession: "worker@rig-a", toSession: "dev@rig-b",
      hostId: "vps-b", targetRepo: "repo-ok", nudge: false,
    });
    expect(res.status).toBe(201);
    expect(h.forwards()).toBe(1);
    expect(must(h.repo.getById(mintQitemId("qitem-src3"))).state).toBe("handed-off");
  });

  it("INHERITED source.targetRepo (no explicit override) is NOT re-validated on cross-host handoff (already accepted on the source row)", async () => {
    h = makeHarness();
    // Seed the source row with a targetRepo the fake authority would REJECT
    // today (repo layer accepts it — older rows / evolved workspaces exist).
    await h.repo.create({ qitemId: mintQitemId("qitem-src4"), sourceSession: "someone@rig-z", destinationSession: "worker@rig-a", body: "src", targetRepo: "repo-legacy", nudge: false });
    const res = await h.post("/api/queue/qitem-src4/handoff", {
      fromSession: "worker@rig-a", toSession: "dev@rig-b",
      hostId: "vps-b", nudge: false,
    });
    // No explicit override → no re-validation → the forward proceeds and the
    // inherited value rides the forwarded body.
    expect(res.status).toBe(201);
    expect(h.forwards()).toBe(1);
    expect(must(h.repo.getById(mintQitemId("qitem-src4"))).state).toBe("handed-off");
  });

  it("LOCAL create/handoff validation ordering unchanged (invalid explicit targetRepo still 400s locally)", async () => {
    h = makeHarness();
    const create = await h.post("/api/queue/create", {
      sourceSession: "orch@rig-a", destinationSession: "worker@rig-a",
      body: "x", targetRepo: "repo-BOGUS", nudge: false,
    });
    expect(create.status).toBe(400);
    await h.repo.create({ qitemId: mintQitemId("qitem-src5"), sourceSession: "orch@rig-a", destinationSession: "worker@rig-a", body: "src", nudge: false });
    const handoff = await h.post("/api/queue/qitem-src5/handoff", {
      fromSession: "worker@rig-a", toSession: "peer@rig-a", targetRepo: "repo-BOGUS", nudge: false,
    });
    expect(handoff.status).toBe(400);
  });
});

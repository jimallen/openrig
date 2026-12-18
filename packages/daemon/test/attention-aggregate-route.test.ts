import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// OPR.0.4.4.15 S15-3 — GET /api/queue/attention-aggregate (FR-1 route leg).
//
// The zero-config negative is the load-bearing pin here (arch ruling 3):
// the aggregate lives on a NEW sibling endpoint and the existing
// /list?attention=1 wire is byte-preserved — same repo query, same bare
// array, no hostId, no hosts[]. Fan-out depth is owned by the aggregator
// unit tests; this file pins the route wiring + payload contract shape.

import { describe, it, expect, afterEach, vi } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { queueRoutes } from "../src/routes/queue.js";
import { LOCAL_HOST_ID } from "../src/domain/hosts/fanout-contract.js";
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";

const REGISTRY: HostRegistry = {
  hosts: [{ id: "vps-b", transport: "ssh", target: "b.local" }], // ssh → unsupported-transport, no network needed
};

const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

async function makeApp(opts: { subscriptions?: { hostId: string; enabled: boolean }[]; withStore?: boolean } = {}) {
  const db = createDb();
  databases.push(db);
  migrate(db, ALL_MIGRATIONS);
  const bus = new EventBus(new SqliteRigEventLog(db));
  const repo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  await repo.create({
    qitemId: qitemId("q-1"),
    sourceSession: "worker@rig",
    destinationSession: "human-founder@external",
    body: "Sign off needed",
    summary: "Sign off needed",
    evidenceRef: "docs/signoff.md",
    priority: "urgent",
    tier: "human-gate",
    nudge: false,
  });
  const created = JSON.parse(JSON.stringify(repo.listAttention({ state: ["pending", "in-progress", "blocked"] })[0])) as Record<string, unknown>;
  const attentionCalls: unknown[] = [];
  const origListAttention = repo.listAttention.bind(repo);
  vi.spyOn(repo, "listAttention").mockImplementation((query) => {
    attentionCalls.push(query);
    return origListAttention(query);
  });
  const store = new SettingsStore(
    { path: "/dev/null", read: () => ({ ok: false, problem: "missing", message: "missing" }), exists: () => false, write: () => { return; }, remove: () => { return; } },
    "/tmp/attention-aggregate-route-test",
    {},
    { warn: () => { return; } },
  );
  vi.spyOn(store, "listFeedHostSubscriptions").mockImplementation(() => opts.subscriptions ?? []);
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("queueRepo", repo);
    if (opts.withStore !== false) c.set("settingsStore", store);
    c.set("hostRegistryLoader", () => ({ ok: true, registry: REGISTRY }));
    await next();
  });
  app.route("/api/queue", queueRoutes());
  return { app, attentionCalls, created };
}

describe("GET /api/queue/attention-aggregate", () => {
  it("zero-config: local items stamped + [local ok] hosts row; the SAME repo query + open-state default as /list", async () => {
    const { app, attentionCalls, created } = await makeApp({ subscriptions: [] });
    const res = await app.request("/api/queue/attention-aggregate");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      items: [{ ...created, hostId: LOCAL_HOST_ID }],
      hosts: [{ hostId: LOCAL_HOST_ID, status: "ok" }],
    });
    expect(attentionCalls).toEqual([{ state: ["pending", "in-progress", "blocked"] }]);
  });

  it("missing settings store degrades to zero-config (no throw, local-only payload)", async () => {
    const { app } = await makeApp({ withStore: false });
    const res = await app.request("/api/queue/attention-aggregate");
    expect(res.status).toBe(200);
    const data = (await res.json()) as { hosts: unknown[] };
    expect(data.hosts).toEqual([{ hostId: LOCAL_HOST_ID, status: "ok" }]);
  });

  it("a subscribed host flows through the aggregator (ssh entry → structured unsupported-transport, local intact)", async () => {
    const { app } = await makeApp({ subscriptions: [{ hostId: "vps-b", enabled: true }] });
    const res = await app.request("/api/queue/attention-aggregate");
    const data = (await res.json()) as { items: Record<string, unknown>[]; hosts: Record<string, unknown>[] };
    expect(data.items.map((i) => i["qitemId"])).toEqual(["q-1"]);
    expect(data.hosts).toHaveLength(2);
    expect(data.hosts[1]).toMatchObject({ hostId: "vps-b", status: "unsupported-transport" });
  });

  it("ZERO-CONFIG WIRE PARITY: /list?attention=1 stays the bare array with additive destination-node fields — no hostId, no hosts[]", async () => {
    const { app, created } = await makeApp({ subscriptions: [] });
    const res = await app.request("/api/queue/list?attention=1");
    expect(res.status).toBe(200);
    const data: unknown = await res.json();
    expect(data).toEqual([
      {
        ...created,
        destinationNodeId: null,
        destinationNodeStatus: "unrecorded",
      },
    ]); // exact bare array with ldf4.4 additive provenance fields, unwrapped, no hostId/hosts[]
  });
});

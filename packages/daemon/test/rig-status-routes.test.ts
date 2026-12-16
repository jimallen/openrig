import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Hono } from "hono";
import type Database from "better-sqlite3";
import type { RigRepository } from "../src/domain/rig-repository.js";
import type { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

function countSessions(db: Database.Database): number {
  return (db.prepare("SELECT COUNT(*) as c FROM sessions").get() as { c: number }).c;
}

describe("OPR.0.4.3.22 — rig-status + launch-plan routes", () => {
  let db: Database.Database;
  let app: Hono;
  let repo: RigRepository;
  let sessionRegistry: SessionRegistry;

  beforeEach(() => {
    db = createFullTestDb();
    const setup = createTestApp(db);
    app = setup.app;
    repo = setup.rigRepo;
    sessionRegistry = setup.sessionRegistry;
  });

  afterEach(() => {
    db.close();
  });

  it("GET /api/rigs/:id/status → 404 for an unknown rig", async () => {
    const res = await app.request("/api/rigs/nope/status");
    expect(res.status).toBe(404);
  });

  it("GET /api/rigs/:id/status → composed status object with a src provenance array", async () => {
    const rig = repo.createRig("r-status");
    repo.addNode(rig.id, mintLogicalId("dev"), { role: "dev" });

    const res = await app.request(`/api/rigs/${rig.id}/status`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      rigId: string;
      rigName: string;
      status: string;
      src: string[];
      perSeat: unknown[];
    };
    expect(body.rigId).toBe(rig.id);
    expect(body.rigName).toBe("r-status");
    expect(["up", "partial", "down", "blocked", "unknown"]).toContain(body.status);
    // Composed, not inferred — the source signals are visible in the response.
    expect(Array.isArray(body.src)).toBe(true);
    expect(body.src.some((s) => s.startsWith("ps:"))).toBe(true);
    expect(Array.isArray(body.perSeat)).toBe(true);
    // A never-launched rig has no running seats → not up.
    expect(body.status).not.toBe("up");
  });

  it("POST /api/rigs/:id/launch-plan is READ-ONLY: returns mutated:false and creates ZERO sessions", async () => {
    const rig = repo.createRig("r-plan");
    repo.addNode(rig.id, mintLogicalId("dev"), { role: "dev" });

    const before = countSessions(db);
    const res = await app.request(`/api/rigs/${rig.id}/launch-plan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      mutated: boolean;
      nodes: unknown[];
    };
    expect(body.status).toBe("plan");
    expect(body.mutated).toBe(false);
    expect(Array.isArray(body.nodes)).toBe(true);
    // The read-only contract: no session was created / killed / replaced.
    expect(countSessions(db)).toBe(before);
  });

  it("launch-plan reads the registry connection even when the separately injected records are split", async () => {
    const other = createFullTestDb();
    try {
      const rig = repo.createRig("split-plan");
      const node = repo.addNode(rig.id, mintLogicalId("dev"), { runtime: "claude-code" });
      const session = sessionRegistry.registerSession(node.id, mintSessionName("dev@split-plan"));
      forceSessionStatus(sessionRegistry, session.id, "running");
      const split = createTestApp(db, { appDeps: { sessionRecords: new SqliteSessionRecords(other) } }).app;
      const request = (target: Hono) => target.request(`/api/rigs/${rig.id}/launch-plan`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      const baseline = await request(app);
      const actual = await request(split);
      expect(baseline.status).toBe(200);
      expect(actual.status).toBe(200);
      const expected = await baseline.json() as { nodes: { hasHistory: boolean }[] };
      const result = await actual.json() as { nodes: unknown[] };
      expect(expected.nodes[0]?.hasHistory).toBe(true);
      expect(result.nodes).toEqual(expected.nodes);
    } finally { other.close(); }
  });

  it("POST /api/rigs/:id/launch-plan → 404 for an unknown rig", async () => {
    const res = await app.request("/api/rigs/nope/launch-plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(404);
  });

  it("POST /api/rigs/:id/launch-plan with freshLogicalIds forecasts fresh-primed for that seat (no mutation)", async () => {
    const rig = repo.createRig("r-fresh");
    const node = repo.addNode(rig.id, mintLogicalId("dev"), { role: "dev" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev@r-fresh"));
    forceSessionStatus(sessionRegistry, session.id, "running");

    const before = countSessions(db);
    const res = await app.request(`/api/rigs/${rig.id}/launch-plan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ freshLogicalIds: ["dev"] }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      mutated: boolean;
      nodes: { logicalId: string; intendedAction: string }[];
    };
    expect(body.mutated).toBe(false);
    const dev = body.nodes.find((n) => n.logicalId === "dev");
    expect(must(dev).intendedAction).toBe("fresh-primed");
    expect(countSessions(db)).toBe(before);
  });
});

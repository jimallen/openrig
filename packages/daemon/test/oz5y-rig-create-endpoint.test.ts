// workspaces-oz5y: POST /api/rigs created a rig around the rigspec instantiator, so it skipped the running-name guard and wrote
// no rig.created event. No product caller used it (census in the unit's handoff), so it is removed. A caller now gets an explicit
// 405 naming the supported create path, with nothing written, never a silent 404 or a rig beside a running one.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Hono } from "hono";
import type Database from "better-sqlite3";
import type { RigRepository } from "../src/domain/rig-repository.js";
import type { SessionRegistry } from "../src/domain/session-registry.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { setOffCommands, closesCleanly } from "./helpers/shell-argv.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";

interface Refusal { error: string; code: string }

describe("POST /api/rigs no longer creates a rig around the instantiator (workspaces-oz5y)", () => {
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

  const rigRows = (): number => (db.prepare("SELECT COUNT(*) AS n FROM rigs").get() as { n: number }).n;
  const eventRows = (): number => (db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
  const post = (body: unknown): Promise<Response> => Promise.resolve(app.request("/api/rigs", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));

  it("a POST with the name of a running rig is refused, and no second rig of that name exists", async () => {
    const rig = repo.createRig("busy");
    const node = repo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@busy"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    const before = { rigs: rigRows(), events: eventRows() };

    const res = await post({ name: "busy" });

    expect(res.status).toBe(405);
    expect(repo.listRigs({}).filter((r) => r.name === "busy")).toHaveLength(1);
    expect({ rigs: rigRows(), events: eventRows() }).toEqual(before);
  });

  it("a POST with a fresh name is refused with the supported create path, writing nothing", async () => {
    const before = { rigs: rigRows(), events: eventRows() };

    const res = await post({ name: "fresh" });

    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET");
    const body = (await res.json()) as Refusal;
    expect(body.code).toBe("rig_create_needs_spec");
    expect(setOffCommands(body.error)).toEqual(["rig up <spec.yaml>"]);
    expect(closesCleanly(body.error, "rig up <spec.yaml>")).toBe(true);
    expect({ rigs: rigRows(), events: eventRows() }).toEqual(before);
  });

  it("a POST with no name is refused the same way, not as a missing-field 400", async () => {
    const res = await post({});
    expect(res.status).toBe(405);
    expect(rigRows()).toBe(0);
  });

  it("control: GET /api/rigs on the same path still lists rigs", async () => {
    repo.createRig("listed");
    const res = await app.request("/api/rigs");
    expect(res.status).toBe(200);
    expect(((await res.json()) as Array<{ name: string }>).map((r) => r.name)).toEqual(["listed"]);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

describe("queue route reads require the queue aggregate", () => {
  let db: ReturnType<typeof createFullTestDb>;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { db.close(); });

  it("node detail reports the queue reader unavailable instead of reading a sibling database", async () => {
    const setup = createTestApp(db);
    const rig = setup.rigRepo.createRig("queue-route");
    const node = setup.rigRepo.addNode(rig.id, logicalId("dev.impl"), { runtime: "claude-code" });
    setup.sessionRegistry.registerSession(node.id, sessionName("dev-impl@queue-route"));
    const url = `/api/rigs/${rig.id}/nodes/dev.impl`;
    expect((await setup.app.request(url)).status).toBe(200);
    const withoutQueue = createApp({ ...setup.appDependencies, queueRepo: undefined });
    const response = await withoutQueue.request(url);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "queue_store_unavailable" });
  });

  it("graph reports the queue reader unavailable instead of treating its work as empty", async () => {
    const setup = createTestApp(db);
    const rig = setup.rigRepo.createRig("queue-graph");
    const node = setup.rigRepo.addNode(rig.id, logicalId("dev.impl"), { runtime: "claude-code" });
    setup.sessionRegistry.registerSession(node.id, sessionName("dev-impl@queue-graph"));
    const url = `/api/rigs/${rig.id}/graph`;
    expect((await setup.app.request(url)).status).toBe(200);
    const withoutQueue = createApp({ ...setup.appDependencies, queueRepo: undefined });
    const response = await withoutQueue.request(url);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "queue_store_unavailable" });
  });

  it.each(["detail", "graph"])("%s reports an unavailable queue table before reading inventory", async (surface) => {
    const setup = createTestApp(db);
    const rig = setup.rigRepo.createRig("queue-missing-table");
    const node = setup.rigRepo.addNode(rig.id, logicalId("dev.impl"), { runtime: "claude-code" });
    setup.sessionRegistry.registerSession(node.id, sessionName("dev-impl@queue-missing-table"));
    const suffix = surface === "detail" ? "nodes/dev.impl" : "graph";
    const url = `/api/rigs/${rig.id}/${suffix}`;
    expect((await setup.app.request(url)).status).toBe(200);
    db.exec("DROP TABLE queue_items");
    const response = await setup.app.request(url);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "queue_store_unavailable" });
  });

  it("an empty graph still reports an unavailable queue table", async () => {
    const setup = createTestApp(db);
    const rig = setup.rigRepo.createRig("queue-empty-missing-table");
    const url = `/api/rigs/${rig.id}/graph`;
    expect((await setup.app.request(url)).status).toBe(200);
    db.exec("DROP TABLE queue_items");
    const response = await setup.app.request(url);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "queue_store_unavailable" });
  });

  it.each(["detail", "graph"])("%s takes current work from the queue port", async (surface) => {
    const setup = createTestApp(db);
    const rig = setup.rigRepo.createRig("queue-reader");
    const node = setup.rigRepo.addNode(rig.id, logicalId("dev.impl"), { runtime: "claude-code" });
    setup.sessionRegistry.registerSession(node.id, sessionName("dev-impl@queue-reader"));
    const reader = vi.spyOn(setup.queueRepo.itemReads, "currentInProgressForSessions").mockReturnValue([
      { qitemId: qitemId("q-from-port"), destinationSession: "dev-impl@queue-reader", body: "from the queue port", tier: null },
    ]);
    try {
      const suffix = surface === "detail" ? "nodes/dev.impl" : "graph";
      const response = await setup.app.request(`/api/rigs/${rig.id}/${suffix}`);
      expect(response.status).toBe(200);
      const json = await response.json() as { currentQitems?: Array<{ qitemId: string }>; nodes?: Array<{ data: { currentQitems?: Array<{ qitemId: string }> } }> };
      const items = surface === "detail" ? json.currentQitems : json.nodes?.flatMap((n) => n.data.currentQitems ?? []);
      expect(items).toEqual([expect.objectContaining({ qitemId: "q-from-port" })]);
      if (surface === "detail") expect(reader).toHaveBeenCalledWith(["dev-impl@queue-reader"], 3, new Map([["dev-impl@queue-reader", node.id]]));
      else expect(reader).toHaveBeenCalledWith(["dev-impl@queue-reader"], undefined, new Map([["dev-impl@queue-reader", node.id]]));
    } finally { reader.mockRestore(); }
  });

  it("node detail keeps the three-item cap and the 80-character excerpt", async () => {
    const setup = createTestApp(db);
    const rig = setup.rigRepo.createRig("queue-cap");
    const node = setup.rigRepo.addNode(rig.id, logicalId("dev.impl"), { runtime: "claude-code" });
    setup.sessionRegistry.registerSession(node.id, sessionName("dev-impl@queue-cap"));
    const read = vi.spyOn(setup.queueRepo.itemReads, "currentInProgressForSessions").mockReturnValue(
      ["a", "b", "c"].map((id) => ({ qitemId: qitemId(id), destinationSession: "dev-impl@queue-cap", body: "x".repeat(81), tier: null })),
    );
    try {
      const response = await setup.app.request(`/api/rigs/${rig.id}/nodes/dev.impl`);
      expect(response.status).toBe(200);
      const body = await response.json() as { currentQitems: Array<{ qitemId: string; bodyExcerpt: string }> };
      expect(body.currentQitems.map((item) => item.qitemId)).toEqual(["a", "b", "c"]);
      expect(read).toHaveBeenCalledWith(["dev-impl@queue-cap"], 3, new Map([["dev-impl@queue-cap", node.id]]));
      expect(body.currentQitems[0]?.bodyExcerpt).toBe(`${"x".repeat(80)}…`);
    } finally { read.mockRestore(); }
  });

  it("restore-check preserves the queue probe error without reporting a healthy store", async () => {
    const setup = createTestApp(db);
    const rig = setup.rigRepo.createRig("queue-failed");
    setup.rigRepo.addNode(rig.id, logicalId("dev.impl"), { runtime: "claude-code" });
    const probe = vi.spyOn(setup.queueRepo.itemReads, "assertStoreQueryable").mockImplementation(() => { throw new Error("fixture probe failure"); });
    try {
      const response = await setup.app.request("/api/restore-check?noHooks=true");
      expect(response.status).toBe(200);
      const body = await response.json() as { checks: Array<{ check: string; status: string; evidence: string }> };
      expect(body.checks.find((check) => check.check === "seat.dev.impl.queue-store")).toMatchObject({
        status: "yellow", evidence: "Daemon SQLite queue_items store could not be queried: fixture probe failure",
      });
      expect(probe).toHaveBeenCalled();
    } finally { probe.mockRestore(); }
  });

  it("restore-check reports an unavailable queue probe when the queue reader is absent", async () => {
    const setup = createTestApp(db);
    const rig = setup.rigRepo.createRig("queue-restore");
    setup.rigRepo.addNode(rig.id, logicalId("dev.impl"), { runtime: "claude-code" });
    const withoutQueue = createApp({ ...setup.appDependencies, queueRepo: undefined });
    const response = await withoutQueue.request("/api/restore-check?noHooks=true");
    expect(response.status).toBe(200);
    const body = await response.json() as { checks: Array<{ check: string; status: string }> };
    expect(body.checks.find((check) => check.check === "seat.dev.impl.queue-store")?.status).toBe("yellow");
  });
});

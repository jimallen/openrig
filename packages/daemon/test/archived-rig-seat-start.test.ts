// workspaces-43k2.19: an archived rig runs nothing, so a seat of one is not started by `rig seat launch` (fresh or its plan) or
// `rig seat restart`. A seat ref naming the archived rig by id, or by a name only archived rigs carry, is refused as rig_archived
// (the rule's one text), not seat_not_found. And the rule decides on the resolved seat's rig itself, so the inventory's archive
// filter is not the only thing between a start and an archived rig. Fake tmux only: no live session is touched.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import type { RigArchiveFilter } from "../src/domain/rig-repository.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { testLifecycleDeps, seatPersistence } from "./helpers/seat-persistence.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { Hono } from "hono";
import { nodesRoutes } from "../src/routes/sessions.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";

describe("a seat of an archived rig is not started (workspaces-43k2.19)", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;
  beforeEach(() => { db = createFullTestDb(); setup = createTestApp(db); });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  function archivedSeat(rigName = "selected") {
    const rig = setup.rigRepo.createRig(rigName);
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("operator.agent"), { runtime: "codex", model: "configured-model" });
    const session = setup.sessionRegistry.registerSession(node.id, mintSessionName(`operator-agent@${rigName}`));
    seedSeatBinding(setup.sessionRegistry, node.id, { tmuxSession: session.sessionName, tmuxPane: "%1" });
    expect(setup.rigRepo.archiveRig(rig.id)).toBe(true);
    return rig;
  }
  async function post(path: string, ref: string, body: Record<string, unknown>) {
    const res = await setup.app.request(`/api/seat/${path}/${encodeURIComponent(ref)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as { code?: string; message?: string } };
  }

  it("rig seat launch --fresh by the archived rig's id: 409 rig_archived, the rule's text, nothing launched", async () => {
    const rig = archivedSeat();
    const launch = vi.spyOn(NodeLauncher.prototype, "launchNode");
    const res = await post("launch", `operator.agent@${rig.id}`, { fresh: true, reason: "43k2.19" });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "rig_archived" });
    expect(res.body.message).toBe(`Rig ${rig.id} ("selected") is archived, and an archived rig runs nothing. Bring it back first with 'rig unarchive ${rig.id}'.`);
    expect(launch).not.toHaveBeenCalled();
  });

  it("rig seat launch --fresh by a name only archived rigs carry: 409 rig_archived, nothing launched", async () => {
    archivedSeat();
    const launch = vi.spyOn(NodeLauncher.prototype, "launchNode");
    const res = await post("launch", "operator.agent@selected", { fresh: true, reason: "43k2.19" });
    expect(res).toMatchObject({ status: 409, body: { code: "rig_archived" } });
    expect(launch).not.toHaveBeenCalled();
  });

  function ruleText(rig: { id: string }) {
    return `Rig ${rig.id} ("selected") is archived, and an archived rig runs nothing. Bring it back first with 'rig unarchive ${rig.id}'.`;
  }

  it("the launch plan is refused the same way, with the rule's text, by id and by name", async () => {
    const rig = archivedSeat();
    for (const ref of [`operator.agent@${rig.id}`, "operator.agent@selected"]) {
      const res = await post("launch-plan", ref, { fresh: true });
      expect(res).toMatchObject({ status: 409, body: { code: "rig_archived", message: ruleText(rig) } });
    }
  });

  it("rig seat continue by id and by name: 409 rig_archived, the rule's text, no startup", async () => {
    const rig = archivedSeat();
    const start = vi.spyOn(StartupOrchestrator.prototype, "startNode");
    for (const ref of [`operator.agent@${rig.id}`, "operator.agent@selected"]) {
      const res = await post("continue", ref, {});
      expect(res).toMatchObject({ status: 409, body: { code: "rig_archived", message: ruleText(rig) } });
    }
    expect(start).not.toHaveBeenCalled();
  });

  it("rig seat handover by id and by name, dry run, at once and when idle: 409 rig_archived, the rule's text", async () => {
    const rig = archivedSeat();
    for (const ref of [`operator.agent@${rig.id}`, "operator.agent@selected"]) {
      for (const body of [{ reason: "43k2.19", source: "fresh", dryRun: true }, { reason: "43k2.19", source: "fresh" }, { reason: "43k2.19", source: "fresh", whenIdle: true }]) {
        const res = await post("handover", ref, body);
        expect(res).toMatchObject({ status: 409, body: { code: "rig_archived", message: ruleText(rig) } });
      }
    }
  });

  it("a handover whose bare ref resolves to the archived rig's seat is refused by the rule itself", async () => {
    const rig = archivedSeat();
    const listRigs = setup.rigRepo.listRigs.bind(setup.rigRepo);
    vi.spyOn(setup.rigRepo, "listRigs").mockImplementation((filter?: RigArchiveFilter) => listRigs({ ...filter, includeArchived: true }));
    const res = await post("handover", "operator.agent", { reason: "43k2.19", source: "fresh", dryRun: true });
    expect(res).toMatchObject({ status: 409, body: { code: "rig_archived", message: ruleText(rig) } });
  });

  describe("the node launcher, which every session launch goes through", () => {
    function archivedUnboundSeat() {
      const rig = setup.rigRepo.createRig("selected");
      setup.rigRepo.addNode(rig.id, mintLogicalId("operator.agent"), { runtime: "codex", model: "configured-model" });
      expect(setup.rigRepo.archiveRig(rig.id)).toBe(true);
      return rig;
    }

    it("launchNode on an archived rig: rig_archived, the rule's text, no session", async () => {
      const rig = archivedUnboundSeat();
      const createSession = vi.spyOn(setup.tmuxAdapter, "createSession");
      expect(await setup.nodeLauncher.launchNode(rig.id, mintLogicalId("operator.agent"))).toEqual({ ok: false, code: "rig_archived", message: ruleText(rig) });
      expect(createSession).not.toHaveBeenCalled();
    });

    it("the node launch route, unpodded and with no restore orchestrator wired: 409 rig_archived, the rule's text, no session", async () => {
      const rig = archivedUnboundSeat();
      const createSession = vi.spyOn(setup.tmuxAdapter, "createSession");
      const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
      app.use("*", async (c, next) => { c.set("rigRepo", setup.rigRepo); c.set("nodeLauncher", setup.nodeLauncher); await next(); });
      app.route("/api/rigs/:rigId/nodes", nodesRoutes);
      const res = await app.request(`/api/rigs/${rig.id}/nodes/operator.agent/launch`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "rig_archived", message: ruleText(rig) });
      expect(createSession).not.toHaveBeenCalled();
    });
  });

  it("control: a name a live rig also carries names the live rig, so it is not refused as archived", async () => {
    archivedSeat();
    const live = setup.rigRepo.createRig("selected");
    setup.rigRepo.addNode(live.id, mintLogicalId("operator.agent"), { runtime: "codex", model: "configured-model" });
    const res = await post("launch", "operator.agent@selected", { fresh: true, reason: "43k2.19" });
    expect(res.body.code).not.toBe("rig_archived");
    expect(res.body.code).not.toBe("seat_not_found");
  });

  // The inventory's archive filter is the first line; the rule is the second. A repository whose listing includes archived rigs
  // stands in for a future filter change: a bare ref then resolves to the archived seat, and every start verb still refuses it.
  describe("when resolution reaches the archived rig's seat", () => {
    function service() {
      const composed = composeRigRepository(db);
      const rigRepo = composed.repository;
      const listRigs = rigRepo.listRigs.bind(rigRepo);
      vi.spyOn(rigRepo, "listRigs").mockImplementation((filter?: RigArchiveFilter) => listRigs({ ...filter, includeArchived: true }));
      const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
      return new SeatLifecycleService(testLifecycleDeps({ ...seatPersistence(db, composed), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
        sessionRecords: new SqliteSessionRecords(db), host: fixedHostEnvironment(), inventory: inventoryOver(db), rigRepo,
        eventBus: new EventBus(new SqliteRigEventLog(db)), tmuxAdapter: stubOf<TmuxAdapter>({}) }));
    }

    it("launch --fresh, its plan, continue and restart refuse it as rig_archived, with the rule's text", async () => {
      const rig = archivedSeat();
      const launch = vi.spyOn(NodeLauncher.prototype, "launchNode");
      const svc = service();
      const refused = { ok: false, code: "rig_archived", message: ruleText(rig) };
      expect(await svc.launchFresh({ seatRef: "operator.agent", fresh: true, reason: "43k2.19" })).toMatchObject(refused);
      expect(await svc.planFresh({ seatRef: "operator.agent", fresh: true })).toMatchObject(refused);
      expect(await svc.continueFreshStartup("operator.agent")).toMatchObject(refused);
      expect(await svc.restartInPlace({ seatRef: "operator.agent", reason: "43k2.19" })).toMatchObject(refused);
      expect(launch).not.toHaveBeenCalled();
    });
  });
});

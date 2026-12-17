import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { activityRoutes } from "../src/routes/activity.js";
import { runtimeRungInventory } from "../src/domain/activity-taxonomy.js";
import { HcAdapter } from "../src/adapters/hc-adapter.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { HcIdentity } from "../src/adapters/hc-identity.js";
import { findHc, startHcScratch } from "./helpers/hc-scratch.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatLookup } from "../src/adapters/sqlite-seat-lookup.js";
import { setContextValue } from "./helpers/context.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { clearSeatBinding, seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
// hc has no window-activity clock (design-hc-cutover §3 gap 4; HcAdapter wires none), which is a product call not made here. The
// first row's subject is the sweep's reading of the core's real membership, so it passes a clock of its own: the seat last moved in
// 2023, far from wall clock, hence idle at every sweep, as the injected reader clock made it before.
const STALE_ACTIVITY_SECONDS = 1_700_000_000;

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

function fixture(
  tmux: ConstructorParameters<typeof SeatActivityService>[0]["tmux"] = { readPaneLastActivity: () => Promise.resolve(null) },
  now?: () => Date,
) {
  const db = createFullTestDb();
  cleanups.push(() => { db.close(); });
  const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
  const rig = rigs.createRig("retirement-hooks");
  const node = rigs.addNode(rig.id, mintLogicalId("dev.a"), { runtime: "claude-code" });
  const sessions = new SessionRegistry(new SqliteSessionRecords(db));
  const session = sessions.registerSession(node.id, mintSessionName("dev-a@retirement-hooks"));
  forceSessionStatus(sessions, session.id, "running");
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const store = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus,
    resolveOccupantGeneration: id => sessions.currentOccupantTenure(id)?.generationUuid ?? null,
    isRegisteredOccupantGeneration: (id, generation) => sessions.isOccupantGenerationRegistered(id, generation) });
  const oracle = new SeatActivityService({ tmux, defaultWindowSeconds: 3, clock: { now: () => c1InstantOf(now ? now() : new Date()) } });
  const app = new Hono();
  app.use("*", async (c, next) => {
    setContextValue(c, "agentActivityStore", store);
    setContextValue(c, "activityHookToken", "fixture-token");
    setContextValue(c, "seatActivityService", oracle);
    setContextValue(c, "seatLookup", new SqliteSeatLookup(db));
    await next();
  });
  app.route("/api/activity", activityRoutes);
  const generation = must(sessions.currentOccupantTenure(node.id)).generationUuid;
  async function hook(input: { sessionName?: string | undefined; nodeId?: string; hookEvent?: string; subtype?: string; generation?: string | undefined } = {}) {
    const count = db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'agent.activity'").get() as { n: number };
    const response = await app.request("/api/activity/hooks", { method: "POST",
      headers: { authorization: "Bearer fixture-token", "Content-Type": "application/json" },
      body: JSON.stringify({ runtime: "claude-code", hookEvent: "Notification", subtype: "idle_prompt", generation,
        sessionName: session.sessionName, ...input }) });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { ok: boolean }).ok).toBe(true);
    const after = db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'agent.activity'").get() as { n: number };
    expect(after.n).toBe(count.n + 1); // late reports remain archival records
  }
  return { db, rig, rigs, node, sessions, session, oracle, hook, store, generation, eventBus, app };
}

describe("retired hook evidence through the real HTTP route", () => {
  it.runIf(findHc() !== null)("a differently named successor's first permission hook survives before the next sweep", async () => {
    const core = startHcScratch();
    cleanups.push(() => { core.cleanup();  return Promise.resolve(); });
    const host = new HcAdapter(core.client(), { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const f = fixture(new HcIdentity(core.client(), { activity: () => STALE_ACTIVITY_SECONDS, clock: systemClock, monotonicClock: nodeMonotonicClock }));
    expect(await host.createSession(f.session.sessionName, "/tmp"), "the first occupant got a terminal").toEqual({ ok: true });
    await f.oracle.pollAllRunningTmuxSeats(testSeatInventoryFacts(f.db));
    expect(f.oracle.getSeatStateBySession(f.session.sessionName)?.activity).toBe("idle-at-prompt");
    expect(await host.killSession(f.session.sessionName)).toEqual({ ok: true });
    forceSessionStatus(f.sessions, f.session.id, "exited");
    clearSeatBinding(f.sessions, f.node.id);
    // The successor is a new occupant under a different name (the handover shape; adopting an external session is dropped).
    const successor = "dev-b@retirement-hooks";
    expect(await host.createSession(successor, "/tmp"), "the successor got a terminal").toEqual({ ok: true });
    const next = f.sessions.registerSession(f.node.id, mintSessionName(successor));
    forceSessionStatus(f.sessions, next.id, "running");
    const generation = must(f.sessions.currentOccupantTenure(f.node.id)).generationUuid;
    await f.hook({ sessionName: successor, nodeId: f.node.id, subtype: "permission_prompt", generation });
    expect(f.store.getLatestForNode({ nodeId: f.node.id })).toMatchObject({ state: "needs_input", reason: "permission_prompt" });
    expect(f.oracle.getSeatStateBySession(successor)?.needsInput).toEqual({ count: 1, reason: "permission_prompt" });
    expect(f.oracle.getSeatStateBySession(f.session.sessionName)).toBeNull();
    await f.oracle.pollAllRunningTmuxSeats(testSeatInventoryFacts(f.db));
    await f.oracle.pollAllRunningTmuxSeats(testSeatInventoryFacts(f.db));
    expect(f.oracle.getSeatStateBySession(successor)?.needsInput).toEqual({ count: 1, reason: "permission_prompt" });
    await f.hook(); // old occupant remains archival and cannot replace the successor
    expect(f.oracle.getSeatStateBySession(successor)?.needsInput).toEqual({ count: 1, reason: "permission_prompt" });
  });

  it("a delayed hook remains recorded but cannot restore an exited seat's oracle", async () => {
    const f = fixture();
    await f.hook();
    expect(must(f.oracle.getSeatState(f.node.id)).activity).toBe("idle-at-prompt");
    forceSessionStatus(f.sessions, f.session.id, "exited");
    await f.oracle.pollAllRunningTmuxSeats(testSeatInventoryFacts(f.db));
    await f.hook();
    expect(must(f.oracle.getSeatState(f.node.id)).activity).toBe("unknown");
    expect(f.oracle.getSeatStateBySession(f.session.sessionName)).toBeNull();
  });

  it.each([false, true])("a prior session hook cannot replace a live successor (nodeId supplied: %s)", async withNodeId => {
    const f = fixture(); await f.hook();
    forceSessionStatus(f.sessions, f.session.id, "exited");
    const successor = f.sessions.registerSession(f.node.id, mintSessionName("dev-b@retirement-hooks"));
    forceSessionStatus(f.sessions, successor.id, "running");
    await f.oracle.pollAllRunningTmuxSeats(testSeatInventoryFacts(f.db));
    await f.hook({ sessionName: successor.sessionName, nodeId: f.node.id, hookEvent: "UserPromptSubmit",
      generation: must(f.sessions.currentOccupantTenure(f.node.id)).generationUuid });
    expect(must(f.oracle.getSeatStateBySession(successor.sessionName)).activity).toBe("working");
    await f.hook(withNodeId ? { nodeId: f.node.id } : {});
    expect(must(f.oracle.getSeatState(f.node.id)).activity).toBe("working");
    expect(f.oracle.getSeatStateBySession(f.session.sessionName)).toBeNull();
  });

  it("a live first hook can declare its inventory and nodeId-only reports still feed the current session", async () => {
    const f = fixture();
    expect(f.oracle.getSeatState(f.node.id)).toBeNull();
    await f.hook({ sessionName: undefined, nodeId: f.node.id });
    expect(must(f.oracle.getSeatStateBySession(f.session.sessionName)).activity).toBe("idle-at-prompt");
    expect(f.oracle.hasRungInventory(f.node.id)).toBe(true);
  });

  it("a running non-tmux seat keeps its hook oracle across the tmux sampler sweep", async () => {
    const f = fixture();
    seedSeatBinding(f.sessions, f.node.id, { attachmentType: "external_cli" });
    await f.hook();
    await f.oracle.pollAllRunningTmuxSeats(testSeatInventoryFacts(f.db));
    expect(must(f.oracle.getSeatStateBySession(f.session.sessionName)).activity).toBe("idle-at-prompt");
  });

  it("a delayed registered generation cannot overwrite a same-name successor's current oracle", async () => {
    const f = fixture(); await f.hook();
    forceSessionStatus(f.sessions, f.session.id, "exited");
    await f.oracle.pollAllRunningTmuxSeats(testSeatInventoryFacts(f.db));
    const successor = f.sessions.registerSession(f.node.id, f.session.sessionName, "handover");
    const currentGeneration = must(f.sessions.currentOccupantTenure(f.node.id)).generationUuid;
    expect(currentGeneration).not.toBe(f.generation);
    forceSessionStatus(f.sessions, successor.id, "running");
    await f.oracle.pollAllRunningTmuxSeats(testSeatInventoryFacts(f.db));
    await f.hook({ hookEvent: "UserPromptSubmit", generation: currentGeneration });
    expect(must(f.oracle.getSeatState(f.node.id)).activity).toBe("working");
    await f.hook({ generation: f.generation });
    expect(must(f.store.getLatestForNode({ nodeId: f.node.id })).reason).toBe("generation_mismatch");
    expect(must(f.oracle.getSeatState(f.node.id)).activity).toBe("working");
  });

  it("a live legacy hook without a carried generation retains its existing oracle behavior", async () => {
    const f = fixture(); await f.hook({ generation: undefined });
    expect(must(f.store.getLatestForNode({ nodeId: f.node.id })).generationProvenance).toBe("unresolved");
    expect(must(f.oracle.getSeatState(f.node.id)).activity).toBe("idle-at-prompt");
  });

  it("direct evidence cannot resurrect retirement or rebind a successor; undeclared first evidence remains supported", () => {
    const f = fixture();
    const report = (sessionName: string, seq: number, activity: "working" | "idle-at-prompt") => { f.oracle.reportEvidence({
      seatNodeId: f.node.id, sessionName, sourceId: "tmux:window-activity", rung: "window-sampling", seq,
      observedAt: new Date().toISOString(), activity }); };
    report(f.session.sessionName, 1, "idle-at-prompt");
    expect(must(f.oracle.getSeatState(f.node.id)).activity).toBe("idle-at-prompt");
    f.oracle.forgetSeat(f.session.sessionName);
    report(f.session.sessionName, 2, "working");
    expect(must(f.oracle.getSeatState(f.node.id)).activity).toBe("unknown");
    const successor = "dev-b@retirement-hooks";
    f.oracle.declareRungInventory({ seatNodeId: f.node.id, sessionName: mintSessionName(successor) }, runtimeRungInventory(null));
    report(successor, 1, "working"); report(f.session.sessionName, 3, "idle-at-prompt");
    expect(must(f.oracle.getSeatStateBySession(successor)).activity).toBe("working");
    expect(f.oracle.getSeatStateBySession(f.session.sessionName)).toBeNull();
  });
});

import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { unavailableSeatPersistence } from "./helpers/seat-persistence.js";
import { MemorySeatStartupRecords, memoryStartupRigNames } from "./helpers/memory-seat-startup-records.js";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { refusingSeatInventory, seatInventoryMiddleware, seatWriterMiddleware } from "./helpers/seat-inventory.js";
import { InMemorySeats } from "./helpers/in-memory-seats.js";
import { Hono } from "hono";

// WAVE O FIX R1 — B1 (R2 verdict 508e383d): the PRODUCTION handover construction must
// receive the daemon's ONE SeatActivityService. The service-level swap contract is
// already pinned (seat-handover-service.test.ts); THIS pin holds the actual route seam
// R2's effect probe caught: routes/seat.ts constructed the service without the oracle,
// so a real managed handover committed without declareOccupantSwap and the successor
// could inherit the retiree's evidence and promoted rung authority.

const constructed: Record<string, unknown>[] = [];
const handover = vi.fn<() => Promise<Record<string, unknown>>>(() => Promise.resolve({ ok: true, seat: "x" }));

vi.mock("../src/domain/seat-handover-service.js", () => ({
  SeatHandoverService: class {
    constructor(deps: Record<string, unknown>) {
      constructed.push(deps);
    }
    handover = handover;
  },
}));

import { seatLifecycleService, seatRoutes } from "../src/routes/seat.js";
import { nodeShimFiles } from "../src/adapters/node-shim-files.js";
import { codexSocketRestartCauseIo } from "../src/adapters/codex-seat-socket-files.js";
import { UNAVAILABLE_SESSION_RECORDS } from "../src/domain/session-records.js";
import { setContextValue } from "./helpers/context.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";
import { hcTerminalIsLocal } from "../src/adapters/hc-identity.js";

/** workspaces-y6h49: the process lister the composition root puts on the context, which a failed handover stops its successor through. */
const sentinelLister = (): never[] => [];

function makeApp(sentinelOracle: object, sentinelInvalidator?: object, tmuxAdapter: object = {}) {
  const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
  app.use("*", seatInventoryMiddleware(refusingSeatInventory()));
  app.use("*", seatWriterMiddleware(new InMemorySeats()));
  app.use("*", async (c, next) => {
    c.set("rigRepo", { db: {} });
    setContextValue(c, "composedRigRepo", { repository: {}, connection: { isConnectionSharedBy: () => true } });
    setContextValue(c, "seatHandoverPersistence", Object.assign(() => ({ facts: {}, transitions: {} }), { sharesConnectionWith: () => true }));
    setContextValue(c, "nativePermissions", {});
    setContextValue(c, "launchObservations", {});
    c.set("sessionRegistry", {});
    c.set("discoveryRepo", {});
    c.set("eventBus", { eventLog: {} });
    c.set("tmuxAdapter", tmuxAdapter);
    c.set("seatActivityService", sentinelOracle);
    c.set("listProcesses", sentinelLister);
    if (sentinelInvalidator) c.set("occupantInvalidator", sentinelInvalidator);
    await next();
  });
  app.route("/api/seat", seatRoutes);
  return app;
}

describe("Wave-O B1 — production handover construction injects the one activity oracle", () => {
  beforeEach(() => {
    constructed.length = 0;
    handover.mockClear();
  });

  it("POST /api/seat/handover/:seatRef constructs the service WITH the context's seatActivityService as activityOracle", async () => {
    const sentinel = { declareOccupantSwap: vi.fn() };
    const app = makeApp(sentinel);
    const res = await app.request("/api/seat/handover/dev-impl%40seat-rig", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "context-wall", source: "fresh" }),
    });
    expect(res.status).toBe(200);
    expect(constructed).toHaveLength(1);
    // The R2 discriminator, preserved: candidate captured `undefined` here.
    expect(must(constructed[0])["activityOracle"]).toBe(sentinel);
  });

  it("workspaces-y6h49: POST /api/seat/handover/:seatRef hands the service the context's process lister, and no remote-pane rule on tmux", async () => {
    const app = makeApp({ declareOccupantSwap: vi.fn() });
    const res = await app.request("/api/seat/handover/dev-impl%40seat-rig", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "context-wall", source: "fresh" }),
    });
    expect(res.status).toBe(200);
    expect(constructed).toHaveLength(1);
    expect(must(constructed[0])["listProcesses"]).toBe(sentinelLister);
    expect(must(constructed[0])).not.toHaveProperty("localPane");
  });

  it("workspaces-y6h49: on an hc host the handover service is told which successor panes are on this machine", async () => {
    const app = makeApp({ declareOccupantSwap: vi.fn() }, undefined, { hostKind: "hc" });
    const res = await app.request("/api/seat/handover/dev-impl%40seat-rig", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "context-wall", source: "fresh" }),
    });
    expect(res.status).toBe(200);
    expect(must(constructed[0])["localPane"]).toBe(hcTerminalIsLocal);
    expect(hcTerminalIsLocal("t7")).toBe(true);
    expect(hcTerminalIsLocal("stu/t7")).toBe(false);
  });

  // workspaces-o9o.50 (verify-qa, attempt 2): the handover route gives the service the git worktree shim's file port.
  it("POST /api/seat/handover/:seatRef constructs the service WITH the node shim-files adapter", async () => {
    const res = await makeApp({ declareOccupantSwap: vi.fn() }).request("/api/seat/handover/dev-impl%40seat-rig", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "context-wall", source: "fresh" }),
    });
    expect(res.status).toBe(200);
    expect(constructed).toHaveLength(1);
    expect(must(constructed[0])["shimFiles"]).toBe(nodeShimFiles);
  });

  // P16 finding A1 (graduated): the same construction receives the daemon's occupant invalidator (server.ts sets it in the
  // context from deps.occupantInvalidator, which startup.test.ts pins), so a committed handover invalidates the retiring occupant.
  it("POST /api/seat/handover/:seatRef constructs the service WITH the context's occupantInvalidator", async () => {
    const invalidator = { invalidateRetiringOccupant: vi.fn() };
    const res = await makeApp({ declareOccupantSwap: vi.fn() }, invalidator).request("/api/seat/handover/dev-impl%40seat-rig", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "context-wall", source: "fresh" }),
    });
    expect(res.status).toBe(200);
    expect(constructed).toHaveLength(1);
    expect(must(constructed[0])["occupantInvalidator"]).toBe(invalidator);
  });

  // OF-124 N3: a seat folder the person can fix is a conflict they can act on, not a server error.
  it("a handover refused for the seat's folder answers 409 with its own code; any other create failure stays 500", async () => {
    const post = (app: ReturnType<typeof makeApp>) => app.request("/api/seat/handover/dev-impl%40seat-rig", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "context-wall", source: "fresh" }),
    });
    const app = makeApp({ declareOccupantSwap: vi.fn() });
    handover.mockResolvedValueOnce({ ok: false, code: "seat_cwd_unusable", message: "m", guidance: "g" });
    const folder = await post(app);
    expect(folder.status).toBe(409);
    expect(await folder.json()).toMatchObject({ code: "seat_cwd_unusable" });
    // Likewise a seat whose own Claude home is gone: the person creates it or clears the seat's choice.
    handover.mockResolvedValueOnce({ ok: false, code: "claude_config_dir_missing", message: "m", guidance: "g" });
    const home = await post(app);
    expect(home.status).toBe(409);
    expect(await home.json()).toMatchObject({ code: "claude_config_dir_missing" });
    handover.mockResolvedValueOnce({ ok: false, code: "successor_create_failed", message: "m", guidance: "g" });
    expect((await post(app)).status).toBe(500);
  });
});

// P16 finding A1, the other seat-route construction: the SeatLifecycleService every lifecycle route builds (routes/seat.ts
// seatLifecycleService) receives the same context occupantInvalidator, so a fresh launch or restart invalidates the retiring occupant.
describe("P16 A1 — the lifecycle-route construction injects the occupant invalidator", () => {
  it("seatLifecycleService(c) passes the context's occupantInvalidator to SeatLifecycleService", () => {
    const db = createFullTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const invalidator = { invalidateRetiringOccupant: vi.fn() };
    const writer = new InMemorySeats();
    const seatLifecycleStore = unavailableSeatPersistence().seatLifecycleStoreFor({ rigRepo, eventBus, seatWriter: writer, sessionRecords: UNAVAILABLE_SESSION_RECORDS });
    const context: Record<string, unknown> = {
      daemonStartedAt: new Date("2020-01-01T00:00:00.000Z"),
      startupReadPorts: { startupRecords: new MemorySeatStartupRecords(), rigNames: memoryStartupRigNames }, seatInventory: refusingSeatInventory(), seatLifecycleStore, tmuxAdapter: {}, occupantInvalidator: invalidator,
    };
    const service = seatLifecycleService({ get: (key: never) => context[key] });
    expect(Reflect.get(service, "occupantInvalidator"), "SeatLifecycleService keeps it as occupantInvalidator").toBe(invalidator);
    db.close();
  });

  it("workspaces-pocg.10.5.6: seatLifecycleService(c) hands the context's seat writer on", () => {
    const db = createFullTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const writer = new InMemorySeats();
    const seatLifecycleStore = unavailableSeatPersistence().seatLifecycleStoreFor({ rigRepo, eventBus, seatWriter: writer, sessionRecords: UNAVAILABLE_SESSION_RECORDS });
    const context: Record<string, unknown> = {
      daemonStartedAt: new Date("2020-01-01T00:00:00.000Z"),
      startupReadPorts: { startupRecords: new MemorySeatStartupRecords(), rigNames: memoryStartupRigNames }, seatInventory: refusingSeatInventory(), seatLifecycleStore, tmuxAdapter: {},
    };
    const service = seatLifecycleService({ get: (key: never) => context[key] });
    expect(Reflect.get(service, "seatWriter")).toBe(writer);
    db.close();
  });

  it("kox5 F1 re-review: seatLifecycleService(c) hands an in-place restart the socket-files adapter's cause record io", () => {
    const db = createFullTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const seatLifecycleStore = unavailableSeatPersistence().seatLifecycleStoreFor({ rigRepo, eventBus, seatWriter: new InMemorySeats(), sessionRecords: UNAVAILABLE_SESSION_RECORDS });
    const context: Record<string, unknown> = {
      daemonStartedAt: new Date("2020-01-01T00:00:00.000Z"),
      startupReadPorts: { startupRecords: new MemorySeatStartupRecords(), rigNames: memoryStartupRigNames }, seatInventory: refusingSeatInventory(), seatLifecycleStore, tmuxAdapter: {},
    };
    const service = seatLifecycleService({ get: (key: never) => context[key] });
    expect(Reflect.get(service, "inPlaceRestartIo")).toBe(codexSocketRestartCauseIo);
    db.close();
  });
});

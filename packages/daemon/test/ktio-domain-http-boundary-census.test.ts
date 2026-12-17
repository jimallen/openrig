import { clockFrom } from "./helpers/clock-from.js";
import { clockReading } from "./helpers/clock-reading.js";
// workspaces-ktio: domain-wide hexagonal boundary rule forbidding hono imports and Response/Request construction
// anywhere under packages/daemon/src/domain (baseline 0), AST census of every Hono route sub-app under
// packages/daemon/src/routes, and route parity pins for DeliveryGuardError (409) and UnreadableRowError (422)
// across app-mounted and bare Hono sub-apps.
//
// Threat (from bead workspaces-ktio): in scope ordinary domain code that imports hono or builds a Response or Request
// (including through globalThis, an alias or element access); out of scope deliberate obfuscation (eval, dynamic import
// strings, code generation).
import { systemClock } from "../src/adapters/system-clock.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { Hono, type Context } from "hono";
import type { BlankEnv } from "hono/types";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeliveryGuardError } from "../src/domain/seat-delivery-guard.js";
import { UnreadableRowError } from "../src/domain/unreadable-row.js";
import { jsonBodyErrorHandler } from "../src/middleware/json-body-error.js";
import { activityRoutes } from "../src/routes/activity.js";
import { attentionRoutes } from "../src/routes/attention.js";
import { bundleRoutes } from "../src/routes/bundles.js";
import { compactionRoutes } from "../src/routes/compaction.js";
import { crashCartRoutes } from "../src/routes/crash-cart.js";
import { downRoutes } from "../src/routes/down.js";
import { gatewayRoutes } from "../src/routes/gateway.js";
import { messageRoutes } from "../src/routes/messages.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import { missionsRoutes } from "../src/routes/missions.js";
import { queueRoutes } from "../src/routes/queue.js";
import { restoreCheckRoutes } from "../src/routes/restore-check.js";
import { reviewRoutes } from "../src/routes/review.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { rigModeRoutes } from "../src/routes/rig-mode.js";
import { rigsRoutes } from "../src/routes/rigs.js";
import { seatRoutes } from "../src/routes/seat.js";
import { nodesRoutes, sessionAdminRoutes, sessionsRoutes } from "../src/routes/sessions.js";
import { slicesRoutes } from "../src/routes/slices.js";
import { restoreRoutes, snapshotsRoutes } from "../src/routes/snapshots.js";
import { startupRoutes } from "../src/routes/startup.js";
import { transportRoutes } from "../src/routes/transport.js";
import { upRoutes } from "../src/routes/up.js";
import { viewsRoutes } from "../src/routes/views.js";
import { watchdogRoutes } from "../src/routes/watchdog.js";
import { workflowRoutes } from "../src/routes/workflow.js";
import { composeSeatDeliveryGuard } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { SeatStatusService } from "../src/domain/seat-status-service.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { ClaudeCompactionEnforcer } from "../src/domain/claude-compaction-enforcer.js";
import { nodeCompactionEnforcerFiles } from "../src/adapters/node-compaction-enforcer-files.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { InboxHandler } from "../src/domain/inbox-handler.js";
import { SqliteInboxEntries } from "../src/adapters/sqlite-inbox-entries.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { SqliteWorkflowStepTrails } from "../src/adapters/sqlite-workflow-step-trails.js";
import { WorkflowSpecCache } from "../src/domain/workflow/workflow-spec-cache.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";
import { RigModeStore } from "../src/domain/rig-mode/rig-mode-store.js";
import { SqliteRigModeBindingStore } from "../src/adapters/sqlite-rig-mode-binding-store.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { SqliteWatchdogHistory } from "../src/adapters/sqlite-watchdog-history.js";
import { MissionControlReadLayer } from "../src/domain/mission-control/mission-control-read-layer.js";
import { MissionControlFleetCliCapability } from "../src/domain/mission-control/mission-control-fleet-cli-capability.js";
import { composeViewProjector } from "../src/adapters/sqlite-custom-views.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { StreamStore } from "../src/domain/stream-store.js";
import { SqliteStreamItems } from "../src/adapters/sqlite-stream-items.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { nodeSliceIndexerFiles } from "../src/adapters/node-slice-indexer-files.js";
import { SliceDetailProjector } from "../src/domain/slices/slice-detail-projector.js";
import { SqliteSliceDetailRigs } from "../src/adapters/sqlite-slice-detail-rigs.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { SqliteMissionControlAuditSearch } from "../src/adapters/sqlite-mission-control-audit-search.js";
import { SqliteReviewRecords } from "../src/adapters/sqlite-review-records.js";
import { ReviewGatherer } from "../src/domain/review/gather.js";
import { nodeReviewFiles } from "../src/adapters/node-review-files.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { GatewaySubsystem } from "../src/domain/gateway/gateway-subsystem.js";
import { nodeDispatchBufferFiles } from "../src/adapters/node-dispatch-buffer-files.js";
import { logicalId } from "../src/domain/logical-id.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { fixedHostEnvironment, testHostRegistryPath } from "./helpers/host-environment.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import {
  compareToBaseline,
  describeComparison,
  scanDomain,
  violationKey,
  violationsInSource,
} from "./helpers/fork-hexagonal-boundary.js";
import { instantOf } from "../src/domain/time-values.js";

const ROUTES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/routes");
const CUSTOM_ON_ERROR_ROUTE_FILES = ["health-diagnosis.ts", "proof.ts", "scopes.ts"] as const;

interface RouteAppScan {
  readonly bareNewHonoLines: readonly number[];
  readonly createRouteAppLines: readonly number[];
  readonly customOnErrorLines: readonly number[];
}

function scanRouteFileAst(filePath: string, source: string): RouteAppScan {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const bareNewHonoLines: number[] = [];
  const createRouteAppLines: number[] = [];
  const customOnErrorLines: number[] = [];
  const lineOf = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;

  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node)) {
      const expr = node.expression;
      const isHono = (ts.isIdentifier(expr) && expr.text === "Hono")
        || (ts.isPropertyAccessExpression(expr) && expr.name.text === "Hono");
      if (isHono) bareNewHonoLines.push(lineOf(node.getStart(sf)));
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (ts.isIdentifier(expr) && expr.text === "createRouteApp") {
        createRouteAppLines.push(lineOf(node.getStart(sf)));
      } else if (ts.isPropertyAccessExpression(expr) && expr.name.text === "onError") {
        customOnErrorLines.push(lineOf(node.getStart(sf)));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { bareNewHonoLines, createRouteAppLines, customOnErrorLines };
}

describe("workspaces-ktio: domain-wide hono and Response/Request boundary rule", () => {
  it.each([
    ['import { Hono } from "hono";', "value"],
    ['import type { Context } from "hono";', "type"],
    ['import { HTTPException } from "hono/http-exception";', "value"],
    ['import type { MiddlewareHandler } from "hono/types";', "type"],
    ['import { serve } from "@hono/node-server";', "value"],
    ['export { Hono } from "hono";', "value"],
    ['const h = import("hono/streaming");', "value"],
    ['const r = require("hono");', "value"],
    ['type C = import("hono").Context;', "type"],
  ] as const)("forbids hono import form %s as %s violation", (source, kind) => {
    const { violations } = violationsInSource("src/domain/any-module.ts", source);
    expect(violations.map(violationKey)).toEqual([`src/domain/any-module.ts hono ${kind}`]);
    const message = describeComparison(compareToBaseline(violations, []));
    expect(message).toContain("imports hono");
  });

  it("does not flag unrelated package names, strings, or comments mentioning hono", () => {
    const clean = [
      "// hono is mentioned only in a comment",
      'export const phase = "hono_enter";',
      'import { helper } from "./honorable.js";',
      "export const x = helper;",
    ].join("\n");
    expect(violationsInSource("src/domain/clean.ts", clean).violations).toEqual([]);
  });

  it.each([
    ['export const r = new Response("ok");', "global:Response"],
    ["export const r = Response.json({ ok: true }, { status: 409 });", "global:Response"],
    ["export const r = Response.error();", "global:Response"],
    ['export const r = Response.redirect("https://example.test");', "global:Response"],
    ['export const q = new Request("https://example.test");', "global:Request"],
    // X1: globalThis / window / self / global property access
    ["export const r = globalThis.Response.json({ ok: false }, { status: 409 });", "global:Response"],
    ['export const r = new globalThis.Response("x");', "global:Response"],
    ['export const q = new window.Request("https://example.test");', "global:Request"],
    ["export const r = self.Response.error();", "global:Response"],
    // X2: local alias / destructuring / global receiver alias
    ["export function f() { const R = Response; return R.json({ ok: false }); }", "global:Response"],
    ["export function f() { const { Response: Res } = globalThis; return Res.json({}); }", "global:Response"],
    ["export function f() { const g = globalThis; return g.Response.json({}); }", "global:Response"],
    ['export function f() { const Req = Request; return new Req("https://example.test"); }', "global:Request"],
    // X3: element access
    ['export const r = globalThis["Response"]["json"]({ ok: false });', "global:Response"],
    ['export const r = Response["json"]({ ok: false });', "global:Response"],
    ['export const q = new (globalThis["Request"])("https://example.test");', "global:Request"],
    ['export const r = globalThis[`Response`].error();', "global:Response"],
    // Lossless prefilter pins (workspaces-9bd48): identity escape and CR line continuation
    ['export const r = globalThis["R' + String.fromCharCode(92) + 'esponse"].json({});', "global:Response"],
    ['export const q = globalThis["R' + String.fromCharCode(92) + '\request"];', "global:Request"],
  ] as const)("forbids HTTP message construction (direct, globalThis, alias, element access): %s", (source, target) => {
    const { violations } = violationsInSource("src/domain/any-module.ts", source);
    expect(violations.map(violationKey)).toEqual([`src/domain/any-module.ts ${target} value`]);
    const message = describeComparison(compareToBaseline(violations, []));
    expect(message).toContain("constructs");
    expect(message).toContain(target === "global:Response" ? "Response" : "Request");
  });

  it("allows type-only Response/Request references, strings, comments, property names, and locally shadowed constructors", () => {
    const clean = [
      '// new Response("comment"), globalThis.Response.json({}), globalThis["Response"]["json"]({})',
      "export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;",
      'export interface Transport { send(req: Request): Promise<Response>; }',
      'export function readBody(res: Pick<Response, "body">): unknown { return res.body; }',
      'export const literal = "new Response() new Request() Response.json() globalThis.Response";',
      "export const obj = { Response: 1, Request: 2 };",
      "export function propAccess(x: { Response: number; Request: number }) { return x.Response + x.Request; }",
      "export function localShadow() { class Response {} class Request {} return [new Response(), new Request()]; }",
    ].join("\n");
    expect(violationsInSource("src/domain/clean-http-types.ts", clean).violations).toEqual([]);
  });

  it("DeliveryGuardError and UnreadableRowError are pure domain errors without getResponse()", () => {
    const dg = new DeliveryGuardError("guard_busy", "busy");
    const ur = new UnreadableRowError("queue_items", "q1", ["tags"]);
    expect("getResponse" in dg).toBe(false);
    expect("getResponse" in ur).toBe(false);
  });

  it("the real src/domain tree has zero hexagonal boundary violations (hono and Response/Request included)", () => {
    const scan = scanDomain();
    expect(scan.violations).toEqual([]);
  });
});

describe("workspaces-ktio: AST census of all Hono route sub-apps under packages/daemon/src/routes", () => {
  it("positive control: detects bare new Hono() while allowing createRouteApp(), strings, and comments", () => {
    const bad = scanRouteFileAst("synthetic.ts", 'import { Hono } from "hono";\nexport const r = new Hono();\n');
    expect(bad.bareNewHonoLines).toEqual([2]);

    const clean = scanRouteFileAst(
      "synthetic-clean.ts",
      '// new Hono()\nexport const label = "new Hono()";\nexport const r = createRouteApp();\n',
    );
    expect(clean.bareNewHonoLines).toEqual([]);
    expect(clean.createRouteAppLines).toEqual([3]);
  });

  it("every route sub-app outside the 3 explicit custom-onError files uses createRouteApp() (0 bare new Hono())", () => {
    const files = fs.readdirSync(ROUTES_DIR).filter((f) => f.endsWith(".ts")).sort();
    expect(files.length).toBeGreaterThanOrEqual(80);

    const customSet: Set<string> = new Set(CUSTOM_ON_ERROR_ROUTE_FILES);
    const unexpectedBareNewHono: string[] = [];
    const missingCustomOnError: string[] = [];
    let createRouteAppCount = 0;
    let customNewHonoCount = 0;

    for (const file of files) {
      const fullPath = path.join(ROUTES_DIR, file);
      const scan = scanRouteFileAst(fullPath, fs.readFileSync(fullPath, "utf8"));
      createRouteAppCount += scan.createRouteAppLines.length;
      if (customSet.has(file)) {
        customNewHonoCount += scan.bareNewHonoLines.length;
        if (scan.customOnErrorLines.length === 0) missingCustomOnError.push(file);
      } else if (scan.bareNewHonoLines.length > 0) {
        unexpectedBareNewHono.push(`${file}:${scan.bareNewHonoLines.join(",")}`);
      }
    }

    expect(unexpectedBareNewHono).toEqual([]);
    expect(missingCustomOnError).toEqual([]);
    expect(customNewHonoCount).toBe(CUSTOM_ON_ERROR_ROUTE_FILES.length);
    expect(createRouteAppCount).toBeGreaterThanOrEqual(68);
  });
});

describe("workspaces-ktio: DeliveryGuardError (409) and UnreadableRowError (422) parity across bare and app-mounted routes", () => {
  const DG = () => new DeliveryGuardError("typing_guard_enabled", "Automatic input is paused for this seat.");
  const UR = (table: string, rowId: string, cols: readonly string[]) => new UnreadableRowError(table, rowId, cols);
  const databases: Database.Database[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const db of databases.splice(0)) db.close();
  });

  const EXPECTED_DG_BODY = JSON.stringify({
    ok: false,
    code: "typing_guard_enabled",
    error: "Automatic input is paused for this seat.",
  });
  const expectedUrBody = (table: string, rowId: string, columns: readonly string[]) => {
    const err = UR(table, rowId, columns);
    return JSON.stringify({ error: err.message, code: err.code, table: err.table, rowId: err.rowId, columns: err.columns });
  };

  function makeServices() {
    const db = createFullTestDb();
    databases.push(db);
    const h = createTestApp(db);
    const deliveryGuard = composeSeatDeliveryGuard(db, () => null, () => null, () => true);
    h.tmuxAdapter.deliveryGuard = deliveryGuard;
    const seatStatusService = new SeatStatusService({
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      launchObservations: new SqliteAppliedLaunchObservations(db),
      eventLog: new SqliteRigEventLog(db),
      rigRepo: h.rigRepo,
      inventory: inventoryOver(db),
    });
    const sessionTransport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,
      seatHistory: testSeatHistory(db),
      seatInventoryFacts: testSeatInventoryFacts(db),
      seatWriter: new SqliteSeatWriter(db, h.sessionRegistry),
      outboxPorts: testOutboxPorts(db),
      host: fixedHostEnvironment(),
      rigRepo: h.rigRepo,
      sessionRecords: h.sessionRecords,
      tmuxAdapter: h.tmuxAdapter,
    });
    const settingsStore = new SettingsStore(
      { path: "/dev/null", read: () => ({ ok: false, problem: "missing", message: "missing" }), exists: () => false, write: () => { return; }, remove: () => { return; } },
      "/tmp/ktio-boundary-test",
      {},
      { warn: () => { return; } },
    );
    const compactionEnforcer = new ClaudeCompactionEnforcer(settingsStore, sessionTransport, fixedHostEnvironment(), { monotonicClock: { nowMs: () => Date.now() }, clock: systemClock,
      files: nodeCompactionEnforcerFiles,
      openrigHome: "/tmp/ktio-boundary-test",
    });
    const startupReadPorts = testSeatStartupPorts(db).startupStore;
    const inboxHandler = new InboxHandler(new SqliteInboxEntries(db, h.eventBus, h.queueRepo), systemClock);
    const workflowRuntime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()),
      ...workflowStores(db),
      hostRegistryPath: testHostRegistryPath,
      credentialFiles: NO_CREDENTIAL_FILES,
      exceptionDial: { hostDefault: () => null, humanFallbackSeat: "human@host" },
      db,
      inventory: inventoryOver(db),
      workflowSpecs: new SqliteWorkflowSpecs(db),
      eventBus: h.eventBus,
      queueRepo: h.queueRepo,
    });
    const rigModeStore = new RigModeStore(new SqliteRigModeBindingStore(db), systemClock);
    const watchdogJobsRepo = new SqliteWatchdogJobs(db, systemClock);
    const watchdogHistoryLog = new SqliteWatchdogHistory(db);
    const queuePorts = sqliteQueuePorts(db);
    const viewProjector = composeViewProjector(db, queuePorts.transitions, queuePorts.items, { clock: systemClock });
    const streamStore = new StreamStore(new SqliteStreamItems(db, h.eventBus, nodeMonotonicClock), h.eventBus);
    const missionControlReadLayer = new MissionControlReadLayer({ clock: clockReading(() => new Date()),
      queueRepo: h.queueRepo,
      viewProjector,
      streamStore,
      fleetCliCapability: new MissionControlFleetCliCapability({ clock: clockReading(() => new Date()),
        queueItems: queuePorts.items,
        eventBus: h.eventBus,
        rigRepo: h.rigRepo,
      }),
    });
    const seatActivityService = new SeatActivityService({
      tmux: { readPaneLastActivity: () => Promise.resolve(null) },
      defaultWindowSeconds: 3,
      clock: { now: () => instantOf(new Date("2026-07-08T00:00:00Z")) },
      eventBus: h.eventBus,
    });
    const sliceIndexer = new SliceIndexer({
      files: nodeSliceIndexerFiles,
      queueItems: new SqliteQueueItems(db),
      slicesRoot: "/nonexistent",
      additionalSliceRoots: [],
      dogfoodEvidenceRoot: null,
      clock: nodeMonotonicClock,
    });
    const sliceDetailProjector = new SliceDetailProjector({
      reviewFiles: nodeReviewFiles,
      rigs: new SqliteSliceDetailRigs(db),
      items: queuePorts.items,
      transitions: queuePorts.transitions,
      workflowInstances: new SqliteWorkflowInstances(db),
      workflowStepTrails: new SqliteWorkflowStepTrails(db),
      actionQuestions: new SqliteMissionControlAuditSearch(db),
      indexer: sliceIndexer,
      workflowSpecCache: new WorkflowSpecCache(new SqliteWorkflowSpecs(db), nodeLifecycleFiles, clockFrom(() => new Date())),
    });
    const reviewGatherer = new ReviewGatherer({
      files: nodeReviewFiles,
      queueTransitions: new SqliteQueueTransitions(db),
      queueItems: new SqliteQueueItems(db),
      repository: createNodeWorkspaceRepository(),
      records: new SqliteReviewRecords(db),
      actionQuestions: new SqliteMissionControlAuditSearch(db),
      indexer: sliceIndexer,
      gitRepoPath: null,
      clock: { now: () => instantOf(new Date("2026-07-08T00:00:00Z")) },
    });
    const gatewaySubsystem = new GatewaySubsystem({ clock: clockReading(() => new Date()),
      bufferFiles: nodeDispatchBufferFiles,
      home: "/tmp/ktio-boundary-test",
      wire: () => { throw new Error("unwired in ktio boundary test"); },
    });
    return {
      ...h,
      deliveryGuard,
      seatStatusService,
      sessionTransport,
      compactionEnforcer,
      startupReadPorts,
      inboxHandler,
      workflowRuntime,
      rigModeStore,
      watchdogJobsRepo,
      watchdogHistoryLog,
      viewProjector,
      missionControlReadLayer,
      missionControlDestinations: h.appDependencies.missionControlDestinations,
      seatActivityService,
      sliceIndexer,
      sliceDetailProjector,
      reviewGatherer,
      gatewaySubsystem,
    };
  }

  function mountSub(mount: string, sub: Hono, configure: (c: Pick<Context<BlankEnv, "*">, "set">) => void, withErrorHandler = false): Hono {
    const app = new Hono();
    if (withErrorHandler) app.onError(jsonBodyErrorHandler);
    app.use("*", async (c, next) => {
      c.header("x-earlier", "kept");
      configure(c);
      await next();
    });
    app.route(mount, sub);
    return app;
  }

  async function snapshot(res: Response) {
    return {
      status: res.status,
      headers: Object.fromEntries([...res.headers.entries()].sort(([a], [b]) => a.localeCompare(b))),
      body: await res.text(),
    };
  }

  it("jsonBodyErrorHandler answers exact 409 and 422 preserving earlier middleware headers", async () => {
    const app = new Hono();
    app.onError(jsonBodyErrorHandler);
    app.use("*", async (c, next) => { c.header("x-earlier", "kept"); await next(); });
    app.get("/dg", () => { throw DG(); });
    app.get("/ur", () => { throw UR("queue_items", "q-1", ["tags"]); });

    expect(await snapshot(await app.request("/dg"))).toEqual({
      status: 409,
      headers: { "content-type": "application/json", "x-earlier": "kept" },
      body: EXPECTED_DG_BODY,
    });
    expect(await snapshot(await app.request("/ur"))).toEqual({
      status: 422,
      headers: { "content-type": "application/json", "x-earlier": "kept" },
      body: expectedUrBody("queue_items", "q-1", ["tags"]),
    });
  });

  it("bare and app-mounted DeliveryGuardError routes answer exact 409 (including startupRoutes, messageRoutes, bundleRoutes)", async () => {
    for (const withHandler of [false, true]) {
      const s1 = makeServices();
      vi.spyOn(s1.teardownOrchestrator, "teardown").mockImplementation(() => Promise.reject(DG()));
      const down = mountSub("/", downRoutes, (c) => {
        c.set("teardownOrchestrator", s1.teardownOrchestrator);
      }, withHandler);
      expect(await snapshot(await down.request("/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rigId: "rig-1", delete: true, force: true }),
      }))).toEqual({
        status: 409,
        headers: { "content-type": "application/json", "x-earlier": "kept" },
        body: EXPECTED_DG_BODY,
      });

      const s2 = makeServices();
      const rig = s2.rigRepo.createRig("r");
      s2.rigRepo.addNode(rig.id, logicalId("dev"), { role: "worker", runtime: "claude-code" });
      vi.spyOn(s2.deliveryGuard, "lifecycle").mockImplementation(() => Promise.reject(DG()));
      const rigs = mountSub("/api/rigs", rigsRoutes, (c) => {
        c.set("rigRepo", s2.rigRepo);
        c.set("sessionRegistry", s2.sessionRegistry);
        c.set("rigRecords", s2.appDependencies.rigRecords);
        c.set("tmuxAdapter", s2.tmuxAdapter);
      }, withHandler);
      expect(await snapshot(await rigs.request(`/api/rigs/${rig.id}`, { method: "DELETE" }))).toEqual({
        status: 409,
        headers: { "content-type": "application/json", "x-earlier": "kept" },
        body: EXPECTED_DG_BODY,
      });
    }

    const sSeat = makeServices();
    vi.spyOn(sSeat.seatStatusService, "getStatus").mockImplementation(() => { throw DG(); });

    const sUp = makeServices();
    const upRig = sUp.rigRepo.createRig("my-rig");
    vi.spyOn(sUp.bootstrapOrchestrator, "tryAcquire").mockReturnValue(true);
    vi.spyOn(sUp.bootstrapOrchestrator, "release").mockImplementation(() => { return; });
    vi.spyOn(sUp.upRouter, "route").mockReturnValue({ sourceKind: "rig_name", sourceRef: "my-rig" });
    vi.spyOn(sUp.rigRepo, "getRig").mockImplementation(() => { throw DG(); });

    const sRestore = makeServices();
    vi.spyOn(sRestore.snapshotRepo, "getSnapshot").mockImplementation(() => { throw DG(); });
    vi.spyOn(sRestore.restoreOrchestrator, "restore").mockImplementation(() => Promise.reject(DG()));

    const sSessionAdmin = makeServices();
    vi.spyOn(sSessionAdmin.sessionReconciler, "reconcileSession").mockImplementation(() => Promise.reject(DG()));

    const sCompaction = makeServices();
    vi.spyOn(sCompaction.compactionEnforcer, "getPreparationState").mockImplementation(() => { throw DG(); });

    const sTransport = makeServices();
    vi.spyOn(sTransport.sessionTransport, "resolveSessions").mockImplementation(() => { throw DG(); });

    const sStartup = makeServices();
    sStartup.tmuxAdapter.startServer = () => Promise.reject(DG());

    const sMessages = makeServices();
    vi.spyOn(sMessages.sessionTransport, "resolveSessions").mockImplementation(() => { throw DG(); });

    const sBundles = makeServices();
    vi.spyOn(sBundles.bootstrapOrchestrator, "tryAcquire").mockImplementation(() => { throw DG(); });

    const bareChecks: [string, Response | Promise<Response>][] = [
      ["seatRoutes", mountSub("/api/seat", seatRoutes, (c) => {
        c.set("seatStatusService", sSeat.seatStatusService);
      }).request("/api/seat/status/dev@r")],
      ["upRoutes", mountSub("/api/up", upRoutes, (c) => {
        c.set("seatInventory", sUp.seatInventory);
        c.set("startupReadPorts", sUp.startupReadPorts);
        c.set("bootstrapOrchestrator", sUp.bootstrapOrchestrator);
        c.set("upRouter", sUp.upRouter);
        c.set("rigRepo", sUp.rigRepo);
      }).request("/api/up", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rigId: upRig.id, sourceRef: "my-rig" }) })],
      ["restoreRoutes", mountSub("/api/restore", restoreRoutes, (c) => {
        c.set("snapshotRepo", sRestore.snapshotRepo);
        c.set("restoreOrchestrator", sRestore.restoreOrchestrator);
      }).request("/api/restore/rig-1", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) })],
      ["sessionAdminRoutes", mountSub("/api/sessions", sessionAdminRoutes, (c) => {
        c.set("sessionReconciler", sSessionAdmin.sessionReconciler);
        c.set("podInstantiator", sSessionAdmin.podInstantiator);
      }).request("/api/sessions/dev@r/reconcile", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) })],
      ["compactionRoutes", mountSub("/api/compaction", compactionRoutes(), (c) => {
        c.set("compactionEnforcer", sCompaction.compactionEnforcer);
      }).request("/api/compaction/state?session=dev@r")],
      ["transportRoutes", mountSub("/api/transport", transportRoutes(), (c) => {
        c.set("sessionTransport", sTransport.sessionTransport);
      }).request("/api/transport/send", { method: "POST", headers: { "content-type": "application/json", "x-openrig-session": "dev@r" }, body: JSON.stringify({ session: "dev@r", text: "hi" }) })],
      ["startupRoutes", mountSub("/api/startup", startupRoutes, (c) => {
        c.set("startupReadPorts", sStartup.startupReadPorts);
        c.set("tmuxAdapter", sStartup.tmuxAdapter);
      }).request("/api/startup/terminal", { method: "POST" })],
      ["messageRoutes", mountSub("/api/messages", messageRoutes(), (c) => {
        c.set("sessionTransport", sMessages.sessionTransport);
      }).request("/api/messages/takes?seat=dev@r")],
      ["bundleRoutes", mountSub("/api/bundles", bundleRoutes, (c) => {
        c.set("bootstrapOrchestrator", sBundles.bootstrapOrchestrator);
      }).request("/api/bundles/install", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bundlePath: "/tmp/x.tgz", plan: true }) })],
    ];
    for (const [name, req] of bareChecks) {
      expect(await snapshot(await req), name).toEqual({
        status: 409,
        headers: { "content-type": "application/json", "x-earlier": "kept" },
        body: EXPECTED_DG_BODY,
      });
    }
  });

  it("bare and app-mounted UnreadableRowError routes answer exact 422 (all 12 additional sub-apps included)", async () => {
    for (const withHandler of [false, true]) {
      const sQ = makeServices();
      vi.spyOn(sQ.queueRepo, "getById").mockImplementation(() => { throw UR("queue_items", "q-bad", ["tags"]); });
      vi.spyOn(sQ.queueRepo, "claim").mockImplementation(() => { throw UR("queue_items", "q-bad", ["tags"]); });
      vi.spyOn(sQ.inboxHandler, "absorb").mockImplementation(() => Promise.reject(UR("inbox_entries", "in-bad", ["tags"])));
      const queue = mountSub("/api/queue", queueRoutes(), (c) => {
        c.set("queueRepo", sQ.queueRepo);
        c.set("inboxHandler", sQ.inboxHandler);
      }, withHandler);
      expect(await snapshot(await queue.request("/api/queue/q-bad"))).toEqual({
        status: 422,
        headers: { "content-type": "application/json", "x-earlier": "kept" },
        body: expectedUrBody("queue_items", "q-bad", ["tags"]),
      });
      expect(await snapshot(await queue.request("/api/queue/q-bad/claim", {
        method: "POST",
        headers: { "content-type": "application/json", "x-openrig-session": "dev@r" },
        body: JSON.stringify({ claimantSession: "dev@r" }),
      }))).toEqual({
        status: 422,
        headers: { "content-type": "application/json" },
        body: expectedUrBody("queue_items", "q-bad", ["tags"]),
      });
      expect(await snapshot(await queue.request("/api/queue/inbox/in-bad/absorb", {
        method: "POST",
        headers: { "content-type": "application/json", "x-openrig-session": "dev@r" },
        body: JSON.stringify({ destinationSession: "dev@r" }),
      }))).toEqual({
        status: 422,
        headers: { "content-type": "application/json" },
        body: expectedUrBody("inbox_entries", "in-bad", ["tags"]),
      });

      const sWf = makeServices();
      vi.spyOn(sWf.workflowRuntime.instanceStore, "getById").mockImplementation(() => { throw UR("workflow_instances", "wf-bad", ["current_frontier_json"]); });
      vi.spyOn(sWf.workflowRuntime, "recoverOperation").mockImplementation(() => { throw UR("workflow_instances", "wf-bad", ["lifecycle_binding_json"]); });
      vi.spyOn(sWf.workflowRuntime, "abort").mockImplementation(() => Promise.reject(UR("workflow_instances", "wf-bad", ["current_frontier_json"])));
      const wf = mountSub("/api/workflow", workflowRoutes(), (c) => {
        c.set("workflowRuntime", sWf.workflowRuntime);
      }, withHandler);
      expect(await snapshot(await wf.request("/api/workflow/wf-bad"))).toEqual({
        status: 422,
        headers: { "content-type": "application/json", "x-earlier": "kept" },
        body: expectedUrBody("workflow_instances", "wf-bad", ["current_frontier_json"]),
      });
      expect(await snapshot(await wf.request("/api/workflow/operations/op-1"))).toEqual({
        status: 422,
        headers: { "content-type": "application/json" },
        body: expectedUrBody("workflow_instances", "wf-bad", ["lifecycle_binding_json"]),
      });
      expect(await snapshot(await wf.request("/api/workflow/wf-bad/abort", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "stop", actorSession: "ops@r" }),
      }))).toEqual({
        status: 422,
        headers: { "content-type": "application/json" },
        body: expectedUrBody("workflow_instances", "wf-bad", ["current_frontier_json"]),
      });
    }

    const attentionSub = attentionRoutes();
    attentionSub.get("/__probe-ur", () => { throw UR("queue_items", "att-bad", ["tags"]); });

    const sRm = makeServices();
    vi.spyOn(sRm.rigModeStore, "listBindings").mockImplementation(() => { throw UR("rig_mode_bindings", "rm-bad", ["constraints_json"]); });

    const sWd = makeServices();
    vi.spyOn(sWd.watchdogJobsRepo, "getById").mockImplementation(() => { throw UR("watchdog_jobs", "wd-bad", ["spec_json"]); });
    vi.spyOn(sWd.watchdogHistoryLog, "listForJob").mockImplementation(() => { throw UR("watchdog_history", "wh-bad", ["evaluation_notes"]); });

    const sMc = makeServices();
    vi.spyOn(sMc.missionControlReadLayer, "getDefaultOperatorSession").mockImplementation(() => { throw UR("queue_items", "mc-bad", ["tags"]); });

    const sSn = makeServices();
    vi.spyOn(sSn.snapshotRepo, "getSnapshot").mockImplementation(() => { throw UR("snapshots", "sn-bad", ["topology_json"]); });

    const sSess = makeServices();
    const sessRig = sSess.rigRepo.createRig("sess-rig");
    vi.spyOn(sSess.sessionRecords, "sessionsOfRig").mockImplementation(() => { throw UR("sessions", "s-bad", ["metadata_json"]); });

    const sNodes = makeServices();
    vi.spyOn(sNodes.rigRepo, "getRig").mockImplementation(() => { throw UR("nodes", "n-bad", ["config_json"]); });

    const sViews = makeServices();
    vi.spyOn(sViews.viewProjector, "list").mockImplementation(() => { throw UR("custom_views", "v-bad", ["definition_json"]); });

    const sCc = makeServices();
    Object.defineProperty(sCc.snapshotRepo, "selectRestoreUsable", {
      get() { throw UR("snapshots", "cc-bad", ["topology_json"]); },
      configurable: true,
    });

    const sAct = makeServices();
    vi.spyOn(sAct.seatLookup.rigRefs, "findRigById").mockImplementation(() => { throw UR("rigs", "act-bad", ["spec_json"]); });

    const sMs = makeServices();
    vi.spyOn(sMs.sliceIndexer, "isReady").mockImplementation(() => { throw UR("workflow_instances", "ms-bad", ["current_frontier_json"]); });

    const sGw = makeServices();
    vi.spyOn(sGw.gatewaySubsystem, "connectorStatus").mockImplementation(() => { throw UR("queue_items", "gw-bad", ["tags"]); });

    const sRc = makeServices();
    Object.defineProperty(sRc.eventBus, "eventLog", {
      get() { throw UR("sessions", "rc-bad", ["metadata_json"]); },
      configurable: true,
    });

    const sRev = makeServices();
    vi.spyOn(sRev.reviewGatherer, "composeRig").mockImplementation(() => { throw UR("queue_items", "rev-bad", ["tags"]); });

    const sSl = makeServices();
    vi.spyOn(sSl.sliceIndexer, "isReady").mockImplementation(() => { throw UR("workflow_instances", "sl-bad", ["current_frontier_json"]); });

    const bareChecks: [string, Response | Promise<Response>, string][] = [
      ["rigModeRoutes", mountSub("/api/rig-mode", rigModeRoutes(), (c) => {
        c.set("rigModeStore", sRm.rigModeStore);
      }).request("/api/rig-mode/bindings"), expectedUrBody("rig_mode_bindings", "rm-bad", ["constraints_json"])],
      ["watchdogRoutes", mountSub("/api/watchdog", watchdogRoutes(), (c) => {
        c.set("watchdogJobsRepo", sWd.watchdogJobsRepo);
        c.set("watchdogHistoryLog", sWd.watchdogHistoryLog);
      }).request("/api/watchdog/wd-bad/status"), expectedUrBody("watchdog_jobs", "wd-bad", ["spec_json"])],
      ["missionControlRoutes", mountSub("/api/mission-control", missionControlRoutes(), (c) => {
        c.set("missionControlReadLayer", sMc.missionControlReadLayer);
        c.set("missionControlDestinations", sMc.missionControlDestinations);
      }).request("/api/mission-control/destinations"), expectedUrBody("queue_items", "mc-bad", ["tags"])],
      ["snapshotsRoutes", mountSub("/api/snapshots", snapshotsRoutes, (c) => {
        c.set("snapshotRepo", sSn.snapshotRepo);
      }).request("/api/snapshots/sn-bad"), expectedUrBody("snapshots", "sn-bad", ["topology_json"])],
      ["sessionsRoutes", mountSub("/api/sessions", sessionsRoutes, (c) => {
        c.set("sessionRecords", sSess.sessionRecords);
        c.set("rigRepo", sSess.rigRepo);
      }).request(`/api/sessions?rigId=${sessRig.id}`), expectedUrBody("sessions", "s-bad", ["metadata_json"])],
      ["nodesRoutes", mountSub("/api/nodes", nodesRoutes, (c) => {
        c.set("rigRepo", sNodes.rigRepo);
      }).request("/api/nodes?rigId=rig-1"), expectedUrBody("nodes", "n-bad", ["config_json"])],
      // All 12 additional bare Hono sub-apps flagged in workspaces-ktio review:
      ["viewsRoutes", mountSub("/api/views", viewsRoutes(), (c) => {
        c.set("viewProjector", sViews.viewProjector);
      }).request("/api/views/list"), expectedUrBody("custom_views", "v-bad", ["definition_json"])],
      ["crashCartRoutes", mountSub("/api/crash-cart", crashCartRoutes, (c) => {
        c.set("rigRepo", sCc.rigRepo);
        c.set("snapshotRepo", sCc.snapshotRepo);
        c.set("restoreOrchestrator", sCc.restoreOrchestrator);
      }).request("/api/crash-cart/restore-fleet", { method: "POST" }), expectedUrBody("snapshots", "cc-bad", ["topology_json"])],
      ["attentionRoutes", mountSub("/api/attention", attentionSub, () => { return; }).request("/api/attention/__probe-ur"), expectedUrBody("queue_items", "att-bad", ["tags"])],
      ["activityRoutes", mountSub("/api/activity", activityRoutes, (c) => {
        c.set("seatActivityService", sAct.seatActivityService);
        c.set("queueRepo", sAct.queueRepo);
        c.set("seatLookup", sAct.seatLookup);
      }).request("/api/activity/parked?rig=r"), expectedUrBody("rigs", "act-bad", ["spec_json"])],
      ["missionsRoutes", mountSub("/api/missions", missionsRoutes(), (c) => {
        c.set("sliceIndexer", sMs.sliceIndexer);
      }).request("/api/missions/m-1"), expectedUrBody("workflow_instances", "ms-bad", ["current_frontier_json"])],
      ["gatewayRoutes", mountSub("/api/gateway", gatewayRoutes({}), (c) => {
        c.set("gatewaySubsystem", sGw.gatewaySubsystem);
      }).request("/api/gateway/slack/status"), expectedUrBody("queue_items", "gw-bad", ["tags"])],
      ["restoreCheckRoutes", mountSub("/api/restore-check", restoreCheckRoutes, (c) => {
        c.set("rigRepo", sRc.rigRepo);
        c.set("queueRepo", sRc.queueRepo);
        c.set("snapshotRepo", sRc.snapshotRepo);
        c.set("eventBus", sRc.eventBus);
      }).request("/api/restore-check"), expectedUrBody("sessions", "rc-bad", ["metadata_json"])],
      ["reviewRoutes", mountSub("/api/review", reviewRoutes(undefined, nodeMonotonicClock), (c) => {
        c.set("reviewGatherer", sRev.reviewGatherer);
      }).request("/api/review/rig"), expectedUrBody("queue_items", "rev-bad", ["tags"])],
      ["slicesRoutes", mountSub("/api/slices", slicesRoutes(), (c) => {
        c.set("sliceIndexer", sSl.sliceIndexer);
        c.set("sliceDetailProjector", sSl.sliceDetailProjector);
      }).request("/api/slices"), expectedUrBody("workflow_instances", "sl-bad", ["current_frontier_json"])],
    ];
    for (const [name, req, expectedBody] of bareChecks) {
      expect(await snapshot(await req), name).toEqual({
        status: 422,
        headers: { "content-type": "application/json", "x-earlier": "kept" },
        body: expectedBody,
      });
    }
  });
});

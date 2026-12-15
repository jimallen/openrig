// workspaces-ktio: domain-wide hexagonal boundary rule forbidding hono imports and Response/Request construction
// anywhere under packages/daemon/src/domain (baseline 0), AST census of every Hono route sub-app under
// packages/daemon/src/routes, and route parity pins for DeliveryGuardError (409) and UnreadableRowError (422)
// across app-mounted and bare Hono sub-apps.
//
// Threat (from bead workspaces-ktio): in scope ordinary domain code that imports hono or builds a Response or Request
// (including through globalThis, an alias or element access); out of scope deliberate obfuscation (eval, dynamic import
// strings, code generation).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import ts from "typescript";
import { describe, expect, it } from "vitest";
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
import {
  compareToBaseline,
  describeComparison,
  scanDomain,
  violationKey,
  violationsInSource,
} from "./helpers/fork-hexagonal-boundary.js";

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

  const EXPECTED_DG_BODY = JSON.stringify({
    ok: false,
    code: "typing_guard_enabled",
    error: "Automatic input is paused for this seat.",
  });
  const expectedUrBody = (table: string, rowId: string, columns: readonly string[]) => {
    const err = UR(table, rowId, columns);
    return JSON.stringify({ error: err.message, code: err.code, table: err.table, rowId: err.rowId, columns: err.columns });
  };

  function mountSub(mount: string, sub: Hono, inject: Record<string, unknown>, withErrorHandler = false): Hono {
    const app = new Hono();
    if (withErrorHandler) app.onError(jsonBodyErrorHandler);
    app.use("*", async (c, next) => {
      c.header("x-earlier", "kept");
      for (const [k, v] of Object.entries(inject)) Reflect.apply(c.set, c, [k, v]);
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
      const down = mountSub("/", downRoutes, {
        teardownOrchestrator: { teardown: () => Promise.reject(DG()) },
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

      const rigs = mountSub("/api/rigs", rigsRoutes, {
        rigRepo: { getRig: () => ({ rig: { id: "rig-1", name: "r" }, nodes: [{ id: "n-1" }], edges: [] }) },
        sessionRegistry: { getSessionsForRig: () => [] },
        rigRecords: { deleteRigRecord: () => {} },
        tmuxAdapter: { deliveryGuard: { lifecycle: () => Promise.reject(DG()) } },
      }, withHandler);
      expect(await snapshot(await rigs.request("/api/rigs/rig-1", { method: "DELETE" }))).toEqual({
        status: 409,
        headers: { "content-type": "application/json", "x-earlier": "kept" },
        body: EXPECTED_DG_BODY,
      });
    }

    const bareChecks: [string, Response | Promise<Response>][] = [
      ["seatRoutes", mountSub("/api/seat", seatRoutes, { seatStatusService: { getStatus: () => { throw DG(); } } }).request("/api/seat/status/dev@r")],
      ["upRoutes", mountSub("/api/up", upRoutes, {
        seatInventory: { getRigInventory: () => { throw DG(); } },
        startupReadPorts: { rehydrateSnapshotFacts: () => { throw DG(); } },
        bootstrapOrchestrator: { tryAcquire: () => true, release: () => {} },
        upRouter: { route: () => ({ sourceKind: "rig_name", rigName: "my-rig" }) },
        rigRepo: { findRigByIdText: () => ({ rig: { id: "rig-1", name: "my-rig" } }), findRigById: () => ({ rig: { id: "rig-1", name: "my-rig" }, archived: false }), getRig: () => { throw DG(); }, findRigsByName: () => [{ rig: { id: "rig-1", name: "my-rig" } }] },
      }).request("/api/up", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rigId: "rig-1", sourceRef: "my-rig" }) })],
      ["restoreRoutes", mountSub("/api/restore", restoreRoutes, {
        snapshotRepo: { getSnapshot: () => { throw DG(); } },
        restoreOrchestrator: { restore: () => Promise.reject(DG()) },
      }).request("/api/restore/rig-1", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) })],
      ["sessionAdminRoutes", mountSub("/api/sessions", sessionAdminRoutes, {
        sessionReconciler: { reconcileSession: () => Promise.reject(DG()) },
        podInstantiator: {},
      }).request("/api/sessions/dev@r/reconcile", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) })],
      ["compactionRoutes", mountSub("/api/compaction", compactionRoutes(), {
        compactionEnforcer: { getPreparationState: () => { throw DG(); } },
      }).request("/api/compaction/state?session=dev@r")],
      ["transportRoutes", mountSub("/api/transport", transportRoutes(), {
        sessionTransport: { resolveSessions: () => { throw DG(); } },
      }).request("/api/transport/send", { method: "POST", headers: { "content-type": "application/json", "x-openrig-session": "dev@r" }, body: JSON.stringify({ session: "dev@r", text: "hi" }) })],
      ["startupRoutes", mountSub("/api/startup", startupRoutes, {
        startupReadPorts: { operations: { exclusive: async (_k: string, fn: () => Promise<Response>) => ({ ran: true, value: await fn() }) } },
        tmuxAdapter: { startServer: () => Promise.reject(DG()) },
      }).request("/api/startup/terminal", { method: "POST" })],
      ["messageRoutes", mountSub("/api/messages", messageRoutes(), {
        sessionTransport: { resolveSessions: () => { throw DG(); } },
      }).request("/api/messages/takes?seat=dev@r")],
      ["bundleRoutes", mountSub("/api/bundles", bundleRoutes, {
        bootstrapOrchestrator: { tryAcquire: () => { throw DG(); } },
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
      const queue = mountSub("/api/queue", queueRoutes(), {
        queueRepo: {
          getById: () => { throw UR("queue_items", "q-bad", ["tags"]); },
          claim: () => { throw UR("queue_items", "q-bad", ["tags"]); },
        },
        inboxHandler: { absorb: () => Promise.reject(UR("inbox_entries", "in-bad", ["tags"])) },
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

      const wf = mountSub("/api/workflow", workflowRoutes(), {
        workflowRuntime: {
          instanceStore: { getById: () => { throw UR("workflow_instances", "wf-bad", ["current_frontier_json"]); } },
          recoverOperation: () => { throw UR("workflow_instances", "wf-bad", ["lifecycle_binding_json"]); },
          abort: () => Promise.reject(UR("workflow_instances", "wf-bad", ["current_frontier_json"])),
        },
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

    const bareChecks: [string, Response | Promise<Response>, string][] = [
      ["rigModeRoutes", mountSub("/api/rig-mode", rigModeRoutes(), {
        rigModeStore: { listBindings: () => { throw UR("rig_mode_bindings", "rm-bad", ["constraints_json"]); } },
      }).request("/api/rig-mode/bindings"), expectedUrBody("rig_mode_bindings", "rm-bad", ["constraints_json"])],
      ["watchdogRoutes", mountSub("/api/watchdog", watchdogRoutes(), {
        watchdogJobsRepo: { getById: () => { throw UR("watchdog_jobs", "wd-bad", ["spec_json"]); } },
        watchdogHistoryLog: { listForJob: () => { throw UR("watchdog_history", "wh-bad", ["evaluation_notes"]); } },
      }).request("/api/watchdog/wd-bad/status"), expectedUrBody("watchdog_jobs", "wd-bad", ["spec_json"])],
      ["missionControlRoutes", mountSub("/api/mission-control", missionControlRoutes(), {
        missionControlReadLayer: { getDefaultOperatorSession: () => { throw UR("queue_items", "mc-bad", ["tags"]); } },
        missionControlDestinations: { listSeats: () => { throw UR("queue_items", "mc-bad", ["tags"]); } },
      }).request("/api/mission-control/destinations"), expectedUrBody("queue_items", "mc-bad", ["tags"])],
      ["snapshotsRoutes", mountSub("/api/snapshots", snapshotsRoutes, {
        snapshotRepo: { getSnapshot: () => { throw UR("snapshots", "sn-bad", ["topology_json"]); } },
      }).request("/api/snapshots/sn-bad"), expectedUrBody("snapshots", "sn-bad", ["topology_json"])],
      ["sessionsRoutes", mountSub("/api/sessions", sessionsRoutes, {
        sessionRecords: { sessionsOfRig: () => { throw UR("sessions", "s-bad", ["metadata_json"]); } },
        rigRepo: { listRigs: () => [{ id: "rig-1" }] },
      }).request("/api/sessions?rigId=rig-1"), expectedUrBody("sessions", "s-bad", ["metadata_json"])],
      ["nodesRoutes", mountSub("/api/nodes", nodesRoutes, {
        rigRepo: { getRig: () => { throw UR("nodes", "n-bad", ["config_json"]); } },
      }).request("/api/nodes?rigId=rig-1"), expectedUrBody("nodes", "n-bad", ["config_json"])],
      // All 12 additional bare Hono sub-apps flagged in workspaces-ktio review:
      ["viewsRoutes", mountSub("/api/views", viewsRoutes(), {
        viewProjector: { list: () => { throw UR("custom_views", "v-bad", ["definition_json"]); } },
      }).request("/api/views/list"), expectedUrBody("custom_views", "v-bad", ["definition_json"])],
      ["crashCartRoutes", mountSub("/api/crash-cart", crashCartRoutes, {
        rigRepo: {},
        snapshotRepo: { get selectRestoreUsable() { throw UR("snapshots", "cc-bad", ["topology_json"]); } },
        restoreOrchestrator: {},
      }).request("/api/crash-cart/restore-fleet", { method: "POST" }), expectedUrBody("snapshots", "cc-bad", ["topology_json"])],
      ["attentionRoutes", mountSub("/api/attention", attentionSub, {}).request("/api/attention/__probe-ur"), expectedUrBody("queue_items", "att-bad", ["tags"])],
      ["activityRoutes", mountSub("/api/activity", activityRoutes, {
        seatActivityService: {},
        queueRepo: {},
        seatLookup: { rigRefs: { findRigById: () => { throw UR("rigs", "act-bad", ["spec_json"]); }, findUnarchivedRigsByName: () => [] } },
      }).request("/api/activity/parked?rig=r"), expectedUrBody("rigs", "act-bad", ["spec_json"])],
      ["missionsRoutes", mountSub("/api/missions", missionsRoutes(), {
        sliceIndexer: { isReady: () => { throw UR("workflow_instances", "ms-bad", ["current_frontier_json"]); } },
      }).request("/api/missions/m-1"), expectedUrBody("workflow_instances", "ms-bad", ["current_frontier_json"])],
      ["gatewayRoutes", mountSub("/api/gateway", gatewayRoutes({}), {
        gatewaySubsystem: { connectorStatus: () => { throw UR("queue_items", "gw-bad", ["tags"]); } },
      }).request("/api/gateway/slack/status"), expectedUrBody("queue_items", "gw-bad", ["tags"])],
      ["restoreCheckRoutes", mountSub("/api/restore-check", restoreCheckRoutes, {
        rigRepo: {},
        queueRepo: {},
        snapshotRepo: {},
        eventBus: { get eventLog() { throw UR("sessions", "rc-bad", ["metadata_json"]); } },
      }).request("/api/restore-check"), expectedUrBody("sessions", "rc-bad", ["metadata_json"])],
      ["reviewRoutes", mountSub("/api/review", reviewRoutes(), {
        reviewGatherer: { composeRig: () => { throw UR("queue_items", "rev-bad", ["tags"]); } },
      }).request("/api/review/rig"), expectedUrBody("queue_items", "rev-bad", ["tags"])],
      ["slicesRoutes", mountSub("/api/slices", slicesRoutes(), {
        sliceIndexer: { isReady: () => { throw UR("workflow_instances", "sl-bad", ["current_frontier_json"]); } },
        sliceDetailProjector: {},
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

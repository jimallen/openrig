// OPR.0.4.6.02 C3 — the terminal routes: canonical composer + rig-scoped thin
// alias. Pins the route wiring + status mapping + the one shared body contract:
//  - POST /api/terminal/open → the TerminalService result body verbatim;
//  - status mapping: ok → 200 · unknown_provider/view_required → 400 ·
//    view_not_found → 404 · provider-unavailable (honest-partial) → 200;
//  - GET /views + GET /status delegate;
//  - service absent → 503 (never a crash);
//  - the rig-scoped alias composes view = rig:<rigId> and delegates (arch R1).

import { describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import { terminalRoutes, rigTerminalRoutes } from "../src/routes/terminal.js";
import type { OpenViewResult } from "../src/domain/terminal/terminal-provider.js";
import {
  TerminalService,
  type ListViewsResult,
  type OpenViewRequest,
  type TerminalPreview,
  type TerminalServiceDeps,
  type TerminalStatusResult,
} from "../src/domain/terminal/terminal-service.js";
import { hcViewPaneCommands } from "../src/adapters/hc-view-pane-commands.js";

const EMPTY_TERMINAL_DEPS: TerminalServiceDeps = {
  resolveProvider: () => null,
  viewsStore: { get: () => null, list: () => [] },
  listRigSeats: () => null,
  listPodSeats: () => null,
  listScopeSeats: () => null,
  listRigNames: () => [],
  resolveHost: () => null,
  hasSession: () => false,
  paneCommands: hcViewPaneCommands,
};

function okResult(view: string): OpenViewResult {
  return { provider: "herdr", ok: true, opened: [`${view}-seat`], absent: [], degraded: [], pages: 1 };
}

function previewResult(req: OpenViewRequest, planId: string): TerminalPreview {
  return {
    provider: req.provider ?? "herdr",
    view: req.view,
    planId,
    composed: { id: req.view, opened: [], absent: [], degraded: [], pages: [] },
    grids: [],
    status: { provider: req.provider ?? "herdr", available: true, capabilities: {} },
  };
}

class FakeTerminalService extends TerminalService {
  private readonly handlers: {
    openView?: (req: OpenViewRequest) => Promise<OpenViewResult>;
    previewView?: (req: OpenViewRequest) => Promise<TerminalPreview | OpenViewResult>;
  };

  constructor(handlers: {
    openView?: (req: OpenViewRequest) => Promise<OpenViewResult>;
    previewView?: (req: OpenViewRequest) => Promise<TerminalPreview | OpenViewResult>;
  } = {}) {
    super(EMPTY_TERMINAL_DEPS);
    this.handlers = handlers;
  }

  override openView(req: OpenViewRequest): Promise<OpenViewResult> {
    return this.handlers.openView ? this.handlers.openView(req) : Promise.resolve(okResult(req.view));
  }

  override previewView(req: OpenViewRequest): Promise<TerminalPreview | OpenViewResult> {
    return this.handlers.previewView ? this.handlers.previewView(req) : Promise.resolve(previewResult(req, "plan"));
  }

  override listViews(): Promise<ListViewsResult> {
    return Promise.resolve({ saved: [{ id: "watchtower", name: "Watchtower", members: [] }], rigs: ["acme-build"] });
  }

  override status(p?: string): Promise<TerminalStatusResult> {
    return Promise.resolve({ providers: [{ name: p ?? "herdr", status: { provider: p ?? "herdr", available: true, capabilities: {} }, liveness: { alive: true } }] });
  }
}

/** Build an app with a fake terminalService recording the openView requests. */
function makeApp(opts: {
  service?: TerminalService | undefined;
  openImpl?: (req: OpenViewRequest) => OpenViewResult;
} = {}) {
  const openCalls: OpenViewRequest[] = [];
  const service: TerminalService | undefined =
    "service" in opts
      ? opts.service
      : new FakeTerminalService({
          openView: (req) => {
            openCalls.push(req);
            return Promise.resolve(opts.openImpl ? opts.openImpl(req) : okResult(req.view));
          },
        });
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("terminalService", service);
    await next();
  });
  app.route("/api/terminal", terminalRoutes());
  app.route("/api/rigs/:rigId/terminal", rigTerminalRoutes);
  return { app, openCalls };
}

function post(app: Hono, path: string, body?: unknown) {
  return app.request(path, {
    method: "POST",
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    headers: { "content-type": "application/json" },
  });
}

describe("POST /api/terminal/open", () => {
  it("returns the TerminalService result body at 200 on success", async () => {
    const { app, openCalls } = makeApp();
    const res = await post(app, "/api/terminal/open", { view: "acme-build", provider: "herdr" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ provider: "herdr", ok: true, opened: ["acme-build-seat"] });
    expect(openCalls[0]).toEqual({ view: "acme-build", provider: "herdr" });
  });

  it("maps unknown_provider → 400", async () => {
    const { app } = makeApp({
      openImpl: () => ({ provider: "tmate", ok: false, opened: [], absent: [], degraded: [], pages: 0, code: "unknown_provider", error: "x" }),
    });
    const res = await post(app, "/api/terminal/open", { view: "acme-build", provider: "tmate" });
    expect(res.status).toBe(400);
  });

  it("maps view_not_found → 404", async () => {
    const { app } = makeApp({
      openImpl: () => ({ provider: "herdr", ok: false, opened: [], absent: [], degraded: [], pages: 0, code: "view_not_found", error: "x" }),
    });
    const res = await post(app, "/api/terminal/open", { view: "nope" });
    expect(res.status).toBe(404);
  });

  it("a provider-unavailable / honest-partial result is a truthful 200 body", async () => {
    const { app } = makeApp({
      openImpl: () => ({ provider: "herdr", ok: false, opened: [], absent: [], degraded: [], pages: 0, code: "herdr_unavailable", error: "no binary" }),
    });
    const res = await post(app, "/api/terminal/open", { view: "acme-build" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: false, code: "herdr_unavailable" });
  });

  it("a non-JSON body → 400 body_invalid", async () => {
    const { app } = makeApp();
    const res = await app.request("/api/terminal/open", { method: "POST", body: "not json", headers: { "content-type": "application/json" } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "body_invalid" });
  });

  it("service absent → 503 (never a crash)", async () => {
    const { app } = makeApp({ service: undefined });
    const res = await post(app, "/api/terminal/open", { view: "acme-build" });
    expect(res.status).toBe(503);
  });
});

describe("GET /api/terminal/views + /status", () => {
  it("views delegates", async () => {
    const { app } = makeApp();
    const res = await app.request("/api/terminal/views");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ rigs: ["acme-build"] });
  });

  it("status passes the provider query through", async () => {
    const { app } = makeApp();
    const res = await app.request("/api/terminal/status?provider=herdr");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ providers: [{ name: "herdr" }] });
  });
});

describe("POST /api/rigs/:rigId/terminal/open — thin alias", () => {
  it("composes view = rig:<rigId> and delegates to the same service", async () => {
    const { app, openCalls } = makeApp();
    const res = await post(app, "/api/rigs/rig-id-1/terminal/open", {});
    expect(res.status).toBe(200);
    expect(openCalls[0]?.view).toBe("rig:rig-id-1");
  });

  it("carries a provider from the body while still composing the rig view", async () => {
    const { app, openCalls } = makeApp();
    await post(app, "/api/rigs/rig-id-1/terminal/open", { provider: "herdr" });
    expect(openCalls[0]).toEqual({ view: "rig:rig-id-1", provider: "herdr" });
  });
});


describe("measured welcome width at the HTTP boundary", () => {
  it.each([119, 120, 159, 160])("passes %i columns unchanged from preview to open", async viewportColumns => {
    const previewView = vi.fn((req: OpenViewRequest) => Promise.resolve(previewResult(req, "width-plan")));
    const openView = vi.fn(() => Promise.resolve(okResult("saved:kernel")));
    const { app } = makeApp({ service: new FakeTerminalService({ previewView, openView }) });
    const preview = await app.request(`/api/terminal/preview?view=saved:kernel&provider=herdr&viewportColumns=${String(viewportColumns)}`);
    expect(preview.status).toBe(200);
    expect(previewView).toHaveBeenCalledExactlyOnceWith({ view: "saved:kernel", provider: "herdr", viewportColumns });
    const opened = await post(app, "/api/terminal/open", { view: "saved:kernel", provider: "herdr", viewportColumns, expectedPlan: "width-plan" });
    expect(opened.status).toBe(200);
    expect(openView).toHaveBeenCalledExactlyOnceWith({ view: "saved:kernel", provider: "herdr", viewportColumns, expectedPlan: "width-plan" });
  });
});

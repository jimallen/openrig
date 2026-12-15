// hc cutover W41 (security F5): `POST /api/terminal/open` and the rig alias act on the running Herdr app (new spaces, writable
// viewer panes). Measured before W41: no Authorization -> 200 and the provider reached from anywhere. Since workspaces-06u5 (Jim,
// 2026-12-03: "Trust the tailnet"; "writes and reads need no token") the guard is the peer-trust gate every request passes, not a
// terminal bearer: an outside peer never reaches the provider, and a trusted peer opens a view with no token. These rows mount the
// real gate (peerTrustGateMiddleware, as createApp mounts it on "*") in front of the real routes and hand each request a socket.
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { terminalRoutes, rigTerminalRoutes } from "../src/routes/terminal.js";
import { peerTrustGateMiddleware } from "../src/middleware/peer-trust-gate.js";
import {
  TerminalService,
  type ListViewsResult,
  type OpenViewRequest,
  type TerminalPreview,
  type TerminalServiceDeps,
  type TerminalStatusResult,
} from "../src/domain/terminal/terminal-service.js";
import { hcViewPaneCommands } from "../src/adapters/hc-view-pane-commands.js";
import type { OpenViewResult } from "../src/domain/terminal/terminal-provider.js";

const THIS_HOST_TAILNET = "100.64.7.8";
const socket = (remoteAddress: string, localAddress = THIS_HOST_TAILNET) => ({ incoming: { socket: { remoteAddress, localAddress } }, outgoing: {} });
const OUTSIDE = [["a LAN peer", socket("192.168.1.20")], ["a public peer", socket("203.0.113.45")]] as const;
const TRUSTED = [["this host", socket(THIS_HOST_TAILNET)], ["another tailnet host", socket("100.64.0.9")]] as const;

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

class RecordingTerminalService extends TerminalService {
  readonly opened: string[] = [];

  constructor() {
    super(EMPTY_TERMINAL_DEPS);
  }

  override openView(req: OpenViewRequest): Promise<OpenViewResult> {
    this.opened.push(req.view);
    return Promise.resolve({ provider: "herdr", ok: true, opened: [req.view], absent: [], degraded: [], pages: 1 });
  }

  override listViews(): Promise<ListViewsResult> {
    return Promise.resolve({ saved: [], rigs: [] });
  }

  override status(): Promise<TerminalStatusResult> {
    return Promise.resolve({ providers: [] });
  }

  override previewView(req: OpenViewRequest): Promise<TerminalPreview | OpenViewResult> {
    return Promise.resolve({
      provider: req.provider ?? "herdr",
      view: req.view,
      planId: "p",
      composed: { id: req.view, opened: [], absent: [], degraded: [], pages: [] },
      grids: [],
      status: { provider: req.provider ?? "herdr", available: true, capabilities: {} },
    });
  }
}

function makeApp() {
  const service = new RecordingTerminalService();
  const app = new Hono();
  app.use("*", peerTrustGateMiddleware());
  app.use("*", async (c, next) => {
    c.set("terminalService", service);
    await next();
  });
  app.route("/api/terminal", terminalRoutes());
  app.route("/api/rigs/:rigId/terminal", rigTerminalRoutes);
  return { app, opened: service.opened };
}
const post = (app: Hono, path: string, env: object, authorization?: string) => app.request(path, {
  method: "POST", body: JSON.stringify({ view: "acme" }),
  headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
}, env);

describe.each(["/api/terminal/open", "/api/rigs/r1/terminal/open"])("POST %s", (path) => {
  it.each(OUTSIDE)("%s is refused 403 outside_tailnet, and the provider is never reached", async (_name, env) => {
    const { app, opened } = makeApp();
    const res = await post(app, path, env);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "outside_tailnet" });
    expect(opened).toEqual([]);
  });
  it("an outside peer with a bearer is refused all the same: there is no token that admits it", async () => {
    const { app, opened } = makeApp();
    expect((await post(app, path, OUTSIDE[0][1], "Bearer anything")).status).toBe(403);
    expect(opened).toEqual([]);
  });
  it.each(TRUSTED)("%s opens the view with no Authorization", async (_name, env) => {
    const { app, opened } = makeApp();
    expect((await post(app, path, env)).status).toBe(200);
    expect(opened).toEqual([path.startsWith("/api/rigs/") ? "rig:r1" : "acme"]);
  });
});

describe("the read routes", () => {
  it.each(["/api/terminal/views", "/api/terminal/status", "/api/terminal/preview?view=acme"])("GET %s answers a trusted peer and refuses an outside one", async (path) => {
    const { app } = makeApp();
    expect((await app.request(path, {}, TRUSTED[1][1])).status).toBe(200);
    expect((await app.request(path, {}, OUTSIDE[0][1])).status).toBe(403);
  });
});

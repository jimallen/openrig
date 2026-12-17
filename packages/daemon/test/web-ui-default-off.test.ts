// The web UI and its terminal WebSocket are off unless `ui.enabled` is true. Off covers the UI's pages, assets and
// SPA routes and the production WebSocket registration; every /api route, /healthz and the HTTP terminal routes the
// CLI and TUI use answer exactly as they do with the UI on.
import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { createApp, createAppWithWebSocket, WEB_UI_OFF_MESSAGE, type AppDeps, type CreateAppDeps } from "../src/server.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { must } from "./helpers/must.js";

const UI_INDEX_HTML = "<!doctype html><html><head><title>OpenRig UI</title></head><body><div id=\"root\"></div></body></html>";

function tempUiDist(): string {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-ui-off-"));
  fs.mkdirSync(nodePath.join(dir, "assets"));
  fs.writeFileSync(nodePath.join(dir, "index.html"), UI_INDEX_HTML, "utf-8");
  fs.writeFileSync(nodePath.join(dir, "assets", "app.js"), "console.log('rig');", "utf-8");
  return dir;
}

function appDeps(db: ReturnType<typeof createFullTestDb>, uiDistDir: string, extra: Partial<AppDeps>): CreateAppDeps {
  const s = createTestApp(db);
  return stubOf<CreateAppDeps>({
    composedRigRepo: s.composedRigRepo, sessionRegistry: s.sessionRegistry, sessionRecords: s.sessionRecords, eventBus: s.eventBus, nodeLauncher: s.nodeLauncher,
    tmuxAdapter: s.tmuxAdapter ?? mockTmuxAdapter(),
    snapshotCapture: s.snapshotCapture, snapshotRepo: s.snapshotRepo, restoreOrchestrator: s.composedRestore,
    rigEdges: s.rigEdges,
    rigSpecExporter: s.composedRigSpecExporter, rigSpecPreflight: s.composedRigSpecPreflight, rigInstantiator: s.rigInstantiator,
    packageRepo: s.packageRepo, installRepo: s.installRepo, installEngine: s.installEngine, packageInstallService: s.packageInstallService,
    bootstrapOrchestrator: s.bootstrapOrchestrator, bootstrapRepo: s.bootstrapRepo,
    discoveryRepo: s.discoveryRepo, sessionReconciler: s.sessionReconciler, psProjectionService: s.psProjectionService, upRouter: s.upRouter,
    teardownOrchestrator: s.teardownOrchestrator, podInstantiator: s.podInstantiator, podBundleSourceResolver: s.podBundleSourceResolver,
    uiDistDir,
    ...extra,
  });
}

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) must(cleanups.pop())(); });

function fixture(extra: Partial<AppDeps>) {
  const db = createFullTestDb();
  const dir = tempUiDist();
  cleanups.push(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return appDeps(db, dir, extra);
}

async function listen(deps: CreateAppDeps): Promise<number> {
  const { app, listenerOptions } = createAppWithWebSocket(deps);
  let server: ServerType | undefined;
  const port = await new Promise<number>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1", ...(listenerOptions ? listenerOptions() : {}) }, (info) => { resolve(info.port); });
  });
  cleanups.push(() => server?.close());
  return port;
}

function request(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; upgraded: boolean }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method: "GET", headers });
    req.on("response", (res) => {
      let body = "";
      res.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      res.on("end", () => { resolve({ status: res.statusCode ?? 0, body, upgraded: false }); });
    });
    req.on("upgrade", (_res, socket) => { socket.destroy(); resolve({ status: 101, body: "", upgraded: true }); });
    req.on("error", reject);
    req.end();
  });
}

// Non-browser upgrade shape (no Origin), so 404 vs not-404 isolates route registration.
const UPGRADE = {
  Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Version": "13",
  "Sec-WebSocket-Key": Buffer.from("web-ui-off-key16").toString("base64"),
};

it("the web UI fixture supplies rig edge route dependencies", async () => {
  const app = createApp(fixture({}));
  const res = await app.request("/api/rigs/missing/edges", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ from: "a", to: "b", kind: "delegates_to" }),
  });
  expect(res.status).toBe(404);
  expect(await res.json()).toMatchObject({ code: "rig_not_found" });
});

describe("web UI default off (ui.enabled)", () => {
  it("defaults to false and turns on through the existing setting", () => {
    const prior = process.env["OPENRIG_UI_ENABLED"];
    try {
      delete process.env["OPENRIG_UI_ENABLED"];
      expect(openSettingsStore().resolveOne("ui.enabled")).toMatchObject({ value: false, source: "default" });
      process.env["OPENRIG_UI_ENABLED"] = "true";
      expect(openSettingsStore().resolveOne("ui.enabled").value).toBe(true);
    } finally {
      if (prior === undefined) delete process.env["OPENRIG_UI_ENABLED"]; else process.env["OPENRIG_UI_ENABLED"] = prior;
    }
  });

  it("serves no UI page, asset or SPA route by default, and names the setting", async () => {
    const app = createApp(fixture({}));
    for (const path of ["/", "/index.html", "/specs", "/rigs/rig-1/nodes/dev.impl", "/assets/app.js", "/apiX"]) {
      const res = await app.request(path);
      const body = await res.text();
      expect(res.status, path).toBe(404);
      expect(res.headers.get("x-openrig-web-ui"), path).toBe("off");
      expect(body, path).toBe(WEB_UI_OFF_MESSAGE);
      expect(body, path).toContain("rig config set ui.enabled true");
      expect(body, path).not.toContain("OpenRig UI");
    }
  });

  it("serves the UI again when enabled", async () => {
    const app = createApp(fixture({ webUiEnabled: true }));
    const res = await app.request("/specs");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(UI_INDEX_HTML);
    expect((await app.request("/assets/app.js")).status).toBe(200);
  });

  // workspaces-06u5: a tailnet browser loads the page, the assets and the API with no token; an outside one gets none of them.
  it("lets tailnet browsers load the page, assets and API reads with no token, and refuses an outside peer all three", async () => {
    const app = createApp(fixture({ webUiEnabled: true }));
    const tailnet = { incoming: { socket: { remoteAddress: "100.64.0.9", localAddress: "100.64.7.8" } }, outgoing: {} };
    const outside = { incoming: { socket: { remoteAddress: "192.168.1.20", localAddress: "100.64.7.8" } }, outgoing: {} };
    expect((await app.request("/", {}, tailnet)).status).toBe(200);
    expect((await app.request("/assets/app.js", {}, tailnet)).status).toBe(200);
    expect((await app.request("/api/rigs", {}, tailnet)).status).toBe(200);
    for (const path of ["/", "/assets/app.js", "/api/rigs"]) expect((await app.request(path, {}, outside)).status, path).toBe(403);
  });

  it("answers health, API and HTTP terminal routes the same with the UI off and on", async () => {
    const off = createApp(fixture({}));
    const on = createApp(fixture({ webUiEnabled: true }));
    for (const path of ["/healthz", "/api/unknown", "/api/config", "/api/terminal/views", "/api/terminal/status", "/api/terminal/preview?view=x"]) {
      const a = await off.request(path), b = await on.request(path);
      expect(a.status, path).toBe(b.status);
      expect(a.headers.get("x-openrig-web-ui"), path).toBeNull();
    }
  });

  it("registers the production terminal WebSocket only when enabled; HTTP terminal auth is unchanged", async () => {
    const offPort = await listen(fixture({}));
    const onPort = await listen(fixture({ webUiEnabled: true }));

    const offUpgrade = await request(offPort, "/api/terminal/seat-1", UPGRADE);
    expect(offUpgrade.upgraded).toBe(false);
    expect(offUpgrade.status).toBe(404);
    const onUpgrade = await request(onPort, "/api/terminal/seat-1", UPGRADE);
    // workspaces-o9o.125: it upgrades (101), not merely "not 404": without the websocket option a listener answers the
    // upgrade as a plain request (500), which "not 404" let through.
    expect(onUpgrade.upgraded, `${String(onUpgrade.status)} ${onUpgrade.body}`).toBe(true);
    // A browser upgrade (own-UI Origin) is refused by the /api browser boundary while the UI is off.
    const offBrowser = await request(offPort, "/api/terminal/seat-1", { ...UPGRADE, Origin: `http://127.0.0.1:${String(offPort)}` });
    expect(offBrowser.upgraded).toBe(false);
    expect(offBrowser.status).toBe(403);

    // The guard in front of the HTTP terminal routes stays the same either way.
    for (const [path, headers] of [
      ["/api/terminal/views", {}],
      ["/api/terminal/views", { Authorization: "Bearer leftover" }],
      ["/api/terminal/status", {}],
      ["/api/terminal/status?token=leftover", {}],
    ] as const) {
      const a = await request(offPort, path, headers), b = await request(onPort, path, headers);
      expect(a.status, `${path} ${JSON.stringify(headers)}`).toBe(b.status);
    }
    // The local request reaches the handler (no token exists); this fixture has no terminal service.
    expect((await request(offPort, "/api/terminal/views")).status).toBe(503);
  });
});

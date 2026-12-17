import { describe, it, expect, afterAll, beforeAll, vi } from "vitest";
import { Hono } from "hono";
import { newNodeWebSocketOption } from "../src/adapters/node-websocket.js";
import { serve, upgradeWebSocket, type ServerType } from "@hono/node-server";
import http from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import * as fs from "node:fs";
import * as path from "node:path";
import { browserBoundary } from "../src/middleware/browser-boundary.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { registerTerminalWs } from "../src/routes/terminal-ws.js";
import { must } from "./helpers/must.js";

// Every server here listens on a port the kernel assigns. The fixed ports (19876-19881) were shared by
// concurrent runs of this file on one host, and 19879 was used by two describes of this very file, the
// first one's close() not awaited, so a later listen could hit EADDRINUSE.
async function listeningPort(server: ServerType): Promise<number> {
  if (!server.listening) await once(server, "listening");
  return (server.address() as AddressInfo).port;
}
async function closeServer(server: ServerType | undefined): Promise<void> {
  if (!server) return;
  const closed = once(server, "close");
  server.close();
  (server as http.Server).closeAllConnections();
  await closed;
}

// Every wait below resolves the moment its event happens (a frame arrives, a close fires, a call is recorded);
// these ceilings only bound a genuine hang. The old 1-2 s / 10 s bounds were overrun on a heavily loaded host.
const WS_EVENT_CEILING_MS = 60_000;
let PORT = 0; // assigned by the kernel once the server listens

let server: ServerType;

beforeAll(async () => {
  const app = new Hono();
  app.use("*", async (c, next) => {
    (Object(c) as { set: (k: string, v: unknown) => void }).set("tmuxAdapter", {
      hasSession: () => Promise.resolve(true),
      setWindowOption: () => Promise.resolve({ ok: true }),
      startPipePane: () => Promise.resolve({ ok: true }),
      stopPipePane: () => Promise.resolve({ ok: true }),
      sendKeys: () => Promise.resolve({ ok: true }),
      sendText: () => Promise.resolve({ ok: true }),
      resizeWindow: () => Promise.resolve({ ok: true }),
    });
    await next();
  });
  app.use("/api/*", browserBoundary({ webUiEnabled: true, warn: () => { return; }, clock: nodeMonotonicClock }));
  registerTerminalWs(app, upgradeWebSocket, {});
  server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1", websocket: newNodeWebSocketOption() });
  PORT = await listeningPort(server);
});

afterAll(async () => {
  await closeServer(server);
});

function rawUpgrade(path: string, extraHeaders?: Record<string, string>): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port: PORT,
      path,
      method: "GET",
      headers: {
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Key": Buffer.from("test-key-12345678").toString("base64"),
        "Sec-WebSocket-Version": "13",
        ...extraHeaders,
      },
    });
    req.on("response", (res) => {
      let body = "";
      res.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      res.on("end", () => { resolve({ statusCode: res.statusCode ?? 0, body }); });
    });
    req.on("upgrade", (_res, _socket) => {
      resolve({ statusCode: 101, body: "" });
      _socket.destroy();
    });
    req.on("error", reject);
    req.end();
  });
}

describe("terminal WebSocket route (production path)", () => {
  it("a WS upgrade does NOT return 404 (the QA blocker regression)", async () => {
    const result = await rawUpgrade(
      `/api/terminal/test-session`,
      { Origin: `http://127.0.0.1:${String(PORT)}` },
    );
    expect(result.statusCode, `expected non-404, got ${String(result.statusCode)}: ${result.body}`).not.toBe(404);
  });

  it("a trusted peer reaches the upgrade with no token (workspaces-06u5)", async () => {
    const result = await rawUpgrade(
      "/api/terminal/test-session",
      { Origin: `http://127.0.0.1:${String(PORT)}` },
    );
    expect(result.statusCode).not.toBe(401);
  });

  it("bad Origin returns 403", async () => {
    const result = await rawUpgrade(
      `/api/terminal/test-session`,
      { Origin: "http://evil.example.com" },
    );
    expect(result.statusCode).toBe(403);
  });

  it("a leftover ?token= query is ignored: the upgrade proceeds", async () => {
    const result = await rawUpgrade(
      `/api/terminal/test-session?token=wrong`,
      { Origin: `http://127.0.0.1:${String(PORT)}` },
    );
    expect(result.statusCode).not.toBe(401);
  });

  it("GET /api/terminal-auth-check is guarded by the browser boundary (204 for own origin, 403 for untrusted Host or Origin)", async () => {
    const rawGet = (headers: Record<string, string>): Promise<{ statusCode: number; body: string }> =>
      new Promise((resolve, reject) => {
        const req = http.request({ hostname: "127.0.0.1", port: PORT, path: "/api/terminal-auth-check", method: "GET", headers });
        req.on("response", (res) => {
          let body = "";
          res.on("data", (chunk: Buffer) => { body += chunk.toString(); });
          res.on("end", () => { resolve({ statusCode: res.statusCode ?? 0, body }); });
        });
        req.on("error", reject);
        req.end();
      });
    const allowed = await rawGet({ Host: `127.0.0.1:${String(PORT)}`, Origin: `http://127.0.0.1:${String(PORT)}` });
    expect(allowed.statusCode).toBe(204);
    const badOrigin = await rawGet({ Host: `127.0.0.1:${String(PORT)}`, Origin: "http://evil.example.com" });
    expect(badOrigin.statusCode).toBe(403);
    expect(badOrigin.body).toContain("browser_origin_refused");
    const badHost = await rawGet({ Host: "evil.example.com" });
    expect(badHost.statusCode).toBe(403);
    expect(badHost.body).toContain("untrusted_host");
  });
});

describe("terminal WebSocket DNS rebinding and origin protection", () => {
  let NO_AUTH_PORT = 0; // assigned by the kernel once the server listens
  let noAuthServer: ServerType;

  beforeAll(async () => {
    const app = new Hono();
    app.use("*", async (c, next) => {
      (Object(c) as { set: (k: string, v: unknown) => void }).set("tmuxAdapter", {
        hasSession: () => Promise.resolve(true),
        setWindowOption: () => Promise.resolve({ ok: true }),
        startPipePane: () => Promise.resolve({ ok: true }),
        stopPipePane: () => Promise.resolve({ ok: true }),
        sendKeys: () => Promise.resolve({ ok: true }),
        sendText: () => Promise.resolve({ ok: true }),
        resizeWindow: () => Promise.resolve({ ok: true }),
      });
      await next();
    });
    app.use("/api/*", browserBoundary({
      webUiEnabled: true, warn: () => { return; },
      clock: nodeMonotonicClock,
      allowedOrigins: "https://custom-dashboard.corp,https://custom-dashboard.corp:8443",
    }));
    registerTerminalWs(app, upgradeWebSocket, {});
    noAuthServer = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1", websocket: newNodeWebSocketOption() });
    NO_AUTH_PORT = await listeningPort(noAuthServer);
  });

  afterAll(async () => {
    await closeServer(noAuthServer);
  });

  function noAuthUpgrade(path: string, extraHeaders?: Record<string, string>): Promise<{ statusCode: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port: NO_AUTH_PORT,
        path,
        method: "GET",
        headers: {
          Upgrade: "websocket",
          Connection: "Upgrade",
          "Sec-WebSocket-Key": Buffer.from("test-key-12345678").toString("base64"),
          "Sec-WebSocket-Version": "13",
          ...extraHeaders,
        },
      });
      req.on("response", (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => { body += chunk.toString(); });
        res.on("end", () => { resolve({ statusCode: res.statusCode ?? 0, body }); });
      });
      req.on("upgrade", (_res, _socket) => {
        resolve({ statusCode: 101, body: "" });
        _socket.destroy();
      });
      req.on("error", reject);
      req.end();
    });
  }

  it("blocks DNS rebinding attempt where origin and host match an untrusted external domain in no-auth mode", async () => {
    const result = await noAuthUpgrade(
      "/api/terminal/test-session",
      {
        Origin: "http://rebind.attacker.com",
        Host: `rebind.attacker.com:${String(NO_AUTH_PORT)}`,
      },
    );
    expect(result.statusCode).toBe(403);
  });

  it("allows each loopback address at its own UI origin in no-auth mode", async () => {
    for (const host of ["127.0.0.1", "127.0.0.2", "localhost", "[::1]"]) {
      const result = await noAuthUpgrade(
        "/api/terminal/test-session",
        { Host: `${host}:${String(NO_AUTH_PORT)}`, Origin: `http://${host}:${String(NO_AUTH_PORT)}` },
      );
      expect(result.statusCode).not.toBe(403);
    }
  });

  it("rejects domains starting with 127. that are not valid loopback IPs", async () => {
    const result = await noAuthUpgrade(
      "/api/terminal/test-session",
      {
        Origin: "http://127.attacker.com",
        Host: `127.attacker.com:${String(NO_AUTH_PORT)}`,
      },
    );
    expect(result.statusCode).toBe(403);
  });

  it("allows origins configured in OPENRIG_ALLOWED_ORIGINS", async () => {
    const result = await noAuthUpgrade(
      "/api/terminal/test-session",
      { Origin: "https://custom-dashboard.corp" },
    );
    expect(result.statusCode).not.toBe(403);
  });

  it("enforces protocol and port boundaries for full URL origins in OPENRIG_ALLOWED_ORIGINS", async () => {
    const match = await noAuthUpgrade(
      "/api/terminal/test-session",
      { Origin: "https://custom-dashboard.corp:8443" },
    );
    expect(match.statusCode).not.toBe(403);

    const wrongPort = await noAuthUpgrade(
      "/api/terminal/test-session",
      { Origin: "https://custom-dashboard.corp:9000" },
    );
    expect(wrongPort.statusCode).toBe(403);

    const wrongScheme = await noAuthUpgrade(
      "/api/terminal/test-session",
      { Origin: "http://custom-dashboard.corp:8443" },
    );
    expect(wrongScheme.statusCode).toBe(403);
  });
});

describe("terminal WebSocket input ordering", () => {
  let ORDER_PORT = 0; // assigned by the kernel once the server listens
  let orderServer: ServerType;
  const textCompletions: string[] = [];

  beforeAll(async () => {
    const app3 = new Hono();
    app3.use("*", async (c, next) => {
      (Object(c) as { set: (k: string, v: unknown) => void }).set("tmuxAdapter", {
        hasSession: () => Promise.resolve(true),
        setWindowOption: () => Promise.resolve({ ok: true }),
        startPipePane: () => Promise.resolve({ ok: true }),
        stopPipePane: () => Promise.resolve({ ok: true }),
        sendKeys: () => Promise.resolve({ ok: true }),
        sendText: async (_name: string, text: string) => {
          await new Promise((resolve) => setTimeout(resolve, text === "e" ? 30 : 0));
          textCompletions.push(text);
          return { ok: true };
        },
        resizeWindow: () => Promise.resolve({ ok: true }),
      });
      await next();
    });
    registerTerminalWs(app3, upgradeWebSocket, {});
    orderServer = serve({ fetch: app3.fetch, port: 0, hostname: "127.0.0.1", websocket: newNodeWebSocketOption() });
    ORDER_PORT = await listeningPort(orderServer);
  });

  afterAll(async () => {
    await closeServer(orderServer);
  });

  it("serializes rapid text messages before calling tmux", async () => {
    textCompletions.length = 0;
    const ws = new WebSocket(`ws://127.0.0.1:${String(ORDER_PORT)}/api/terminal/order-test`);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => { resolve(); };
      ws.onerror = () => { reject(new Error("websocket failed to open")); };
    });

    for (const text of ["e", "c", "h", "o"]) {
      ws.send(JSON.stringify({ type: "text", text }));
    }

    await vi.waitFor(() => {
      expect(textCompletions.join("")).toBe("echo");
    }, { timeout: WS_EVENT_CEILING_MS });
    ws.close();
  });
});

describe("terminal WebSocket lifecycle (session death)", () => {
  let LIFECYCLE_PORT = 0; // assigned by the kernel once the server listens
  let lifecycleServer: ServerType;
  let sessionAlive = true;
  const stopPipePaneCalls: string[] = [];

  beforeAll(async () => {
    const app2 = new Hono();
    app2.use("*", async (c, next) => {
      (Object(c) as { set: (k: string, v: unknown) => void }).set("tmuxAdapter", {
        hasSession: () => Promise.resolve(sessionAlive),
        setWindowOption: () => Promise.resolve({ ok: true }),
        startPipePane: () => Promise.resolve({ ok: true }),
        stopPipePane: (name: string) => { stopPipePaneCalls.push(name); return Promise.resolve({ ok: true }); },
        sendKeys: () => Promise.resolve({ ok: true }),
        sendText: () => Promise.resolve({ ok: true }),
        resizeWindow: () => Promise.resolve({ ok: true }),
      });
      await next();
    });
    registerTerminalWs(app2, upgradeWebSocket, { livenessIntervalMs: 100 });
    lifecycleServer = serve({ fetch: app2.fetch, port: 0, hostname: "127.0.0.1", websocket: newNodeWebSocketOption() });
    LIFECYCLE_PORT = await listeningPort(lifecycleServer);
  });

  afterAll(async () => {
    await closeServer(lifecycleServer);
  });

  it("session death closes the WebSocket with code 1001", async () => {
    sessionAlive = true;
    stopPipePaneCalls.length = 0;

    const closePromise: Promise<{ code: number; reason: string }> = new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${String(LIFECYCLE_PORT)}/api/terminal/death-test`);
      ws.onopen = () => {
        sessionAlive = false;
      };
      ws.onclose = (evt) => {
        resolve({ code: evt.code, reason: evt.reason });
      };
      ws.onerror = () => {
        resolve({ code: 0, reason: "error" });
      };
    });

    const result = await closePromise;
    expect(result.code).toBe(1001);
    expect(result.reason).toContain("tmux session terminated");
    await vi.waitFor(() => {
      expect(stopPipePaneCalls).toContain("death-test");
    }, { timeout: WS_EVENT_CEILING_MS });
  }, 2 * WS_EVENT_CEILING_MS);
});

// OPR.0.4.0.38 - the broker behaviors at the real WebSocket route: multiple
// subscribers of one session share ONE pipe and a fanned-out stream, and a
// client resize message never reaches the pane (FR-7 fixed geometry).
describe("terminal WebSocket broker (multi-subscriber route)", () => {
  let BROKER_PORT = 0; // assigned by the kernel once the server listens
  let brokerServer: ServerType;
  const startPipePaneCalls: string[] = [];
  const resizeWindowCalls: { cols: number; rows: number }[] = [];
  const capturedOutputs: string[] = [];

  beforeAll(async () => {
    const app = new Hono();
    app.use("*", async (c, next) => {
      (Object(c) as { set: (k: string, v: unknown) => void }).set("tmuxAdapter", {
        hasSession: () => Promise.resolve(true),
        setWindowOption: () => Promise.resolve({ ok: true }),
        resizeWindow: (_n: string, cols: number, rows: number) => {
          resizeWindowCalls.push({ cols, rows });
          return Promise.resolve({ ok: true });
        },
        startPipePane: (name: string, outputPath: string) => {
          startPipePaneCalls.push(name);
          capturedOutputs.push(outputPath);
          return Promise.resolve({ ok: true });
        },
        stopPipePane: () => Promise.resolve({ ok: true }),
        sendKeys: () => Promise.resolve({ ok: true }),
        sendText: () => Promise.resolve({ ok: true }),
        capturePaneScreen: () => Promise.resolve(null),
        getPaneCursorPosition: () => Promise.resolve(null),
      });
      await next();
    });
    registerTerminalWs(app, upgradeWebSocket, {});
    brokerServer = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1", websocket: newNodeWebSocketOption() });
    BROKER_PORT = await listeningPort(brokerServer);
  });

  afterAll(async () => {
    await closeServer(brokerServer);
  });

  function openWs(session: string): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${String(BROKER_PORT)}/api/terminal/${session}`);
    return new Promise((resolve, reject) => {
      ws.onopen = () => { resolve(ws); };
      ws.onerror = () => { reject(new Error("ws failed to open")); };
    });
  }

  it("two subscribers of one session share ONE pipe-pane and both receive fanned-out output", async () => {
    startPipePaneCalls.length = 0;
    capturedOutputs.length = 0;
    const aRecv: string[] = [];
    const bRecv: string[] = [];

    const a = await openWs("fanout-session");
    a.onmessage = (e) => { if (typeof e.data === "string") aRecv.push(e.data); };
    const b = await openWs("fanout-session");
    b.onmessage = (e) => { if (typeof e.data === "string") bRecv.push(e.data); };

    // Give the second attach a beat to register on the existing broker.
    await new Promise<void>((r) => setTimeout(r, 80));
    expect(startPipePaneCalls.filter((n) => n === "fanout-session")).toHaveLength(1);
    const fanoutPath = capturedOutputs.at(-1);
    expect(fanoutPath).toBeTruthy();

    fs.appendFileSync(must(fanoutPath), "FANOUT-BYTES");
    await vi.waitFor(() => {
      expect(aRecv.join("")).toContain("FANOUT-BYTES");
      expect(bRecv.join("")).toContain("FANOUT-BYTES");
    }, { timeout: WS_EVENT_CEILING_MS });

    a.close();
    b.close();
  }, 2 * WS_EVENT_CEILING_MS);

  it("a client resize message never resizes the pane (FR-7): only the one canonical geometry call", async () => {
    resizeWindowCalls.length = 0;
    const ws = await openWs("resize-session");
    // One canonical-geometry resize happens at broker open.
    await vi.waitFor(() => {
      expect(resizeWindowCalls).toHaveLength(1);
    }, { timeout: WS_EVENT_CEILING_MS });
    expect(resizeWindowCalls[0]).toEqual({ cols: 90, rows: 27 });

    ws.send(JSON.stringify({ type: "resize", cols: 200, rows: 9 }));
    // Give the message time to (not) be processed.
    await new Promise<void>((r) => setTimeout(r, 120));
    expect(resizeWindowCalls).toHaveLength(1); // unchanged - the resize was ignored

    ws.close();
  }, 2 * WS_EVENT_CEILING_MS);
});

// OPR.0.4.0.38 - the detach-during-attach race (dev1-guard watchpoint #4): a
// WebSocket that closes WHILE the async broker attach is still in flight must
// not leave a phantom subscriber holding the pipe open.
describe("terminal WebSocket detach-during-attach race", () => {
  let RACE_PORT = 0; // assigned by the kernel once the server listens
  let raceServer: ServerType;
  const stopPipePaneCalls: string[] = [];
  const capturedOutputs: string[] = [];

  beforeAll(async () => {
    const app = new Hono();
    app.use("*", async (c, next) => {
      (Object(c) as { set: (k: string, v: unknown) => void }).set("tmuxAdapter", {
        hasSession: () => Promise.resolve(true),
        setWindowOption: () => Promise.resolve({ ok: true }),
        resizeWindow: () => Promise.resolve({ ok: true }),
        // Slow pipe-start widens the attach window so the client close lands
        // while attach is still pending.
        startPipePane: async (_name: string, outputPath: string) => {
          capturedOutputs.push(outputPath);
          await new Promise((r) => setTimeout(r, 120));
          return { ok: true };
        },
        stopPipePane: (name: string) => { stopPipePaneCalls.push(name); return Promise.resolve({ ok: true }); },
        sendKeys: () => Promise.resolve({ ok: true }),
        sendText: () => Promise.resolve({ ok: true }),
        capturePaneScreen: () => Promise.resolve(null),
        getPaneCursorPosition: () => Promise.resolve(null),
      });
      await next();
    });
    registerTerminalWs(app, upgradeWebSocket, {});
    raceServer = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1", websocket: newNodeWebSocketOption() });
    RACE_PORT = await listeningPort(raceServer);
  });

  afterAll(async () => {
    await closeServer(raceServer);
  });

  it("closing the WS mid-attach still tears the broker down (stops pipe, deletes temp - no leak)", async () => {
    stopPipePaneCalls.length = 0;
    capturedOutputs.length = 0;

    const ws = new WebSocket(`ws://127.0.0.1:${String(RACE_PORT)}/api/terminal/race-session`);
    // Close immediately on open - while the server's attach is still awaiting the
    // 120ms startPipePane.
    ws.onopen = () => { ws.close(); };
    await new Promise<void>((resolve) => { ws.onclose = () => { resolve(); }; });

    // Once attach resolves, the route must re-detach the closed subscriber, which
    // (being the last/only one) tears the broker down: stop pipe + unlink temp.
    await vi.waitFor(() => {
      expect(stopPipePaneCalls).toContain("race-session");
      const racePath = capturedOutputs.at(-1);
      expect(racePath).toBeTruthy();
      expect(fs.existsSync(must(racePath))).toBe(false);
    }, { timeout: WS_EVENT_CEILING_MS });
  }, 2 * WS_EVENT_CEILING_MS);
});

// OPR.0.4.4.20 delta-C — the send-at-open race (found by the slice-20 P2 VM
// proof walk): the CHAT initialText frame is sent in the CLIENT's ws.onopen,
// which lands while the server's onOpen is still awaiting the async broker
// attach. Pre-fix, onMessage saw broker===null and silently dropped it — the
// one pre-populated CHAT frame was lost every time attach was slower than the
// client. The route must buffer early frames and drain them post-attach.
describe("terminal WebSocket send-at-open buffering (initialText race)", () => {
  let EARLY_PORT = 0; // assigned by the kernel once the server listens
  let earlyServer: ServerType;
  const sentTexts: string[] = [];
  const earlyOutputPaths: Map<string, string> = new Map();
  const earlyStopped: string[] = [];

  beforeAll(async () => {
    const app = new Hono();
    app.use("*", async (c, next) => {
      (Object(c) as { set: (k: string, v: unknown) => void }).set("tmuxAdapter", {
        hasSession: () => Promise.resolve(true),
        setWindowOption: () => Promise.resolve({ ok: true }),
        resizeWindow: () => Promise.resolve({ ok: true }),
        // Slow pipe-start widens the attach window so the client's at-open text
        // frame reliably arrives while attach is still pending.
        startPipePane: async (name: string, outputPath: string) => {
          earlyOutputPaths.set(name, outputPath);
          await new Promise((r) => setTimeout(r, 120));
          return { ok: true };
        },
        stopPipePane: (name: string) => { earlyStopped.push(name); return Promise.resolve({ ok: true }); },
        sendKeys: () => Promise.resolve({ ok: true }),
        sendText: (_name: string, text: string) => { sentTexts.push(text); return Promise.resolve({ ok: true }); },
        capturePaneScreen: () => Promise.resolve(null),
        getPaneCursorPosition: () => Promise.resolve(null),
      });
      await next();
    });
    registerTerminalWs(app, upgradeWebSocket, {});
    earlyServer = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1", websocket: newNodeWebSocketOption() });
    EARLY_PORT = await listeningPort(earlyServer);
  });

  afterAll(async () => {
    await closeServer(earlyServer);
  });

  it("a text frame sent at ws-open (attach in flight) is buffered and delivered, not dropped", async () => {
    sentTexts.length = 0;
    const ws = new WebSocket(`ws://127.0.0.1:${String(EARLY_PORT)}/api/terminal/early-session`);
    const preamble = "[review fixture] Standing contract … user message begins here: ";
    ws.onopen = () => {
      // Exactly what FocusedTerminal does: one text frame, immediately at open.
      ws.send(JSON.stringify({ type: "text", text: preamble }));
    };
    await vi.waitFor(() => {
      expect(sentTexts).toEqual([preamble]);
    }, { timeout: WS_EVENT_CEILING_MS });
    ws.close();
  }, 2 * WS_EVENT_CEILING_MS);

  it("caps pre-attach buffering instead of accepting unbounded early frames", async () => {
    sentTexts.length = 0;
    const ws = new WebSocket(`ws://127.0.0.1:${String(EARLY_PORT)}/api/terminal/early-overflow`);
    const closed: Promise<{ code: number }> = new Promise((resolve) => { ws.onclose = (evt) => { resolve({ code: evt.code }); }; });
    ws.onopen = () => {
      for (let i = 0; i < 40; i++) {
        ws.send(JSON.stringify({ type: "text", text: `early-${String(i)}` }));
      }
    };
    const evt = await closed;
    expect(evt.code).toBe(1009);
    expect(sentTexts).toEqual([]);
    // The socket closed while attach was in flight; once the attach resolves the route detaches the subscriber, which tears the
    // broker down. Wait for that here: a row that ends first leaves the openrig-term-* directory behind when the worker exits
    // (workspaces-6pvj; the d3fx /tmp census found 367 such directories, every one holding early-overflow.log).
    await vi.waitFor(() => {
      expect(earlyStopped).toContain("early-overflow");
      const file = earlyOutputPaths.get("early-overflow");
      expect(file).toBeTruthy();
      expect(fs.existsSync(path.dirname(must(file)))).toBe(false);
    }, { timeout: WS_EVENT_CEILING_MS });
  }, 2 * WS_EVENT_CEILING_MS);
});

// Exercise the real WebSocket callback: @hono/node-server's upgradeWebSocket does not await async onOpen.
describe("terminal WebSocket attach rejection", () => {
  it.each(["probe", "pipe"])("closes a rejected %s viewer and accepts a later viewer", async (stage) => {
    let fail = true;
    const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
    const app = new Hono();
    app.use("*", async (c, next) => {
      (Object(c) as { set: (k: string, v: unknown) => void }).set("tmuxAdapter", {
        hasSession: () => {
          if (fail && stage === "probe") return Promise.reject(new Error("probe unavailable"));
          return Promise.resolve(true);
        },
        setWindowOption: () => Promise.resolve({ ok: true }),
        resizeWindow: () => Promise.resolve({ ok: true }),
        startPipePane: () => {
          if (fail && stage === "pipe") return Promise.reject(new Error("pipe unavailable"));
          return Promise.resolve({ ok: true });
        },
        stopPipePane: () => Promise.resolve({ ok: true }),
        sendKeys: () => Promise.resolve({ ok: true }),
        sendText,
        capturePaneScreen: () => Promise.resolve("ready"),
        getPaneCursorPosition: () => Promise.resolve(null),
      });
      await next();
    });
    app.use("/api/*", browserBoundary({ webUiEnabled: true, warn: () => { return; }, clock: nodeMonotonicClock }));
    app.get("/healthz", (c) => c.text("ok"));
    registerTerminalWs(app, upgradeWebSocket, {});
    const localServer = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1", websocket: newNodeWebSocketOption() });
    await new Promise<void>((resolve) => {
      if (localServer.listening) resolve();
      else localServer.once("listening", resolve);
    });
    const port = (localServer.address() as { port: number }).port;
    const url = `ws://127.0.0.1:${String(port)}/api/terminal/retry@rig`;
    const viewers: WebSocket[] = [];
    try {
      const failed = new WebSocket(url);
      viewers.push(failed);
      failed.onopen = () => { failed.send(JSON.stringify({ type: "text", text: "early input" })); };
      const closed = await new Promise<CloseEvent>((resolve) => { failed.onclose = resolve; });
      expect(closed.code).toBe(1011);
      expect(closed.reason).toBe("terminal attach failed");
      expect(sendText).not.toHaveBeenCalled();
      expect((await fetch(`http://127.0.0.1:${String(port)}/healthz`)).status).toBe(200);

      fail = false;
      const retry = new WebSocket(url);
      viewers.push(retry);
      const frame = await new Promise<MessageEvent>((resolve) => { retry.onmessage = resolve; });
      expect(String(frame.data)).toContain("ready");
      const retryClosed: Promise<void> = new Promise((resolve) => { retry.onclose = () => { resolve(); }; });
      retry.close();
      await retryClosed;
    } finally {
      for (const ws of viewers) ws.close();
      localServer.close();
    }
  }, 5000);
});

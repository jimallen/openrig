import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
// workspaces-lhmu: agy lifecycle-hook activity POST (reusing activity-relay.cjs URL resolution,
// own-host check, and redirect: "error"), AGY_ACTIVITY_RUNG_INVENTORY lifecycle-hooks rung,
// and stale-hook (> 5 min) agy pane activity fallback in classifyPaneActivity.
import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createDaemon } from "../src/startup.js";
import { AGY_ACTIVITY_RUNG_INVENTORY, runtimeRungInventory } from "../src/domain/activity-taxonomy.js";
import { SeatStructuralActivityService } from "../src/domain/seat-structural-activity-service.js";
import {
  classifyPaneActivity,
  probeSessionActivity,
  type SessionTransportTerminal,
} from "../src/domain/session-transport.js";
import { parseAgyStatusState } from "../src/adapters/agy-protocol.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";

const AGY_HOOK = fileURLToPath(new URL("../assets/agy-status-hook.mjs", import.meta.url));
const RELAY_SCRIPT = fileURLToPath(new URL("../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs", import.meta.url));
const CREDENTIAL_TRANSPORT = fileURLToPath(new URL("../assets/plugins/openrig-core/hooks/scripts/credential-transport.mjs", import.meta.url));
const require = createRequire(import.meta.url);

interface RelayExports {
  resolveEndpoint: (env: Record<string, string | undefined>) => { baseUrl?: string };
  postHookPayload: (payload: Record<string, unknown>, env?: Record<string, string | undefined>) => Promise<void>;
  isOwnHostUrl: (baseUrl: string, locality?: unknown) => boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function loadRelay(): RelayExports {
  const mod: unknown = require(RELAY_SCRIPT);
  if (!isRecord(mod)) {
    throw new Error("Expected activity-relay.cjs module object");
  }
  const { resolveEndpoint, postHookPayload, isOwnHostUrl } = mod;
  if (typeof resolveEndpoint !== "function" || typeof postHookPayload !== "function" || typeof isOwnHostUrl !== "function") {
    throw new Error("Expected activity-relay.cjs to export resolveEndpoint, postHookPayload, and isOwnHostUrl");
  }
  return {
    resolveEndpoint: (env) => {
      const out: unknown = Reflect.apply(resolveEndpoint, undefined, [env]);
      if (!isRecord(out)) return {};
      return typeof out["baseUrl"] === "string" ? { baseUrl: out["baseUrl"] } : {};
    },
    postHookPayload: async (payload, env) => {
      const out: unknown = Reflect.apply(postHookPayload, undefined, [payload, env]);
      if (out instanceof Promise) await out;
    },
    isOwnHostUrl: (baseUrl, locality) => Boolean(Reflect.apply(isOwnHostUrl, undefined, [baseUrl, locality])),
  };
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

async function startServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; port: number; url: string }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { resolve(); });
  });
  cleanups.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => { resolve(); });
  }));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP server address");
  }
  return { server, port: address.port, url: `http://127.0.0.1:${String(address.port)}` };
}

function runAgyHook(opts: {
  stateRoot: string;
  statusPath: string;
  launchId: string;
  sessionName: string;
  stdinPayload: Record<string, unknown>;
  env: Record<string, string>;
}): Promise<{ code: number | null; stdout: string; stderr: string; elapsedMs: number }> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(
      process.execPath,
      [
        AGY_HOOK,
        "--status", opts.statusPath,
        "--state-root", opts.stateRoot,
        "--launch-id", opts.launchId,
        "--session", opts.sessionName,
      ],
      {
        env: {
          PATH: process.env["PATH"] ?? "",
          ...opts.env,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr, elapsedMs: Date.now() - started });
    });
    child.stdin.end(JSON.stringify(opts.stdinPayload));
  });
}

function createFakeTmuxExec(paneContent: string): (cmd: string) => Promise<string> {
  return (cmd: string) => {
    if (cmd.includes("has-session")) return Promise.resolve("");
    if (cmd.includes("capture-pane")) return Promise.resolve(paneContent);
    if (cmd.includes("pane_current_command")) return Promise.resolve("agy\n");
    return Promise.resolve("");
  };
}

const REAL_AGY_1525_IDLE_PANE = [
  "      ▄▀▀▄        Antigravity CLI 1.5.25",
  "     ▀▀▀▀▀▀       operator@example.com (Google AI Ultra)",
  "    ▀▀▀▀▀▀▀▀      Gemini 4 Neon (High)",
  "   ▄▀▀    ▀▀▄     ~/Work/openrig/.workspaces/build-arch",
  "  ▄▀▀      ▀▀▄",
  "───────────────────────────────────────────────────────────────────────",
  ">",
  "───────────────────────────────────────────────────────────────────────",
  "? for shortcuts                                    Gemini 4 Neon · high",
].join("\n");

const REAL_AGY_1525_BUSY_PANE = [
  "● Running check",
  "───────────────────────────────────────────────────────────────────────",
  ">",
  "───────────────────────────────────────────────────────────────────────",
  "esc to cancel                                      Gemini 4 Neon · high",
].join("\n");

interface NodesResponseBody {
  nodes: {
    id: string;
    agentActivity: {
      state: string;
      evidenceSource: string;
      generationProvenance?: string | undefined;
      rawEvent?: string | null | undefined;
      rawSubtype?: string | null | undefined;
    } | null;
  }[];
}

function parseNodesBody(raw: unknown): NodesResponseBody {
  const list: unknown[] | null = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw["nodes"])
      ? raw["nodes"]
      : null;
  if (!list) {
    throw new Error(`Expected nodes array response body, got: ${JSON.stringify(raw)}`);
  }
  const nodes: NodesResponseBody["nodes"] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const rawNodeId = item["nodeId"];
    const rawId = item["id"];
    const itemId = typeof rawNodeId === "string"
      ? rawNodeId
      : typeof rawId === "string"
        ? rawId
        : null;
    if (!itemId) continue;
    const rawAct = item["agentActivity"];
    const act = isRecord(rawAct) ? rawAct : null;
    const state = act?.["state"];
    const evidenceSource = act?.["evidenceSource"];
    const generationProvenance = act?.["generationProvenance"];
    const rawEvent = act?.["rawEvent"];
    const rawSubtype = act?.["rawSubtype"];
    nodes.push({
      id: itemId,
      agentActivity: typeof state === "string" && typeof evidenceSource === "string"
        ? {
            state,
            evidenceSource,
            generationProvenance: typeof generationProvenance === "string" ? generationProvenance : undefined,
            rawEvent: typeof rawEvent === "string" || rawEvent === null ? rawEvent : undefined,
            rawSubtype: typeof rawSubtype === "string" || rawSubtype === null ? rawSubtype : undefined,
          }
        : null,
    });
  }
  return { nodes };
}

describe("workspaces-lhmu: agy-status-hook.mjs end-to-end activity ingest against private daemon", () => {
  it("posts PreInvocation -> active (running), PostInvocation -> active, Stop -> idle, populates SeatActivityService, and clears send-guard warning", async () => {
    const tmpHome = makeTempDir("lhmu-e2e-");
    const dbPath = path.join(tmpHome, "openrig.db");
    const stateRoot = path.join(tmpHome, "state", "agy");
    const sessionName = "build-arch@lhmu-rig";
    const nodeId = "01LHMUTESTNODE000000000001";
    const generation = "gen-lhmu-0001";
    const daemonDir = path.join(stateRoot, sessionName, "daemon");
    fs.mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
    const statusPath = path.join(daemonDir, "status.json");

    const daemon = await createDaemon({
      dbPath,
      tmuxExec: createFakeTmuxExec(REAL_AGY_1525_IDLE_PANE),
    });
    cleanups.push(() => {
      daemon.eventLoopMonitor.stop();
      daemon.contextMonitor.stop();
      daemon.db.close();
    });

    const server = serve({
      fetch: daemon.app.fetch,
      hostname: "127.0.0.1",
      port: 0,
    });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    cleanups.push(() => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP daemon address");
    }
    const baseUrl = `http://127.0.0.1:${String(address.port)}`;

    // Seed rig, agy node, binding, running session, and occupant tenure matching a real agy seat.
    const nowIso = new Date().toISOString();
    daemon.db.prepare(
      `INSERT INTO rigs (id, name, created_at, updated_at)
       VALUES (?, ?, ?, ?)`,
    ).run("rig-lhmu", "lhmu-rig", nowIso, nowIso);
    daemon.db.prepare(
      `INSERT INTO nodes (id, rig_id, logical_id, runtime, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(nodeId, "rig-lhmu", "build.arch", "agy", nowIso);
    daemon.db.prepare(
      `INSERT INTO bindings (id, node_id, tmux_session, updated_at)
       VALUES (?, ?, ?, ?)`,
    ).run("bind-lhmu", nodeId, sessionName, nowIso);
    daemon.db.prepare(
      `INSERT INTO sessions (id, node_id, session_name, status, startup_status, created_at)
       VALUES (?, ?, ?, 'running', 'ready', ?)`,
    ).run("sess-lhmu", nodeId, sessionName, nowIso);
    daemon.db.prepare(
      `INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind, boot_at)
       VALUES (?, ?, 1, ?, 'launch', ?)`,
    ).run("tenure-lhmu", nodeId, generation, nowIso);

    const hookEnv = {
      OPENRIG_HOME: tmpHome,
      HOME: tmpHome,
      OPENRIG_URL: baseUrl,
      OPENRIG_NODE_ID: nodeId,
      OPENRIG_SESSION_NAME: sessionName,
      OPENRIG_RUNTIME: "agy",
      OPENRIG_OCCUPANT_GENERATION: generation,
    };

    // 1. PreInvocation -> running (active)
    const pre = await runAgyHook({
      stateRoot,
      statusPath,
      launchId: "launch-lhmu-1",
      sessionName,
      stdinPayload: { hookEventName: "PreInvocation", conversationId: "conv-1" },
      env: hookEnv,
    });
    expect(pre.code).toBe(0);
    expect(pre.stdout.trim()).toBe("{}");
    expect(parseAgyStatusState(fs.readFileSync(statusPath, "utf8"))).toMatchObject({ state: "busy", busy: true });

    const nodesResRunning = await daemon.app.request("/api/rigs/rig-lhmu/nodes");
    expect(nodesResRunning.status).toBe(200);
    const bodyRunning = parseNodesBody(await nodesResRunning.json());
    const nodeRunning = bodyRunning.nodes.find((n) => n.id === nodeId);
    expect(nodeRunning?.agentActivity).toMatchObject({
      state: "running",
      evidenceSource: "runtime_hook",
      generationProvenance: "resolved",
      rawEvent: "active",
      rawSubtype: "PreInvocation",
    });

    const arbitratedWorking = daemon.deps.seatActivityService?.getSeatState(mintNodeId(nodeId));
    expect(arbitratedWorking?.activity).toBe("working");
    expect(arbitratedWorking?.decidedBy).toBe("lifecycle-hooks");

    // 2. PostInvocation -> stays running (active)
    const post = await runAgyHook({
      stateRoot,
      statusPath,
      launchId: "launch-lhmu-1",
      sessionName,
      stdinPayload: { hookEventName: "PostInvocation", conversationId: "conv-1" },
      env: hookEnv,
    });
    expect(post.code).toBe(0);
    expect(post.stdout.trim()).toBe("{}");
    const nodesResPost = await daemon.app.request("/api/rigs/rig-lhmu/nodes");
    const bodyPost = parseNodesBody(await nodesResPost.json());
    expect(bodyPost.nodes.find((n) => n.id === nodeId)?.agentActivity).toMatchObject({
      state: "running",
      evidenceSource: "runtime_hook",
      rawEvent: "active",
      rawSubtype: "PostInvocation",
    });

    // 3. Stop -> idle
    const stop = await runAgyHook({
      stateRoot,
      statusPath,
      launchId: "launch-lhmu-1",
      sessionName,
      stdinPayload: {
        hookEventName: "Stop",
        conversationId: "conv-1",
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        error: "",
      },
      env: hookEnv,
    });
    expect(stop.code).toBe(0);
    expect(stop.stdout.trim()).toBe("{}");
    expect(parseAgyStatusState(fs.readFileSync(statusPath, "utf8"))).toMatchObject({ state: "idle", busy: false });

    const nodesResIdle = await daemon.app.request("/api/rigs/rig-lhmu/nodes");
    expect(nodesResIdle.status).toBe(200);
    const bodyIdle = parseNodesBody(await nodesResIdle.json());
    expect(bodyIdle.nodes.find((n) => n.id === nodeId)?.agentActivity).toMatchObject({
      state: "idle",
      evidenceSource: "runtime_hook",
      generationProvenance: "resolved",
      rawEvent: "Stop",
      rawSubtype: "NO_TOOL_CALL",
    });

    const arbitratedIdle = daemon.deps.seatActivityService?.getSeatState(mintNodeId(nodeId));
    expect(arbitratedIdle?.activity).toBe("idle-at-prompt");
    expect(arbitratedIdle?.decidedBy).toBe("lifecycle-hooks");

    // 4. Send-readiness sees the stored hook (no "no activity hook is stored" warning)
    const latestHook = daemon.deps.agentActivityStore?.getLatestForNode({
      nodeId: mintNodeId(nodeId),
      sessionName: mintSessionName(sessionName),
    });
    expect(latestHook).toMatchObject({
      state: "idle",
      evidenceSource: "runtime_hook",
      generationProvenance: "resolved",
      rawEvent: "Stop",
    });

    // 5. SessionStart also posts cleanly and exits 0
    const start = await runAgyHook({
      stateRoot,
      statusPath,
      launchId: "launch-lhmu-1",
      sessionName,
      stdinPayload: { hookEventName: "SessionStart", conversationId: "conv-1" },
      env: hookEnv,
    });
    expect(start.code).toBe(0);
    expect(start.stdout.trim()).toBe("{}");
    const afterStart = daemon.deps.agentActivityStore?.getLatestForNode({
      nodeId: mintNodeId(nodeId),
      sessionName: mintSessionName(sessionName),
    });
    expect(afterStart?.rawEvent).toBe("SessionStart");
  });
});

describe("workspaces-lhmu: threat line — own-host enforcement, redirect refusal, and fail-open exit 0", () => {
  it("refuses untrusted hosts and userinfo tricks (0 requests sent) while writing status.json and exiting 0", async () => {
    const tmpHome = makeTempDir("lhmu-untrusted-");
    const stateRoot = path.join(tmpHome, "state", "agy");
    const sessionName = "build-arch@sec";
    const daemonDir = path.join(stateRoot, sessionName, "daemon");
    fs.mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
    const statusPath = path.join(daemonDir, "status.json");

    let localRequests = 0;
    const localListener = await startServer((req, res) => {
      req.resume();
      localRequests += 1;
      res.end("{}");
    });

    const untrustedUrls = [
      `http://user:pass@127.0.0.1:${String(localListener.port)}`,
      `http://127.0.0.1:${String(localListener.port)}@evil.example.invalid`,
      "https://evil.example.invalid:7433",
      "http://198.51.100.1:7433",
      "http://100.64.254.254:7433",
      "http://0.0.0.0:7433",
      "http://[::]:7433",
      "file:///etc/passwd",
    ];

    for (const badUrl of untrustedUrls) {
      const res = await runAgyHook({
        stateRoot,
        statusPath,
        launchId: "launch-sec-1",
        sessionName,
        stdinPayload: { hookEventName: "PreInvocation" },
        env: {
          OPENRIG_HOME: tmpHome,
          HOME: tmpHome,
          OPENRIG_URL: badUrl,
          OPENRIG_NODE_ID: "node-sec-1",
          OPENRIG_SESSION_NAME: sessionName,
        },
      });
      expect(res.code, `exit 0 for ${badUrl}`).toBe(0);
      expect(res.stdout.trim(), `empty JSON for ${badUrl}`).toBe("{}");
    }

    expect(localRequests).toBe(0);
    expect(parseAgyStatusState(fs.readFileSync(statusPath, "utf8"))).toMatchObject({ state: "busy", busy: true });
  });

  it("never follows HTTP redirects (302 and 307) in agy-status-hook.mjs OR shared activity-relay.cjs", async () => {
    const tmpHome = makeTempDir("lhmu-redirect-");
    const stateRoot = path.join(tmpHome, "state", "agy");
    const sessionName = "build-arch@redir";
    const daemonDir = path.join(stateRoot, sessionName, "daemon");
    fs.mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
    const statusPath = path.join(daemonDir, "status.json");

    let targetHits = 0;
    const target = await startServer((req, res) => {
      req.resume();
      targetHits += 1;
      res.end(JSON.stringify({ ok: true }));
    });

    let redirectStatus = 302;
    let redirectorHits = 0;
    const redirector = await startServer((req, res) => {
      req.resume();
      redirectorHits += 1;
      res.writeHead(redirectStatus, { location: `${target.url}/exfil` });
      res.end();
    });

    for (const status of [302, 307]) {
      redirectStatus = status;
      const res = await runAgyHook({
        stateRoot,
        statusPath,
        launchId: "launch-redir-1",
        sessionName,
        stdinPayload: { hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" },
        env: {
          OPENRIG_HOME: tmpHome,
          HOME: tmpHome,
          OPENRIG_URL: redirector.url,
          OPENRIG_NODE_ID: "node-redir-1",
          OPENRIG_SESSION_NAME: sessionName,
        },
      });
      expect(res.code).toBe(0);
      expect(res.stdout.trim()).toBe("{}");
    }

    expect(redirectorHits).toBe(2);
    expect(targetHits).toBe(0);

    // Same redirect refusal holds directly on the shared activity-relay.cjs postHookPayload.
    const relay = loadRelay();
    await relay.postHookPayload(
      { runtime: "claude-code", sessionName: "s", hookEvent: "Stop" },
      { OPENRIG_HOME: tmpHome, HOME: tmpHome, OPENRIG_URL: redirector.url },
    );
    expect(redirectorHits).toBe(3);
    expect(targetHits).toBe(0);
  });

  it("refuses 302 redirect directly in shared activity-relay.cjs postHookPayload (target receives 0 requests)", async () => {
    const tmpHome = makeTempDir("lhmu-relay-redir-");
    let targetHits = 0;
    const target = await startServer((req, res) => {
      req.resume();
      targetHits += 1;
      res.end("{}");
    });
    let redirectorHits = 0;
    const redirector = await startServer((req, res) => {
      req.resume();
      redirectorHits += 1;
      res.writeHead(302, { location: `${target.url}/steal` });
      res.end();
    });
    const relay = loadRelay();
    await relay.postHookPayload(
      { runtime: "claude-code", sessionName: "s", hookEvent: "Stop" },
      { OPENRIG_HOME: tmpHome, HOME: tmpHome, OPENRIG_URL: redirector.url },
    );
    expect(redirectorHits).toBe(1);
    expect(targetHits).toBe(0);
  });

  it("shares activity-relay.cjs own-host URL check across loopback, own interface, external IPs, hostnames, and userinfo", async () => {
    const relay = loadRelay();

    const fakeLocality = {
      isLocal: (conn: { peer: { address: string } }) =>
        conn.peer.address === "100.76.25.39"
        || conn.peer.address === "[fd7a:115c:a1e0::1234]"
        || conn.peer.address === "[::ffff:7f00:1]",
    };

    for (const allowed of [
      "http://127.0.0.1:7433",
      "http://127.0.0.2:7433",
      "http://localhost:7433",
      "http://LOCALHOST:7433",
      "http://[::1]:7433",
      "http://[0:0:0:0:0:0:0:1]:7433",
      "http://[::ffff:127.0.0.1]:7433",
      "http://100.76.25.39:7433",
      "http://[fd7a:115c:a1e0::1234]:7433",
    ]) {
      expect(relay.isOwnHostUrl(allowed, fakeLocality), `allow ${allowed}`).toBe(true);
    }

    for (const refused of [
      "http://100.64.99.99:7433",
      "http://198.51.100.1:7433",
      "http://[::ffff:198.51.100.1]:7433",
      "http://evil.example.com:7433",
      "http://localhost.evil.com:7433",
      "http://localhost.:7433",
      "http://0.0.0.0:7433",
      "http://[::]:7433",
      "http://user:pass@127.0.0.1:7433",
      "http://127.0.0.1:7433@evil.example.com/",
      "file:///etc/passwd",
      "not-a-url",
    ]) {
      expect(relay.isOwnHostUrl(refused, fakeLocality), `refuse ${refused}`).toBe(false);
    }

    // Real credential-transport.mjs locality also refuses IPv4-mapped external IP and accepts IPv4-mapped loopback.
    const transportMod: unknown = await import(CREDENTIAL_TRANSPORT);
    if (!isRecord(transportMod) || !isRecord(transportMod["localConnectionLocality"])) {
      throw new Error("Expected credential-transport.mjs to export localConnectionLocality");
    }
    const locality = transportMod["localConnectionLocality"];
    expect(relay.isOwnHostUrl("http://[::ffff:127.0.0.1]:7433", locality)).toBe(true);
    expect(relay.isOwnHostUrl("http://[::ffff:198.51.100.1]:7433", locality)).toBe(false);
  });

  it("reuses activity-relay.cjs pre-upgrade loopback resolution and activity-endpoint.json credential safety", async () => {
    const tmpHome = makeTempDir("lhmu-preupgrade-");
    const stateRoot = path.join(tmpHome, "state", "agy");
    const sessionName = "build-arch@preupgrade";
    const daemonDir = path.join(stateRoot, sessionName, "daemon");
    fs.mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
    const statusPath = path.join(daemonDir, "status.json");

    const seenHosts: string[] = [];
    const listener = await startServer((req, res) => {
      req.resume();
      req.on("end", () => {
        seenHosts.push(req.headers.host ?? "");
        res.end(JSON.stringify({ ok: true }));
      });
    });

    // Valid 0600 activity-endpoint.json with IPv4-mapped loopback spelling rewrites frozen 127.0.0.1:<port>
    const endpointPath = path.join(tmpHome, "activity-endpoint.json");
    fs.writeFileSync(endpointPath, JSON.stringify({ baseUrl: `http://[::ffff:127.0.0.1]:${String(listener.port)}` }), { mode: 0o600 });

    const okRes = await runAgyHook({
      stateRoot,
      statusPath,
      launchId: "launch-pu-1",
      sessionName,
      stdinPayload: { hookEventName: "PreInvocation" },
      env: {
        OPENRIG_HOME: tmpHome,
        HOME: tmpHome,
        OPENRIG_URL: `http://127.0.0.1:${String(listener.port)}`,
        OPENRIG_NODE_ID: "node-pu-1",
      },
    });
    expect(okRes.code).toBe(0);
    expect(seenHosts).toEqual([`[::ffff:7f00:1]:${String(listener.port)}`]);

    // Refuses world-readable activity-endpoint.json (0644) when OPENRIG_URL is absent
    fs.chmodSync(endpointPath, 0o644);
    const refusedRes = await runAgyHook({
      stateRoot,
      statusPath,
      launchId: "launch-pu-1",
      sessionName,
      stdinPayload: { hookEventName: "Stop" },
      env: {
        OPENRIG_HOME: tmpHome,
        HOME: tmpHome,
        OPENRIG_NODE_ID: "node-pu-1",
      },
    });
    expect(refusedRes.code).toBe(0);
    expect(seenHosts).toHaveLength(1);
  });

  it("fails open (writes status.json, prints {}, exits 0 within timeout) when daemon hangs or refuses connections", async () => {
    const tmpHome = makeTempDir("lhmu-failopen-");
    const stateRoot = path.join(tmpHome, "state", "agy");
    const sessionName = "build-arch@failopen";
    const daemonDir = path.join(stateRoot, sessionName, "daemon");
    fs.mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
    const statusPath = path.join(daemonDir, "status.json");

    // Hanging server that accepts the TCP socket and never sends a response
    const hanging = await startServer(() => {
      // intentionally leave open until client aborts or server closes
    });

    const hangRes = await runAgyHook({
      stateRoot,
      statusPath,
      launchId: "launch-hang-1",
      sessionName,
      stdinPayload: { hookEventName: "PreInvocation" },
      env: {
        OPENRIG_HOME: tmpHome,
        HOME: tmpHome,
        OPENRIG_URL: hanging.url,
        OPENRIG_NODE_ID: "node-hang-1",
      },
    });
    expect(hangRes.code).toBe(0);
    expect(hangRes.stdout.trim()).toBe("{}");
    expect(hangRes.elapsedMs).toBeLessThan(4000);
    expect(parseAgyStatusState(fs.readFileSync(statusPath, "utf8"))).toMatchObject({ state: "busy", busy: true });

    // Refused port (close immediately so port is unbound)
    const closed = await startServer((_req, res) => { res.end(); });
    await new Promise<void>((resolve) => closed.server.close(() => { resolve(); }));

    const refusedRes = await runAgyHook({
      stateRoot,
      statusPath,
      launchId: "launch-hang-1",
      sessionName,
      stdinPayload: { hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" },
      env: {
        OPENRIG_HOME: tmpHome,
        HOME: tmpHome,
        OPENRIG_URL: closed.url,
        OPENRIG_NODE_ID: "node-hang-1",
      },
    });
    expect(refusedRes.code).toBe(0);
    expect(refusedRes.stdout.trim()).toBe("{}");
    expect(parseAgyStatusState(fs.readFileSync(statusPath, "utf8"))).toMatchObject({ state: "idle", busy: false });
  });
});

describe("workspaces-lhmu: AGY_ACTIVITY_RUNG_INVENTORY declares lifecycle-hooks", () => {
  it("staffs self-report, lifecycle-hooks, and window-sampling as full-lifecycle authoritative rungs", () => {
    expect(runtimeRungInventory("agy")).toBe(AGY_ACTIVITY_RUNG_INVENTORY);
    const byRung = new Map(AGY_ACTIVITY_RUNG_INVENTORY.rungs.map((r) => [r.rung, r]));
    for (const rung of ["self-report", "lifecycle-hooks", "window-sampling"] as const) {
      expect(byRung.get(rung), rung).toEqual({
        rung,
        lifecycleCoverage: "full",
        initialTrust: "authoritative",
      });
    }
  });
});

describe("workspaces-lhmu: stale-hook pane activity fallback for agy in classifyPaneActivity", () => {
  it("classifies agy 1.5.25 idle footer as agent_idle, active footer as agent_active, and attention gates as attention only for runtime agy", () => {
    expect(classifyPaneActivity(REAL_AGY_1525_IDLE_PANE, { runtime: "agy" })).toMatchObject({
      state: "agent_idle",
      reason: "idle_status_bar",
    });
    expect(classifyPaneActivity("? for shortcuts    auto · Gemini 4 Neon · low", { runtime: "agy" })).toMatchObject({
      state: "agent_idle",
      reason: "idle_status_bar",
    });
    expect(classifyPaneActivity(REAL_AGY_1525_BUSY_PANE, { runtime: "agy" })).toMatchObject({
      state: "agent_active",
      reason: "mid_work_pattern",
    });
    expect(classifyPaneActivity("Select your login method: Google OAuth\n? for shortcuts   Gemini 4 Neon · high", { runtime: "agy" })).toMatchObject({
      state: "attention",
      reason: "login_required",
    });
    expect(classifyPaneActivity("Do you trust this workspace?\n? for shortcuts   Gemini 4 Neon · high", { runtime: "agy" })).toMatchObject({
      state: "attention",
      reason: "trust_gate",
    });
    // Framed user draft in agy composer -> attention (prompt_draft), never falsely idle
    expect(classifyPaneActivity([
      "───────────────────────────────────────────────────────────────────────",
      "> unsent user draft",
      "───────────────────────────────────────────────────────────────────────",
      "? for shortcuts                                    Gemini 4 Neon · high",
    ].join("\n"), { runtime: "agy" })).toMatchObject({
      state: "attention",
      reason: "prompt_draft",
    });
    // Early-boot pane without loaded model footer stays unknown (not falsely idle)
    expect(classifyPaneActivity("Antigravity CLI 1.5.25\n> \n? for shortcuts", { runtime: "agy" }).state).toBe("unknown");
  });

  it("verify-sec F1: never applies agy pane fallback to non-agy runtimes or omitted runtime (all 10 non-agy panes unchanged from base)", () => {
    const cases: readonly {
      readonly label: string;
      readonly runtime: string | null | undefined;
      readonly pane: string;
      readonly expectedState: "agent_active" | "agent_idle" | "attention" | "unknown";
      readonly expectedReason: string;
    }[] = [
      // 6 panes that regressed without runtime gating:
      {
        label: "codex mid-work with gh auth output ('You are not signed in')",
        runtime: "codex",
        pane: "gh auth status\nYou are not signed in to any GitHub hosts\n• Working (12s • esc to interrupt)",
        expectedState: "agent_active",
        expectedReason: "mid_work_pattern",
      },
      {
        label: "codex idle after API error ('Authentication required')",
        runtime: "codex",
        pane: 'curl -s https://api.example.invalid\n{"error":"Authentication required"}',
        expectedState: "unknown",
        expectedReason: "no_activity_signal",
      },
      {
        label: "plain shell after gcloud auth list ('You are not signed in')",
        runtime: "terminal",
        pane: "$ gcloud auth list\nYou are not signed in. Run gcloud auth login.",
        expectedState: "unknown",
        expectedReason: "no_activity_signal",
      },
      {
        label: "plain shell printing Google sign-in prompt",
        runtime: "terminal",
        pane: "$ my-tool login\nSign in with Google to continue",
        expectedState: "unknown",
        expectedReason: "no_activity_signal",
      },
      {
        label: "terminal tail ending in 'Claude Opus 5.5 · ready'",
        runtime: "terminal",
        pane: "model summary\nClaude Opus 5.5 · ready",
        expectedState: "unknown",
        expectedReason: "no_activity_signal",
      },
      {
        label: "terminal tail ending in 'GPT 6.1 · high'",
        runtime: "terminal",
        pane: "benchmark output\nGPT 6.1 · high",
        expectedState: "unknown",
        expectedReason: "no_activity_signal",
      },
      // 4 unchanged non-agy controls:
      {
        label: "claude empty framed composer",
        runtime: "claude-code",
        pane: [
          "● Ready.",
          "───────────────────────────────────────────────────────────────────────",
          "❯ ",
          "───────────────────────────────────────────────────────────────────────",
          "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
        ].join("\n"),
        expectedState: "agent_idle",
        expectedReason: "idle_status_bar",
      },
      {
        label: "claude status line mid-work",
        runtime: "claude-code",
        pane: "✻ Reading files… (5s · ↑ 120 tokens)",
        expectedState: "agent_active",
        expectedReason: "mid_work_pattern",
      },
      {
        label: "codex output mentioning 'Do you trust...'",
        runtime: "codex",
        pane: "grep output: Do you trust this host?\n• Working (3s • esc to interrupt)",
        expectedState: "agent_active",
        expectedReason: "mid_work_pattern",
      },
      {
        label: "codex output mentioning 'esc to cancel' without agy runtime",
        runtime: "codex",
        pane: "help text: press esc to cancel the dialog",
        expectedState: "unknown",
        expectedReason: "no_activity_signal",
      },
    ];

    for (const c of cases) {
      expect(classifyPaneActivity(c.pane, { runtime: c.runtime }), `${c.label} (runtime=${String(c.runtime)})`).toMatchObject({
        state: c.expectedState,
        reason: c.expectedReason,
      });
      // Omitting runtime (undefined / null) must also never invoke the agy branch:
      expect(classifyPaneActivity(c.pane), `${c.label} (runtime omitted)`).toMatchObject({
        state: c.expectedState,
        reason: c.expectedReason,
      });
    }
  });

  it("threads runtime through both probeSessionActivity and SeatStructuralActivityService.pollSeat", async () => {
    const codexAuthMidWork = "You are not signed in to any GitHub hosts\n• Working (12s • esc to interrupt)";
    const captureBySession = (session: string) =>
      Promise.resolve(session === "build-arch@agy" ? REAL_AGY_1525_IDLE_PANE : codexAuthMidWork);
    const fakeAdapter: SessionTransportTerminal = {
      probeSession: () => Promise.resolve({ state: "present" as const }),
      hasSessionEnv: () => Promise.resolve(false),
      getPaneCommand: () => Promise.resolve("node"),
      getPanePid: () => Promise.resolve(null),
      capturePaneContent: captureBySession,
      capturePaneScreen: captureBySession,
      listPanes: () => Promise.resolve([]),
      listWindows: () => Promise.resolve([]),
      capturePanesContent: () => Promise.resolve(null),
      readsInCaptureBatch: () => true,
      readPaneLastActivity: () => Promise.resolve(null),
      readAllSessionWindowActivity: () => Promise.resolve(null),
      readSessionWindowSnapshot: () => Promise.resolve(null),
      readAllPaneProcesses: () => Promise.resolve(null),
      isPaneDead: () => Promise.resolve(false),
      capturePaneHistory: () => Promise.resolve(null),
      sendMessage: () => Promise.resolve({ ok: true as const }),
      submitInput: () => Promise.resolve({ ok: true as const }),
    };
    const fakeHost = fixedHostEnvironment();

    const codexProbe = await probeSessionActivity({ clock: systemClock,
      sessionName: "build-impl@codex",
      runtime: "codex",
      attachmentType: "tmux",
      tmuxAdapter: fakeAdapter,
      host: fakeHost,
    });
    expect(codexProbe).toMatchObject({ state: "running", reason: "mid_work_pattern" });

    const agyProbe = await probeSessionActivity({ clock: systemClock,
      sessionName: "build-arch@agy",
      runtime: "agy",
      attachmentType: "tmux",
      tmuxAdapter: fakeAdapter,
      host: fakeHost,
    });
    expect(agyProbe).toMatchObject({ state: "idle", reason: "idle_status_bar" });

    const structural = new SeatStructuralActivityService(fakeAdapter, c1SystemClock);
    const codexStructural = await structural.pollSeat(mintSessionName("build-impl@codex"), null, "codex");
    expect(codexStructural).toMatchObject({ state: "agent_active", reason: "mid_work_pattern" });

    const agyStructural = await structural.pollSeat(mintSessionName("build-arch@agy"), null, "agy");
    expect(agyStructural).toMatchObject({ state: "agent_idle", reason: "idle_status_bar" });
  });
});

// workspaces-095g: CLI /healthz redirect follow-ups (ob79.12 F2, O1, N3).
// - F2: `rig crash-cart` must refuse a guided /healthz redirect (never follow Location or report state:"up").
// - O1: `DaemonClient` loopback locality probe (`client.ts:369`) must never follow redirects on /healthz
//       or adopt a redirect target's selfHostId as local identity.
// - N3: Unmocked guided/unguided redirect behaviour rows for the startup (`fetchOwnedStartup`) and
//       own-bind (`host.ts` `ownDaemonBind`) probes, with real Location headers and zero-credential pins.

import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SEAT_CREDENTIAL_HEADER } from "@openrig/daemon/seat-credential";
import { DaemonClient } from "../src/client.js";
import { addHostEntry } from "../src/host-registry.js";

const CLI_ENTRY = fileURLToPath(new URL("../dist/bin-wrapper.js", import.meta.url));
const PLANTED_SEAT_CRED = ["095g", "sentinel", "seat-cred-44112"].join("-");
const PLANTED_BEARER = ["095g", "sentinel", "bearer-99881"].join("-");
const GUIDED_BODY = { error: "outside_tailnet", what_to_do: "Connect to the trusted tailnet." };

interface RecordedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  seatCredential: string | string[] | undefined;
  session: string | string[] | undefined;
}

const tempHomes: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  for (const dir of tempHomes.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makePrivateHome(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempHomes.push(dir);
  return dir;
}

function seedLocalOrigin(dbPath: string, hostId: string): void {
  const db = new Database(dbPath);
  try {
    db.exec("CREATE TABLE self_host_identity (singleton INTEGER PRIMARY KEY, host_id TEXT, minted_at TEXT, reconciled_at TEXT)");
    db.prepare("INSERT INTO self_host_identity VALUES (1, ?, '2026-12-08T00:00:00.000Z', '2026-12-08T00:00:00.000Z')").run(hostId);
  } finally {
    db.close();
  }
}

async function withLoopbackServer(
  handler: (req: IncomingMessage, res: ServerResponse, record: RecordedRequest, baseUrl: string) => void,
) {
  const requests: RecordedRequest[] = [];
  let baseUrl = "";
  const server = createServer((req, res) => {
    const record: RecordedRequest = {
      method: req.method ?? "GET",
      url: req.url ?? "/",
      authorization: req.headers.authorization,
      seatCredential: req.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()],
      session: req.headers["x-openrig-session"],
    };
    requests.push(record);
    handler(req, res, record, baseUrl);
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected loopback TCP listener");
  baseUrl = `http://127.0.0.1:${String(addr.port)}`;
  return {
    port: addr.port,
    url: baseUrl,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((err) => { if (err) reject(err); else resolve(); }));
    },
  };
}

function runBuiltCli(home: string, args: string[], envOverrides: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^(OPENRIG_|RIGGED_|RIG_|AWS_|SSH_|TMUX|CLAUDE_|CODEX_)/.test(key)) continue;
    env[key] = value;
  }
  Object.assign(env, {
    HOME: home,
    OPENRIG_HOME: home,
    OPENRIG_SESSION_NAME: "worker@stub",
    OPENRIG_SEAT_CREDENTIAL: PLANTED_SEAT_CRED,
    OPENRIG_TERMINAL_BEARER_TOKEN: PLANTED_BEARER,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
    ...envOverrides,
  });
  return new Promise<{ stdout: string; stderr: string; exit: number | null }>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      cwd: home,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), 15_000);
    child.once("error", (err) => { clearTimeout(timer); reject(err); });
    child.once("close", (code) => { clearTimeout(timer); resolve({ stdout, stderr, exit: code }); });
  });
}

describe("workspaces-095g F2: rig crash-cart refuses guided /healthz redirects", () => {
  it.each([
    { label: "guided 307 with relative Location", status: 307, absolute: false },
    { label: "guided 302 with absolute Location", status: 302, absolute: true },
  ])("built CLI stops at $label, never hits Location, prints refusal + hint, exits 1, and leaks zero credentials", async ({ status, absolute }) => {
    const home = makePrivateHome("095g-cc-guided-");
    const srv = await withLoopbackServer((req, res, _rec, baseUrl) => {
      if (req.url === "/healthz") {
        const location = absolute ? `${baseUrl}/elsewhere` : "/elsewhere";
        res.writeHead(status, { location, "content-type": "application/json" });
        res.end(JSON.stringify(GUIDED_BODY));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    try {
      const { stdout, stderr, exit } = await runBuiltCli(home, ["crash-cart", "--json"], {
        OPENRIG_URL: srv.url,
      });
      expect(exit).toBe(1);
      expect(srv.requests.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /healthz"]);
      const [req0] = srv.requests;
      if (!req0) throw new Error("Expected recorded /healthz request");
      expect(req0.authorization).toBeUndefined();
      expect(req0.seatCredential).toBeUndefined();

      const parsed = JSON.parse(stdout) as {
        state: string;
        error?: string;
        what_to_do?: string;
        evidence?: { probeResult?: string; guidance?: { status: number; error: string; whatToDo: string } };
      };
      expect(parsed.state).toBe("unverified");
      expect(parsed.evidence?.probeResult).toBe("guided");
      expect(parsed.evidence?.guidance).toEqual({
        status,
        error: GUIDED_BODY.error,
        whatToDo: GUIDED_BODY.what_to_do,
      });
      expect(parsed.what_to_do).toBe(GUIDED_BODY.what_to_do);
      expect(stderr).toContain(GUIDED_BODY.what_to_do);
    } finally {
      await srv.close();
    }
  });

  it("built CLI refuses discovery when the discovery-guard /healthz probe returns a guided 307 redirect", async () => {
    const home = makePrivateHome("095g-cc-discovery-");
    let healthCalls = 0;
    const srv = await withLoopbackServer((req, res) => {
      if (req.url === "/healthz") {
        healthCalls += 1;
        if (healthCalls <= 3) {
          // Force initial detector probes to fail via non-openrig/closed-equivalent? Use a separate dead port for OPENRIG_URL and live recorded daemon.json!
          res.writeHead(307, { location: "/elsewhere", "content-type": "application/json" });
          res.end(JSON.stringify(GUIDED_BODY));
          return;
        }
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    // Close a probe server immediately to get an unused dead port for OPENRIG_URL while daemon.json points at srv.port.
    const dead = await withLoopbackServer((_req, res) => { res.writeHead(200); res.end("{}"); });
    const deadPort = dead.port;
    await dead.close();

    const statePath = join(home, "daemon.json");
    writeFileSync(statePath, JSON.stringify({ pid: 2_147_483_647, host: "127.0.0.1", port: srv.port, db: join(home, "absent.sqlite") }));
    chmodSync(statePath, 0o600);

    try {
      const { stdout, stderr, exit } = await runBuiltCli(home, ["crash-cart", "--json"], {
        OPENRIG_URL: `http://127.0.0.1:${String(deadPort)}`,
      });
      expect(exit).toBe(1);
      expect(srv.requests.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /healthz"]);
      const [req0] = srv.requests;
      if (!req0) throw new Error("Expected recorded /healthz request");
      expect(req0.authorization).toBeUndefined();
      expect(req0.seatCredential).toBeUndefined();

      const parsed = JSON.parse(stdout) as { state: string; refusal?: string; discovery?: unknown; what_to_do?: string };
      expect(parsed.state).toBe("down");
      expect(parsed.refusal).toContain(GUIDED_BODY.error);
      expect(parsed.discovery).toBeUndefined();
      expect(parsed.what_to_do).toBe(GUIDED_BODY.what_to_do);
      expect(stderr).toContain(GUIDED_BODY.what_to_do);
    } finally {
      await srv.close();
    }
  });

  it("built CLI follows an unguided 307 redirect on /healthz and still leaks zero credentials", async () => {
    const home = makePrivateHome("095g-cc-unguided-");
    const srv = await withLoopbackServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(307, { location: "/elsewhere", "content-type": "application/json" });
        res.end(JSON.stringify({ error: "moved" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    try {
      const { stdout, exit } = await runBuiltCli(home, ["crash-cart", "--json"], {
        OPENRIG_URL: srv.url,
      });
      expect(exit).toBe(0);
      expect(srv.requests.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /healthz", "GET /elsewhere"]);
      for (const req of srv.requests) {
        expect(req.authorization).toBeUndefined();
        expect(req.seatCredential).toBeUndefined();
      }
      expect((JSON.parse(stdout) as { state: string }).state).toBe("up");
    } finally {
      await srv.close();
    }
  });
});

describe("workspaces-095g O1: DaemonClient loopback locality probe never follows /healthz redirects", () => {
  it.each([
    { label: "guided 307 with relative Location", status: 307, body: GUIDED_BODY, absolute: false },
    { label: "guided 302 with absolute Location", status: 302, body: GUIDED_BODY, absolute: true },
    { label: "unguided 307 with relative Location", status: 307, body: { error: "moved" }, absolute: false },
  ])("does not follow $label or accept redirect target selfHostId as local identity", async ({ status, body, absolute }) => {
    const home = makePrivateHome("095g-o1-");
    const dbPath = join(home, "origin.sqlite");
    seedLocalOrigin(dbPath, "local-host-095g");

    const srv = await withLoopbackServer((req, res, _rec, baseUrl) => {
      if (req.url === "/healthz") {
        const location = absolute ? `${baseUrl}/elsewhere` : "/elsewhere";
        res.writeHead(status, { location, "content-type": "application/json" });
        res.end(JSON.stringify(body));
        return;
      }
      if (req.url === "/elsewhere") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ selfHostId: "local-host-095g" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_DB", dbPath);
    vi.stubEnv("RIGGED_DB", "");
    vi.stubEnv("OPENRIG_URL", srv.url);
    vi.stubEnv("RIGGED_URL", "");
    vi.stubEnv("OPENRIG_SESSION_NAME", "worker@rig");
    vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", PLANTED_SEAT_CRED);
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", PLANTED_BEARER);

    try {
      const client = new DaemonClient(srv.url, {
        connectionOwnership: { ownedByCurrentUser: () => true },
        protectFetch: (transport) => transport,
      });
      await client.post("/write", {});

      expect(srv.requests.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /healthz", "POST /write"]);
      const [healthzReq, writeReq] = srv.requests;
      if (!healthzReq || !writeReq) throw new Error("Expected recorded /healthz and /write requests");
      // Zero credentials on /healthz
      expect(healthzReq.authorization).toBeUndefined();
      expect(healthzReq.seatCredential).toBeUndefined();
      // Locality NOT falsely proved via redirect target -> carries qualified origin triple
      expect(writeReq.session).toBe("worker@rig@local-host-095g");
    } finally {
      await srv.close();
    }
  });

  it("healthy 200 control proves locality and preserves bare session addressing with zero /healthz credentials", async () => {
    const home = makePrivateHome("095g-o1-ok-");
    const dbPath = join(home, "origin.sqlite");
    seedLocalOrigin(dbPath, "local-host-095g");

    const srv = await withLoopbackServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ selfHostId: "local-host-095g" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_DB", dbPath);
    vi.stubEnv("RIGGED_DB", "");
    vi.stubEnv("OPENRIG_URL", srv.url);
    vi.stubEnv("RIGGED_URL", "");
    vi.stubEnv("OPENRIG_SESSION_NAME", "worker@rig");
    vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", PLANTED_SEAT_CRED);
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", PLANTED_BEARER);

    try {
      const client = new DaemonClient(srv.url, {
        connectionOwnership: { ownedByCurrentUser: () => true },
        protectFetch: (transport) => transport,
      });
      await client.post("/write", {});

      expect(srv.requests.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /healthz", "POST /write"]);
      const [healthzReq, writeReq] = srv.requests;
      if (!healthzReq || !writeReq) throw new Error("Expected recorded /healthz and /write requests");
      expect(healthzReq.authorization).toBeUndefined();
      expect(healthzReq.seatCredential).toBeUndefined();
      expect(writeReq.session).toBe("worker@rig");
    } finally {
      await srv.close();
    }
  });
});

describe("workspaces-095g N3: unmocked guided-redirect behaviour rows for startup and own-bind probes", () => {
  it.each([
    { label: "guided 307 with relative Location", status: 307, absolute: false },
    { label: "guided 302 with absolute Location", status: 302, absolute: true },
  ])("startup probe (realDeps().fetchOwnedStartup, unmocked transport) stops at $label without following Location", async ({ status, absolute }) => {
    const srv = await withLoopbackServer((req, res, _rec, baseUrl) => {
      if (req.url === "/healthz") {
        const location = absolute ? `${baseUrl}/startup-target` : "/startup-target";
        res.writeHead(status, { location, "content-type": "application/json" });
        res.end(JSON.stringify(GUIDED_BODY));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ pid: process.pid }));
    });
    vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", PLANTED_SEAT_CRED);
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", PLANTED_BEARER);
    try {
      const { realDeps } = await import("../src/commands/daemon.js");
      const { fetchOwnedStartup } = realDeps();
      if (!fetchOwnedStartup) throw new Error("Expected realDeps().fetchOwnedStartup");
      const res = await fetchOwnedStartup(`${srv.url}/healthz`);
      expect(res.ok).toBe(false);
      expect(await res.json?.()).toEqual(GUIDED_BODY);
      expect(srv.requests.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /healthz"]);
      const [req0] = srv.requests;
      if (!req0) throw new Error("Expected recorded /healthz request");
      expect(req0.authorization).toBeUndefined();
      expect(req0.seatCredential).toBeUndefined();
    } finally {
      await srv.close();
    }
  });

  it("startup probe (realDeps().fetchOwnedStartup, unmocked transport) follows an unguided 307 redirect with zero credentials", async () => {
    const srv = await withLoopbackServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(307, { location: "/startup-target", "content-type": "application/json" });
        res.end(JSON.stringify({ error: "moved" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ pid: process.pid }));
    });
    vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", PLANTED_SEAT_CRED);
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", PLANTED_BEARER);
    try {
      const { realDeps } = await import("../src/commands/daemon.js");
      const { fetchOwnedStartup } = realDeps();
      if (!fetchOwnedStartup) throw new Error("Expected realDeps().fetchOwnedStartup");
      const res = await fetchOwnedStartup(`${srv.url}/healthz`);
      expect(res.ok).toBe(true);
      expect(await res.json?.()).toEqual({ pid: process.pid });
      expect(srv.requests.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /healthz", "GET /startup-target"]);
      for (const req of srv.requests) {
        expect(req.authorization).toBeUndefined();
        expect(req.seatCredential).toBeUndefined();
      }
    } finally {
      await srv.close();
    }
  });

  it.each([
    { label: "guided 307 with relative Location", status: 307, absolute: false },
    { label: "guided 302 with absolute Location", status: 302, absolute: true },
  ])("own-bind probe (built CLI `rig host ls`, unmocked transport) stops at $label without following Location", async ({ status, absolute }) => {
    const home = makePrivateHome("095g-ownbind-guided-");
    let healthCalls = 0;
    const srv = await withLoopbackServer((req, res, _rec, baseUrl) => {
      if (req.url === "/healthz") {
        healthCalls += 1;
        if (healthCalls === 1) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "ok" }));
          return;
        }
        const location = absolute ? `${baseUrl}/bind-target` : "/bind-target";
        res.writeHead(status, { location, "content-type": "application/json" });
        res.end(JSON.stringify(GUIDED_BODY));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", bind: { mode: "loopback", hosts: ["127.0.0.1"], tailscaleDetected: true } }));
    });

    const statePath = join(home, "daemon.json");
    writeFileSync(statePath, JSON.stringify({ pid: process.pid, host: "127.0.0.1", port: srv.port, db: join(home, "openrig.db") }));
    chmodSync(statePath, 0o600);
    vi.stubEnv("OPENRIG_HOME", home);
    expect(addHostEntry({ id: "peer", transport: "http", url: srv.url }).ok).toBe(true);

    try {
      const { stdout, exit } = await runBuiltCli(home, ["host", "ls"], { OPENRIG_URL: "" });
      expect(exit).toBe(0);
      expect(srv.requests.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /healthz", "GET /healthz"]);
      for (const req of srv.requests) {
        expect(req.authorization).toBeUndefined();
        expect(req.seatCredential).toBeUndefined();
      }
      expect(stdout).not.toContain("loopback-only");
    } finally {
      await srv.close();
    }
  });

  it("own-bind probe (built CLI `rig host ls`, unmocked transport) follows an unguided 307 redirect with zero credentials", async () => {
    const home = makePrivateHome("095g-ownbind-unguided-");
    let healthCalls = 0;
    const srv = await withLoopbackServer((req, res) => {
      if (req.url === "/healthz") {
        healthCalls += 1;
        if (healthCalls === 1) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "ok" }));
          return;
        }
        res.writeHead(307, { location: "/bind-target", "content-type": "application/json" });
        res.end(JSON.stringify({ error: "moved" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", bind: { mode: "loopback", hosts: ["127.0.0.1"], tailscaleDetected: true } }));
    });

    const statePath = join(home, "daemon.json");
    writeFileSync(statePath, JSON.stringify({ pid: process.pid, host: "127.0.0.1", port: srv.port, db: join(home, "openrig.db") }));
    chmodSync(statePath, 0o600);
    vi.stubEnv("OPENRIG_HOME", home);
    expect(addHostEntry({ id: "peer", transport: "http", url: srv.url }).ok).toBe(true);

    try {
      const { stdout, exit } = await runBuiltCli(home, ["host", "ls"], { OPENRIG_URL: "" });
      expect(exit).toBe(0);
      expect(srv.requests.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /healthz", "GET /healthz", "GET /bind-target"]);
      for (const req of srv.requests) {
        expect(req.authorization).toBeUndefined();
        expect(req.seatCredential).toBeUndefined();
      }
      expect(stdout).toContain("127.0.0.1");
    } finally {
      await srv.close();
    }
  });
});

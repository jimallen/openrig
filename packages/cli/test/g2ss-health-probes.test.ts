import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { guidedRedirectPolicy, type RedirectPolicy } from "@openrig/daemon/credential-transport";
import { SEAT_CREDENTIAL_HEADER } from "@openrig/daemon/seat-credential";

interface RecordedVerifiedCall {
  policy: RedirectPolicy | undefined;
  transport: typeof fetch;
}

const verifiedCalls: RecordedVerifiedCall[] = [];
const launchctlHandler = { current: undefined as ((args: readonly string[] | undefined) => string) | undefined };

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    execFileSync: (...args: Parameters<typeof real.execFileSync>) => {
      if (args[0] === "/bin/launchctl" && launchctlHandler.current) {
        return launchctlHandler.current(args[1]);
      }
      return real.execFileSync(...args);
    },
  };
});

vi.mock("../src/verified-home-fetch.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/verified-home-fetch.js")>();
  return {
    ...real,
    verifiedHomeFetch: (
      fallback?: typeof fetch,
      ownership?: Parameters<typeof real.verifiedHomeFetch>[1],
      policy?: RedirectPolicy,
    ) => {
      const transport = real.verifiedHomeFetch(fallback, ownership, policy);
      verifiedCalls.push({ policy, transport });
      return transport;
    },
  };
});

afterEach(() => {
  verifiedCalls.length = 0;
  launchctlHandler.current = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});

async function withServer(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback listener");
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    port: address.port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
    },
  };
}

function makePrivateHome(port: number): string {
  const home = mkdtempSync(join(tmpdir(), "g2ss-health-probe-"));
  const state = { pid: process.pid, host: "127.0.0.1", port, db: join(home, "openrig.db"), startedAt: "2026-12-06T00:00:00.000Z" };
  writeFileSync(join(home, "daemon.json"), JSON.stringify(state), { mode: 0o600 });
  return home;
}

function requireDefined<T>(value: T | undefined, label: string): T {
  expect(value, label).toBeDefined();
  if (value === undefined) throw new Error(`Missing ${label}`);
  return value;
}

async function expectGuidedPolicy(policy: RedirectPolicy | undefined): Promise<void> {
  const resolvedPolicy = requireDefined(policy, "guided redirect policy");
  expect(await resolvedPolicy.stopAt(new Response('{"error":"refused","what_to_do":"Reconnect."}', { status: 302 }))).toBe(true);
  expect(await resolvedPolicy.stopAt(new Response('{"error":"redirect"}', { status: 302 }))).toBe(false);
}

describe("daemon.ts realDeps().fetch health probe (verified home path, guidedRedirectPolicy — workspaces-ob79.12)", () => {
  it("stops at a guided 302 redirect on /healthz without following Location", async () => {
    const seen: string[] = [];
    const srv = await withServer((req, res) => {
      seen.push(req.url ?? "");
      if (req.url === "/healthz") {
        res.writeHead(302, { location: "/healthz-target", "content-type": "application/json" });
        res.end('{"error":"refused","what_to_do":"Reconnect."}');
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"status":"ok"}');
      }
    });
    try {
      const { realDeps } = await import("../src/commands/daemon.js");
      const result = await realDeps().fetch(`${srv.url}/healthz`);
      expect(result.ok).toBe(false);
      expect(result.status).toBe(302);
      expect(await result.json?.()).toEqual({ error: "refused", what_to_do: "Reconnect." });
      expect(seen).toEqual(["/healthz"]);
      expect(verifiedCalls.at(-1)?.policy).toBe(guidedRedirectPolicy);
    } finally {
      await srv.close();
    }
  });

  it("follows an unguided 302 redirect on /healthz", async () => {
    const seen: string[] = [];
    const srv = await withServer((req, res) => {
      seen.push(req.url ?? "");
      if (req.url === "/healthz") {
        res.writeHead(302, { location: "/healthz-target", "content-type": "application/json" });
        res.end('{"error":"redirect"}');
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"status":"ok"}');
      }
    });
    try {
      const { realDeps } = await import("../src/commands/daemon.js");
      const result = await realDeps().fetch(`${srv.url}/healthz`);
      expect(result.ok).toBe(true);
      expect(await result.json?.()).toEqual({ status: "ok" });
      expect(seen).toEqual(["/healthz", "/healthz-target"]);
    } finally {
      await srv.close();
    }
  });

  it("keeps verified home transport and strips credentials across unguided redirects to a foreign daemon", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", ["synthetic", "probe-token"].join("-"));
    vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", ["synthetic", "seat-cred"].join("-"));
    const homeHeaders: { auth: string | undefined; seat: string | string[] | undefined }[] = [];
    const foreignHeaders: { auth: string | undefined; seat: string | string[] | undefined }[] = [];
    const foreign = await withServer((req, res) => {
      foreignHeaders.push({ auth: req.headers.authorization, seat: req.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()] });
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"status":"ok"}');
    });
    const home = await withServer((req, res) => {
      homeHeaders.push({ auth: req.headers.authorization, seat: req.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()] });
      res.writeHead(302, { location: `${foreign.url}/foreign-healthz`, "content-type": "application/json" });
      res.end('{"error":"redirect"}');
    });
    try {
      const { realDeps } = await import("../src/commands/daemon.js");
      const result = await realDeps().fetch(`${home.url}/healthz`);
      expect(result.ok).toBe(true);
      expect(homeHeaders).toEqual([{ auth: undefined, seat: undefined }]);
      expect(foreignHeaders).toEqual([{ auth: undefined, seat: undefined }]);
      expect(verifiedCalls.length).toBeGreaterThanOrEqual(1);
      const call = requireDefined(verifiedCalls.at(-1), "recorded verifiedHomeFetch call");
      await expectGuidedPolicy(call.policy);
      // Proves the probe's actual verifiedHomeFetch strips seat credentials on cross-origin redirect to a foreign daemon.
      homeHeaders.length = 0;
      foreignHeaders.length = 0;
      const stripped = await call.transport(`${home.url}/healthz`, { headers: { [SEAT_CREDENTIAL_HEADER]: "synthetic-seat" } });
      expect(stripped.status).toBe(200);
      expect(homeHeaders).toEqual([{ auth: undefined, seat: "synthetic-seat" }]);
      expect(foreignHeaders).toEqual([{ auth: undefined, seat: undefined }]);
    } finally {
      await home.close();
      await foreign.close();
    }
  });
});

describe("daemon.ts realDeps().fetchOwnedStartup health probe (verified home path, guidedRedirectPolicy — workspaces-ob79.12)", () => {
  it("stops at a guided 302 redirect on /healthz without following Location", async () => {
    const seen: string[] = [];
    const srv = await withServer((req, res) => {
      seen.push(req.url ?? "");
      if (req.url === "/healthz") {
        res.writeHead(302, { location: "/healthz-target", "content-type": "application/json" });
        res.end('{"error":"refused","what_to_do":"Reconnect."}');
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"pid":42}');
      }
    });
    try {
      const { realDeps } = await import("../src/commands/daemon.js");
      const fetchOwnedStartup = requireDefined(realDeps().fetchOwnedStartup, "realDeps().fetchOwnedStartup");
      const result = await fetchOwnedStartup(`${srv.url}/healthz`);
      expect(result.ok).toBe(false);
      expect(await result.json?.()).toEqual({ error: "refused", what_to_do: "Reconnect." });
      expect(seen).toEqual(["/healthz"]);
      expect(verifiedCalls.at(-1)?.policy).toBe(guidedRedirectPolicy);
    } finally {
      await srv.close();
    }
  });

  it("follows an unguided 302 redirect on /healthz", async () => {
    const seen: string[] = [];
    const srv = await withServer((req, res) => {
      seen.push(req.url ?? "");
      if (req.url === "/healthz") {
        res.writeHead(302, { location: "/healthz-target", "content-type": "application/json" });
        res.end('{"error":"redirect"}');
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"pid":42}');
      }
    });
    try {
      const { realDeps } = await import("../src/commands/daemon.js");
      const fetchOwnedStartup = requireDefined(realDeps().fetchOwnedStartup, "realDeps().fetchOwnedStartup");
      const result = await fetchOwnedStartup(`${srv.url}/healthz`);
      expect(result.ok).toBe(true);
      expect(await result.json?.()).toEqual({ pid: 42 });
      expect(seen).toEqual(["/healthz", "/healthz-target"]);
    } finally {
      await srv.close();
    }
  });

  it("keeps verified home transport and strips credentials across unguided redirects to a foreign daemon", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", ["synthetic", "probe-token"].join("-"));
    vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", ["synthetic", "seat-cred"].join("-"));
    const homeHeaders: { auth: string | undefined; seat: string | string[] | undefined }[] = [];
    const foreignHeaders: { auth: string | undefined; seat: string | string[] | undefined }[] = [];
    const foreign = await withServer((req, res) => {
      foreignHeaders.push({ auth: req.headers.authorization, seat: req.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()] });
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"pid":42}');
    });
    const home = await withServer((req, res) => {
      homeHeaders.push({ auth: req.headers.authorization, seat: req.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()] });
      res.writeHead(302, { location: `${foreign.url}/foreign-healthz`, "content-type": "application/json" });
      res.end('{"error":"redirect"}');
    });
    try {
      const { realDeps } = await import("../src/commands/daemon.js");
      const fetchOwnedStartup = requireDefined(realDeps().fetchOwnedStartup, "realDeps().fetchOwnedStartup");
      const result = await fetchOwnedStartup(`${home.url}/healthz`);
      expect(result.ok).toBe(true);
      expect(homeHeaders).toEqual([{ auth: undefined, seat: undefined }]);
      expect(foreignHeaders).toEqual([{ auth: undefined, seat: undefined }]);
      expect(verifiedCalls.length).toBeGreaterThanOrEqual(1);
      const call = requireDefined(verifiedCalls.at(-1), "recorded verifiedHomeFetch call");
      await expectGuidedPolicy(call.policy);
      homeHeaders.length = 0;
      foreignHeaders.length = 0;
      const stripped = await call.transport(`${home.url}/healthz`, { headers: { [SEAT_CREDENTIAL_HEADER]: "synthetic-seat" } });
      expect(stripped.status).toBe(200);
      expect(homeHeaders).toEqual([{ auth: undefined, seat: "synthetic-seat" }]);
      expect(foreignHeaders).toEqual([{ auth: undefined, seat: undefined }]);
    } finally {
      await home.close();
      await foreign.close();
    }
  });
});

describe("host.ts /healthz ownDaemonBind probe (verified home path, guidedRedirectPolicy — workspaces-ob79.12)", () => {
  async function runHostLs(port: number): Promise<string[]> {
    const home = makePrivateHome(port);
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_URL", "");
    vi.resetModules();
    const { addHostEntry } = await import("../src/host-registry.js");
    const { hostCommand } = await import("../src/commands/host.js");
    expect(addHostEntry({ id: "peer", transport: "http", url: `http://127.0.0.1:${String(port)}` }).ok).toBe(true);
    const lines: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    try {
      const program = new Command();
      program.exitOverride();
      program.addCommand(hostCommand());
      await program.parseAsync(["node", "rig", "host", "ls"]);
      return lines;
    } finally {
      logSpy.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  }

  it("stops at a guided 302 redirect on host.ts /healthz without following Location", async () => {
    const seen: string[] = [];
    let healthCalls = 0;
    const srv = await withServer((req, res) => {
      seen.push(req.url ?? "");
      if (req.url === "/healthz") {
        healthCalls++;
        if (healthCalls === 1) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"status":"ok"}');
          return;
        }
        res.writeHead(302, { location: "/bind-target", "content-type": "application/json" });
        res.end('{"error":"refused","what_to_do":"Reconnect."}');
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok", bind: { mode: "loopback", hosts: ["127.0.0.1"], tailscaleDetected: true } }));
      }
    });
    try {
      const lines = await runHostLs(srv.port);
      expect(seen).toEqual(["/healthz", "/healthz"]);
      expect(lines.some((line) => line.includes("loopback-only"))).toBe(false);
      await expectGuidedPolicy(verifiedCalls.at(-1)?.policy);
    } finally {
      await srv.close();
    }
  });

  it("follows an unguided 302 redirect on host.ts /healthz", async () => {
    const seen: string[] = [];
    let healthCalls = 0;
    const srv = await withServer((req, res) => {
      seen.push(req.url ?? "");
      if (req.url === "/healthz") {
        healthCalls++;
        if (healthCalls === 1) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"status":"ok"}');
          return;
        }
        res.writeHead(302, { location: "/bind-target", "content-type": "application/json" });
        res.end('{"error":"redirect"}');
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok", bind: { mode: "loopback", hosts: ["127.0.0.1"], tailscaleDetected: true } }));
      }
    });
    try {
      const lines = await runHostLs(srv.port);
      expect(seen).toEqual(["/healthz", "/healthz", "/bind-target"]);
      expect(lines.some((line) => line.includes("127.0.0.1"))).toBe(true);
    } finally {
      await srv.close();
    }
  });

  it("keeps verified home transport and strips credentials across unguided redirects to a foreign daemon", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", ["synthetic", "probe-token"].join("-"));
    vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", ["synthetic", "seat-cred"].join("-"));
    const homeHeaders: { auth: string | undefined; seat: string | string[] | undefined }[] = [];
    const foreignHeaders: { auth: string | undefined; seat: string | string[] | undefined }[] = [];
    let healthCalls = 0;
    const foreign = await withServer((req, res) => {
      foreignHeaders.push({ auth: req.headers.authorization, seat: req.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()] });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", bind: { mode: "loopback", hosts: ["127.0.0.1"], tailscaleDetected: true } }));
    });
    const home = await withServer((req, res) => {
      homeHeaders.push({ auth: req.headers.authorization, seat: req.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()] });
      healthCalls++;
      if (healthCalls === 1) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"status":"ok"}');
        return;
      }
      res.writeHead(302, { location: `${foreign.url}/foreign-bind`, "content-type": "application/json" });
      res.end('{"error":"redirect"}');
    });
    try {
      const lines = await runHostLs(home.port);
      expect(lines.some((line) => line.includes("127.0.0.1"))).toBe(true);
      expect(homeHeaders).toEqual([
        { auth: undefined, seat: undefined },
        { auth: undefined, seat: undefined },
      ]);
      expect(foreignHeaders).toEqual([{ auth: undefined, seat: undefined }]);
      expect(verifiedCalls.length).toBeGreaterThanOrEqual(2);
      const hostCall = requireDefined(verifiedCalls.at(-1), "recorded verifiedHomeFetch call");
      await expectGuidedPolicy(hostCall.policy);
      homeHeaders.length = 0;
      foreignHeaders.length = 0;
      const stripped = await hostCall.transport(`${home.url}/healthz`, { headers: { [SEAT_CREDENTIAL_HEADER]: "synthetic-seat" } });
      expect(stripped.status).toBe(200);
      expect(homeHeaders).toEqual([{ auth: undefined, seat: "synthetic-seat" }]);
      expect(foreignHeaders).toEqual([{ auth: undefined, seat: undefined }]);
    } finally {
      await home.close();
      await foreign.close();
    }
  });
});

describe("node-launchd-daemon.ts /healthz waitForDaemon probe (verified home path, guidedRedirectPolicy — workspaces-ob79.12)", () => {
  async function runLaunchdProbe(port: number) {
    const home = mkdtempSync(join(tmpdir(), "g2ss-launchd-probe-"));
    const dbPath = join(home, "openrig.db");
    const jobConfig = {
      schema: "openrig.launchd-supervisor/v1",
      home,
      options: { port, host: "127.0.0.1", db: dbPath, skipKernelBoot: false },
    };
    writeFileSync(join(home, "launchd-supervisor.json"), JSON.stringify(jobConfig), { mode: 0o600 });
    const origPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    launchctlHandler.current = (args) => {
      if (Array.isArray(args) && args[0] === "kickstart") {
        writeFileSync(
          join(home, "daemon.json"),
          JSON.stringify({ pid: process.pid, host: "127.0.0.1", port, db: dbPath, startedAt: "2026-12-06T00:00:00.000Z" }),
          { mode: 0o600 },
        );
        return `${String(process.pid)}\n`;
      }
      return "";
    };
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    try {
      const { createNodeLaunchdStartRoute } = await import("../src/node-launchd-daemon.js");
      return await createNodeLaunchdStartRoute(home)({ port, host: "127.0.0.1", db: dbPath });
    } finally {
      if (origPlatform) Object.defineProperty(process, "platform", origPlatform);
      errSpy.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  }

  it("stops at a guided 302 redirect on launchd startup /healthz without following Location", async () => {
    const seen: string[] = [];
    let healthCalls = 0;
    const srv = await withServer((req, res) => {
      seen.push(req.url ?? "");
      if (req.url === "/healthz") {
        healthCalls++;
        if (healthCalls === 1) {
          res.writeHead(302, { location: "/launchd-healthz", "content-type": "application/json" });
          res.end('{"error":"refused","what_to_do":"Reconnect."}');
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ pid: process.pid }));
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ pid: process.pid }));
      }
    });
    try {
      const state = await runLaunchdProbe(srv.port);
      expect(state?.pid).toBe(process.pid);
      expect(seen).toEqual(["/healthz", "/healthz"]);
      await expectGuidedPolicy(verifiedCalls.at(-1)?.policy);
    } finally {
      await srv.close();
    }
  });

  it("follows an unguided 302 redirect on launchd startup /healthz", async () => {
    const seen: string[] = [];
    const srv = await withServer((req, res) => {
      seen.push(req.url ?? "");
      if (req.url === "/healthz") {
        res.writeHead(302, { location: "/launchd-healthz", "content-type": "application/json" });
        res.end('{"error":"redirect"}');
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ pid: process.pid }));
      }
    });
    try {
      const state = await runLaunchdProbe(srv.port);
      expect(state?.pid).toBe(process.pid);
      expect(seen).toEqual(["/healthz", "/launchd-healthz"]);
    } finally {
      await srv.close();
    }
  });

  it("keeps verified home transport and strips credentials across unguided redirects to a foreign daemon", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", ["synthetic", "probe-token"].join("-"));
    vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", ["synthetic", "seat-cred"].join("-"));
    const homeHeaders: { auth: string | undefined; seat: string | string[] | undefined }[] = [];
    const foreignHeaders: { auth: string | undefined; seat: string | string[] | undefined }[] = [];
    const foreign = await withServer((req, res) => {
      foreignHeaders.push({ auth: req.headers.authorization, seat: req.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()] });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ pid: process.pid }));
    });
    const home = await withServer((req, res) => {
      homeHeaders.push({ auth: req.headers.authorization, seat: req.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()] });
      res.writeHead(302, { location: `${foreign.url}/foreign-launchd`, "content-type": "application/json" });
      res.end('{"error":"redirect"}');
    });
    try {
      const state = await runLaunchdProbe(home.port);
      expect(state?.pid).toBe(process.pid);
      expect(homeHeaders).toEqual([{ auth: undefined, seat: undefined }]);
      expect(foreignHeaders).toEqual([{ auth: undefined, seat: undefined }]);
      expect(verifiedCalls.length).toBeGreaterThanOrEqual(1);
      const call = requireDefined(verifiedCalls.at(-1), "recorded verifiedHomeFetch call");
      await expectGuidedPolicy(call.policy);
      homeHeaders.length = 0;
      foreignHeaders.length = 0;
      const stripped = await call.transport(`${home.url}/healthz`, { headers: { [SEAT_CREDENTIAL_HEADER]: "synthetic-seat" } });
      expect(stripped.status).toBe(200);
      expect(homeHeaders).toEqual([{ auth: undefined, seat: "synthetic-seat" }]);
      expect(foreignHeaders).toEqual([{ auth: undefined, seat: undefined }]);
    } finally {
      await home.close();
      await foreign.close();
    }
  });
});

// workspaces-annq: a daemon that listens on loopback only (it started before its tailnet address existed) is shown as such in
// `rig status` and `rig host list`, not only in a journal warning. Rows: the healthz reader, the one-line description, the host-list
// warning, and both commands end to end (status against a real HTTP fixture daemon, host list with an injected own-daemon read).
// workspaces-06u5: the daemon listens on its tailnet address only, so a default bind with no tailnet address has no listener at all, and a
// test home's daemon reports mode `test`.
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import { stubChildProcess } from "./helpers/stub-child-process.js";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import http from "node:http";
import { Command } from "commander";
import { bindHealthOf, describeListening, loopbackOnlyWarning, type DaemonBindHealth } from "../src/daemon-listening.js";
import { statusCommand, type StatusDeps } from "../src/commands/status.js";
import { hostCommand, type DoctorDeps } from "../src/commands/host.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { must } from "./helpers/must.js";

const WAITING: DaemonBindHealth = { mode: "default", hosts: [], tailscaleDetected: false, tailnet: "waiting" };
const BOUND: DaemonBindHealth = { mode: "default", hosts: ["100.64.7.8"], tailscaleDetected: true, tailnet: "bound" };
const EXPLICIT: DaemonBindHealth = { mode: "explicit", hosts: ["100.64.7.8"], tailscaleDetected: true, tailnet: "bound" };
const TEST: DaemonBindHealth = { mode: "test", hosts: ["127.0.0.1"], tailscaleDetected: false, tailnet: "off" };

describe("workspaces-annq: the daemon's listening state", () => {
  it("reads the healthz bind block, keeps an older daemon's block without `tailnet`, and refuses a malformed one", () => {
    expect(bindHealthOf({ status: "ok", bind: WAITING })).toEqual(WAITING);
    expect(bindHealthOf({ status: "ok", bind: TEST })).toEqual(TEST);
    expect(bindHealthOf({ bind: { ...TEST, mode: "loopback" } })).toBeNull();
    expect(bindHealthOf({ bind: { mode: "default", hosts: ["127.0.0.1"], tailscaleDetected: false } }))
      .toEqual({ mode: "default", hosts: ["127.0.0.1"], tailscaleDetected: false });
    expect(bindHealthOf({ status: "ok" })).toBeNull();
    expect(bindHealthOf({ bind: { mode: "default", hosts: "127.0.0.1", tailscaleDetected: false } })).toBeNull();
    expect(bindHealthOf({ bind: { ...WAITING, tailnet: "sideways" } })).toEqual({ mode: "default", hosts: [], tailscaleDetected: false });
  });

  it("names a default bind waiting for its tailnet address as unreachable, and the other states plainly", () => {
    expect(describeListening(WAITING)).toBe(
      "Listening: nowhere yet (no tailnet address): nothing can reach this daemon; it opens the tailnet listener when the address appears",
    );
    expect(describeListening(BOUND)).toBe("Listening: 100.64.7.8");
    expect(describeListening(EXPLICIT)).toBe("Listening: 100.64.7.8 (explicit bind)");
    expect(describeListening(TEST)).toBe("Listening: 127.0.0.1 (test listener)");
  });

  it("warns in host list only for a default bind waiting for its tailnet address", () => {
    expect(loopbackOnlyWarning(WAITING)).toContain("nothing can reach it, and messages to it fail");
    expect(loopbackOnlyWarning(BOUND)).toBeNull();
    expect(loopbackOnlyWarning(EXPLICIT)).toBeNull();
    expect(loopbackOnlyWarning(TEST)).toBeNull();
    expect(loopbackOnlyWarning(null)).toBeNull();
  });
});

function captureLogs(fn: () => Promise<unknown>): Promise<string> {
  return new Promise((resolve) => {
    const logs: string[] = [];
    const ol = console.log; const oe = console.error;
    console.log = (...a: unknown[]) => logs.push(a.join(" "));
    console.error = (...a: unknown[]) => logs.push(a.join(" "));
    void fn().finally(() => { console.log = ol; console.error = oe; resolve(logs.join("\n")); });
  });
}

describe("workspaces-annq: rig status shows where the daemon listens", () => {
  let healthBody: unknown = {};
  let port = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(must(req.url, "req.url"), "http://localhost");
    res.writeHead(200, { "Content-Type": "application/json" });
    if (url.pathname === "/api/rigs/summary") { res.end("[]"); return; }
    if (url.pathname === "/api/kernel/status") { res.end(JSON.stringify({ kernel_state: "ready" })); return; }
    if (url.pathname === "/healthz") { res.end(JSON.stringify(healthBody)); return; }
    res.end("{}");
  });
  beforeAll(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    port = typeof addr === "object" && addr ? addr.port : 0;
    resolve();
  })));
  afterAll(() => new Promise<void>((resolve) => server.close(() => { resolve(); })));
  beforeEach(() => { vi.stubEnv("OPENRIG_PORT", "7433"); });
  afterEach(() => { vi.unstubAllEnvs(); });

  async function status(): Promise<string> {
    const lifecycleDeps: LifecycleDeps = { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
      spawn: vi.fn(() => stubChildProcess({ pid: 1, unref: vi.fn() })), fetch: vi.fn(() => Promise.resolve({ ok: true })), kill: vi.fn(() => true),
      readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify({ pid: 123, port, db: "t.sqlite", startedAt: "2026-11-26T00:00:00Z" }) : null)),
      writeFile: vi.fn(), removeFile: vi.fn(), exists: vi.fn((p: string) => p === STATE_FILE), mkdirp: vi.fn(),
      openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true),
    };
    const deps: StatusDeps = { lifecycleDeps, clientFactory: (baseUrl) => new DaemonClient(baseUrl) };
    const program = new Command();
    program.addCommand(statusCommand(deps));
    return captureLogs(() => program.parseAsync(["node", "rig", "status"]));
  }

  it("a default bind waiting for its tailnet address is named, with what it means", async () => {
    healthBody = { status: "ok", bind: WAITING };
    expect(await status()).toContain("Listening: nowhere yet (no tailnet address): nothing can reach this daemon");
  });

  it("a daemon on the tailnet shows its listener; an older daemon with no bind block shows no line", async () => {
    healthBody = { status: "ok", bind: BOUND };
    expect(await status()).toContain("Listening: 100.64.7.8");
    healthBody = { status: "ok" };
    expect(await status()).not.toContain("Listening:");
  });
});

describe("workspaces-annq: rig host list warns when this host's daemon has no tailnet listener yet", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "annq-hostlist-"));
    vi.stubEnv("OPENRIG_HOME", dir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function list(own: DaemonBindHealth | null, json = false): Promise<string> {
    const deps: DoctorDeps = {
      run: () => Promise.resolve({ ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 }),
      httpGet: () => Promise.resolve({ status: 200, body: "" }),
      tcpProbe: () => Promise.resolve("closed"),
      ownDaemonBind: () => Promise.resolve(own),
    };
    const run = (argv: string[]) => {
      const prog = new Command();
      prog.exitOverride();
      prog.addCommand(hostCommand(deps));
      return prog.parseAsync(["node", "rig", "host", ...argv]);
    };
    await captureLogs(() => run(["add", "--id", "stu", "--transport", "http", "--url", "http://100.64.0.9:7433"]));
    return captureLogs(() => run(json ? ["list", "--json"] : ["list"]));
  }

  it("prints the warning above the table for a default bind waiting for its tailnet address", async () => {
    const out = await list(WAITING);
    expect(out).toContain("! This host's daemon has no listener yet (no tailnet address): nothing can reach it");
    expect(out.indexOf("! This host's daemon")).toBeLessThan(out.indexOf("TRANSPORT"));
  });

  it("prints nothing extra for a daemon on the tailnet, no daemon, or --json (the bare-array contract)", async () => {
    expect(await list(BOUND)).not.toContain("! This host's daemon");
    expect(await list(null)).not.toContain("! This host's daemon");
    const json = await list(WAITING, true);
    expect(json).not.toContain("! This host's daemon");
    expect(Array.isArray(JSON.parse(json))).toBe(true);
  });
});

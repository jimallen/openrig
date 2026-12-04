import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { isOwnHostUrl, ownDaemonEndpoint } from "../src/own-daemon-endpoint.js";
import { mcpCommand } from "../src/commands/mcp.js";
import { realDeps } from "../src/commands/daemon.js";

// workspaces-06u5 C2: a client on this host computes where its own daemon listens by the daemon's own bind rule (resolveBindPlan), so the
// client dials exactly the listener: the tailnet address, the loopback test listener off the default home (D2), or none with the reason
// (D6, or a bind the daemon would refuse, D1).

const TAILNET = { address: "100.76.25.39", internal: false };
const TAILNET6 = { address: "fd7a:115c:a1e0::1234", internal: false };
const LOOPBACK = { address: "127.0.0.1", internal: true };
const LAN = { address: "192.168.1.20", internal: false };
const user = "/home/u";
const defaultHome = { userHome: user, openrigHome: `${user}/.openrig` };
const testHome = { userHome: user, openrigHome: "/scratch/openrig-home" };

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

function expectNone(endpoint: ReturnType<typeof ownDaemonEndpoint>, reason: string): void {
  if (endpoint.kind !== "none") throw new Error(`expected no endpoint, got ${JSON.stringify(endpoint)}`);
  expect(endpoint.reason).toContain(reason);
}

describe("ownDaemonEndpoint (workspaces-06u5)", () => {
  it("the default home with a tailnet address: that address on the port", () => {
    expect(ownDaemonEndpoint({ port: 7433, interfaces: [LOOPBACK, LAN, TAILNET], testListener: undefined, ...defaultHome }))
      .toEqual({ kind: "tailnet", host: TAILNET.address, port: 7433, url: "http://100.76.25.39:7433" });
  });

  it("the default home with no tailnet address: none, naming the tailnet (D6)", () => {
    const endpoint = ownDaemonEndpoint({ port: 7433, interfaces: [LOOPBACK, LAN], testListener: undefined, ...defaultHome });
    expectNone(endpoint, "no tailnet address");
  });

  it("an explicit bind of this host's IPv6 tailnet address: that address, bracketed", () => {
    expect(ownDaemonEndpoint({ port: 7533, bindHost: TAILNET6.address, interfaces: [TAILNET, TAILNET6], testListener: undefined, ...defaultHome }))
      .toEqual({ kind: "tailnet", host: TAILNET6.address, port: 7533, url: "http://[fd7a:115c:a1e0::1234]:7533" });
  });

  it("an explicit loopback bind: none, with the daemon's own D1 refusal", () => {
    const endpoint = ownDaemonEndpoint({ port: 7433, bindHost: "127.0.0.1", interfaces: [TAILNET], testListener: undefined, ...defaultHome });
    expectNone(endpoint, "127.0.0.1 is not one");
  });

  it("a test home with OPENRIG_TEST_LISTENER=loopback: the loopback test listener (D2)", () => {
    expect(ownDaemonEndpoint({ port: 7433, interfaces: [TAILNET], testListener: "loopback", ...testHome }))
      .toEqual({ kind: "test", host: "127.0.0.1", port: 7433, url: "http://127.0.0.1:7433" });
  });

  it("the default home with OPENRIG_TEST_LISTENER=loopback: none, never loopback (D2)", () => {
    const endpoint = ownDaemonEndpoint({ port: 7433, interfaces: [TAILNET], testListener: "loopback", ...defaultHome });
    expectNone(endpoint, "for a test home only");
  });

  it("reads OPENRIG_TEST_LISTENER from the environment when the input does not give it", () => {
    vi.stubEnv("OPENRIG_TEST_LISTENER", "loopback");
    expect(ownDaemonEndpoint({ port: 7433, interfaces: [TAILNET], ...testHome })).toMatchObject({ kind: "test", host: "127.0.0.1" });
    vi.stubEnv("OPENRIG_TEST_LISTENER", "");
    expect(ownDaemonEndpoint({ port: 7433, interfaces: [TAILNET], ...testHome })).toMatchObject({ kind: "tailnet", host: TAILNET.address });
  });
});

describe("isOwnHostUrl (workspaces-06u5)", () => {
  const own = [LOOPBACK, LAN, TAILNET, TAILNET6];

  it.each([
    ["a loopback URL", "http://127.0.0.1:7433"],
    ["a localhost URL", "http://localhost:7433"],
    ["an IPv6 loopback URL", "http://[::1]:7433"],
    ["this host's tailnet URL", "http://100.76.25.39:7433"],
    ["this host's IPv6 tailnet URL", "http://[fd7a:115c:a1e0::1234]:7433"],
    ["a bare own tailnet host", "100.76.25.39"],
    ["a bare loopback host", "127.0.0.1"],
  ])("this host: %s", (_label, value) => {
    expect(isOwnHostUrl(value, own)).toBe(true);
  });

  it.each([
    ["another tailnet host's URL", "http://100.95.124.51:7433"],
    ["a hostname URL", "http://sparky:7433"],
    ["an unparseable URL", "http://[not-an-address:7433"],
    ["a bare other host", "100.95.124.51"],
  ])("not this host: %s", (_label, value) => {
    expect(isOwnHostUrl(value, own)).toBe(false);
  });
});

describe("rig mcp serve --port (workspaces-06u5)", () => {
  const SENTINEL = "CLIENT-FACTORY-REACHED";
  function run(args: string[]) {
    const clientFactory = vi.fn<(url: string) => never>(() => { throw new Error(SENTINEL); });
    // The --port path never reads the lifecycle deps; the production ones stand in, unused.
    const deps = { lifecycleDeps: realDeps(), clientFactory };
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...line: unknown[]) => { errors.push(line.join(" ")); });
    const program = new Command().exitOverride().addCommand(mcpCommand(deps));
    return { clientFactory, errors, done: program.parseAsync(["node", "rig", "mcp", "serve", ...args]) };
  }

  it("dials this home's own listener on that port (this suite's test home: the loopback test listener)", async () => {
    const { clientFactory, done } = run(["--port", "28431"]);
    await expect(done).rejects.toThrow(SENTINEL);
    expect(clientFactory).toHaveBeenCalledWith("http://127.0.0.1:28431");
  });

  it("a bind the daemon would refuse: the reason, exit 1, no client", async () => {
    vi.stubEnv("OPENRIG_BIND_HOST", "127.0.0.1");
    const { clientFactory, errors, done } = run(["--port", "28431"]);
    await done;
    expect(clientFactory).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("are both set");
    process.exitCode = undefined;
  });
});

describe("06u5 N3: the default home is compared by real path", () => {
  it("a symlink alias of <user home>/.openrig is the default home: no loopback test listener (D2)", () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "06u5-n3-"));
    try {
      const userHome = path.join(scratch, "user");
      fs.mkdirSync(path.join(userHome, ".openrig"), { recursive: true });
      const alias = path.join(scratch, "alias");
      fs.symlinkSync(path.join(userHome, ".openrig"), alias);
      expectNone(ownDaemonEndpoint({ port: 7433, interfaces: [TAILNET], testListener: "loopback", userHome, openrigHome: alias }), "for a test home only");
      // Control: a real directory elsewhere is a test home.
      const other = path.join(scratch, "other");
      fs.mkdirSync(other);
      expect(ownDaemonEndpoint({ port: 7433, interfaces: [TAILNET], testListener: "loopback", userHome, openrigHome: other })).toMatchObject({ kind: "test" });
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});

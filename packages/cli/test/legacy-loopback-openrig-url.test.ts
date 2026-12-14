// workspaces-06u5 F2 (verify-sec review 1; CoS ruling 2026-12-04): a seat launched before the tailnet-only daemon keeps
// OPENRIG_URL=http://127.0.0.1:<home port> in its environment. The daemon no longer listens on loopback, so that address answers
// nothing, and the seat needs `rig` to work to be relaunched. A loopback OPENRIG_URL (127.0.0.1, ::1, localhost) whose port is this
// home's daemon port means this home's own daemon: the client dials the home's tailnet endpoint. Any other loopback OPENRIG_URL is
// refused before anything is sent, with an error naming the cause ("the daemon listens only on the tailnet"), never
// "Daemon not running". A home whose own daemon listens on loopback (a test home) keeps every loopback address as given.
//
// This host's interfaces are a fixture (node:os is mocked), so the rows do not depend on the machine's tailnet. Every request goes
// through a spy; nothing here can reach a daemon.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const hostInterfaces = vi.hoisted(() => ({ list: [] as { address: string; internal: boolean; family: string }[] }));
vi.mock("node:os", async (importActual) => {
  const actual = await importActual<typeof import("node:os")>();
  const networkInterfaces = () => ({ fixture: hostInterfaces.list.map((i) => ({ ...i, netmask: "", mac: "", cidr: null })) });
  return { ...actual, networkInterfaces, default: { ...actual, networkInterfaces } };
});

import { Command } from "commander";
import { DaemonClient, DaemonConnectionError } from "../src/client.js";
import { daemonCommand } from "../src/commands/daemon.js";
import { getDaemonStatus, statusGuardMessage } from "../src/daemon-lifecycle.js";
import { resolveHomeDaemon } from "../src/home-daemon-address.js";
import { resolveStartupProofEndpoint } from "../src/commands/startup-proof.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

const TAILNET = "100.64.0.7";
const PORT = 28433;
const OWN = `http://${TAILNET}:${String(PORT)}`;
const TAILNET_ONLY = /the daemon listens only on the tailnet/;
let scratch = "";

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "06u5-f2-"));
  const home = path.join(scratch, "home");
  fs.mkdirSync(home, { recursive: true });
  for (const name of ["OPENRIG_URL", "RIGGED_URL", "OPENRIG_HOST", "RIGGED_HOST", "RIGGED_PORT", "RIGGED_HOME", "OPENRIG_BIND_HOST"]) vi.stubEnv(name, undefined);
  vi.stubEnv("OPENRIG_HOME", home);
  vi.stubEnv("OPENRIG_PORT", String(PORT));
  // A production listener: no loopback test listener for this home (the hermetic setup gives every test one).
  vi.stubEnv("OPENRIG_TEST_LISTENER", "");
  hostInterfaces.list = [
    { address: "127.0.0.1", internal: true, family: "IPv4" },
    { address: TAILNET, internal: false, family: "IPv4" },
  ];
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("06u5 F2: the resolver", () => {
  it.each(["http://127.0.0.1", "http://localhost", "http://[::1]", "http://LOCALHOST"])(
    "%s on the home's port means this home's own daemon, at its tailnet endpoint", (host) => {
      vi.stubEnv("OPENRIG_URL", `${host}:${String(PORT)}`);
      expect(resolveHomeDaemon({ recordedUrl: undefined })).toEqual({ kind: "explicit", url: OWN });
    });

  it("a trailing slash is the same address", () => {
    vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${String(PORT)}/`);
    expect(resolveHomeDaemon({ recordedUrl: undefined })).toEqual({ kind: "explicit", url: OWN });
  });

  it("the home's recorded endpoint (daemon.json) is the one dialled when there is one", () => {
    vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${String(PORT)}`);
    expect(resolveHomeDaemon({ recordedUrl: `http://100.64.0.9:${String(PORT)}` })).toEqual({ kind: "explicit", url: `http://100.64.0.9:${String(PORT)}` });
  });

  it("a loopback address on another port is refused, naming the cause", () => {
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:28999");
    const home = resolveHomeDaemon({ recordedUrl: undefined });
    expect(home.kind).toBe("none");
    if (home.kind !== "none") return;
    expect(home.reason).toMatch(TAILNET_ONLY);
    expect(home.reason).toContain("http://127.0.0.1:28999");
    expect(home.reason).toContain(OWN);
    expect(home.reason).not.toMatch(/Daemon not running/);
  });

  it("every 127.0.0.0/8 address is loopback: the home's port means this home's daemon, another port gets the named refusal", () => {
    vi.stubEnv("OPENRIG_URL", `http://127.0.0.2:${String(PORT)}`);
    expect(resolveHomeDaemon({ recordedUrl: undefined })).toEqual({ kind: "explicit", url: OWN });
    vi.stubEnv("OPENRIG_URL", "http://127.255.3.4:28999");
    const home = resolveHomeDaemon({ recordedUrl: undefined });
    expect(home.kind).toBe("none");
    if (home.kind === "none") expect(home.reason).toMatch(TAILNET_ONLY);
    // A control: an address that only starts with 127 is not loopback.
    vi.stubEnv("OPENRIG_URL", "http://127.example.com:28999");
    expect(resolveHomeDaemon({ recordedUrl: undefined })).toEqual({ kind: "explicit", url: "http://127.example.com:28999" });
  });

  it("with no tailnet address on this host, a loopback address is refused with that reason (D6)", () => {
    hostInterfaces.list = [{ address: "127.0.0.1", internal: true, family: "IPv4" }];
    vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${String(PORT)}`);
    const home = resolveHomeDaemon({ recordedUrl: undefined });
    expect(home.kind).toBe("none");
    if (home.kind === "none") expect(home.reason).toMatch(/tailnet address/);
  });

  it("controls: a non-loopback address, a test home and a home that names no daemon keep OPENRIG_URL as given", () => {
    vi.stubEnv("OPENRIG_URL", "http://100.64.0.42:7433");
    expect(resolveHomeDaemon({ recordedUrl: undefined })).toEqual({ kind: "explicit", url: "http://100.64.0.42:7433" });
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:28999");
    vi.stubEnv("OPENRIG_TEST_LISTENER", "loopback");
    expect(resolveHomeDaemon({ recordedUrl: undefined })).toEqual({ kind: "explicit", url: "http://127.0.0.1:28999" });
    vi.stubEnv("OPENRIG_TEST_LISTENER", "");
    vi.stubEnv("OPENRIG_PORT", undefined);
    expect(resolveHomeDaemon({ recordedUrl: undefined })).toEqual({ kind: "explicit", url: "http://127.0.0.1:28999" });
  });
});

describe("06u5 F2: rig commands", () => {
  it("the client dials the tailnet endpoint for a pre-upgrade seat's address", async () => {
    vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${String(PORT)}`);
    const seen: string[] = [];
    const fetchImpl: typeof fetch = (input) => {
      seen.push(input instanceof Request ? input.url : String(input));
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }));
    };
    const client = new DaemonClient(undefined, { fetchImpl });
    expect(client.baseUrl).toBe(OWN);
    await client.get("/api/rigs");
    expect(seen.every((url) => url.startsWith(`${OWN}/`))).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
  });

  it("the client refuses another loopback address before sending, naming the cause", async () => {
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:28999");
    const fetchImpl = vi.fn<typeof fetch>();
    const client = new DaemonClient(undefined, { fetchImpl });
    const error = await client.get("/api/rigs").then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(DaemonConnectionError);
    expect((error as DaemonConnectionError).message).toMatch(TAILNET_ONLY);
    expect((error as DaemonConnectionError).message).not.toMatch(/Daemon not running|names no daemon/);
    expect((error as DaemonConnectionError).provablyNotSent).toBe(true);
    expect((error as DaemonConnectionError).message.match(/Nothing was sent/g)).toHaveLength(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("daemon status probes the tailnet endpoint for a pre-upgrade seat's address", async () => {
    vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${String(PORT)}`);
    const probed: string[] = [];
    const deps = asLifecycleDeps({
      fetch: (url: string) => { probed.push(url); return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: "ok" }) }); },
      readFile: () => null, exists: () => false, isProcessAlive: () => false,
    });
    const status = await getDaemonStatus(deps);
    expect(probed[0]).toBe(`${OWN}/healthz`);
    expect(status).toMatchObject({ state: "running", host: TAILNET, port: PORT });
  });

  it("daemon status for another loopback address probes nothing and names the cause, never 'Daemon not running'", async () => {
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:28999");
    const fetch = vi.fn();
    const status = await getDaemonStatus(asLifecycleDeps({ fetch, readFile: () => null, exists: () => false, isProcessAlive: () => false }));
    expect(fetch).not.toHaveBeenCalled();
    const message = statusGuardMessage(status);
    expect(message.fact).toMatch(TAILNET_ONLY);
    expect(`${message.fact} ${message.consequence} ${message.action}`).not.toMatch(/Daemon not running|rig up|this home names none/);
    expect(`${message.fact} ${message.consequence}`.match(/Nothing was sent/g)).toHaveLength(1);
  });

  it("rig daemon status prints the cause for another loopback address, never 'Daemon stopped'", async () => {
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:28999");
    const fetch = vi.fn();
    const program = new Command();
    program.addCommand(daemonCommand(asLifecycleDeps({ fetch, readFile: () => null, exists: () => false, isProcessAlive: () => false })));
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { out.push(args.join(" ")); });
    await program.parseAsync(["node", "rig", "daemon", "status"]);
    expect(fetch).not.toHaveBeenCalled();
    const printed = out.join("\n");
    expect(printed).not.toContain("Daemon stopped");
    expect(printed).toMatch(/^Daemon not reached: OPENRIG_URL http:\/\/127\.0\.0\.1:28999 is a loopback address, but the daemon listens only on the tailnet/);
    expect(printed).toContain("Unset OPENRIG_URL");
  });
});

describe("06u5 N1: startup-proof's address from OPENRIG_PORT alone", () => {
  // The seat env of a seat launched while the daemon waits for its tailnet address: no OPENRIG_URL, no endpoint file.
  const seatEnv = (extra: Record<string, string> = {}) => ({ OPENRIG_HOME: path.join(scratch, "home"), OPENRIG_PORT: String(PORT), ...extra });

  it("is this home's daemon at its tailnet endpoint, never loopback", () => {
    expect(resolveStartupProofEndpoint({ env: seatEnv() })).toEqual({ baseUrl: OWN });
  });

  it("is none with no tailnet address on this host", () => {
    hostInterfaces.list = [{ address: "127.0.0.1", internal: true, family: "IPv4" }];
    expect(resolveStartupProofEndpoint({ env: seatEnv() })).toBeNull();
  });

  it("controls: OPENRIG_HOST is taken as given, and a test home keeps its loopback test listener", () => {
    expect(resolveStartupProofEndpoint({ env: seatEnv({ OPENRIG_HOST: "100.64.0.42" }) })).toEqual({ baseUrl: `http://100.64.0.42:${String(PORT)}` });
    expect(resolveStartupProofEndpoint({ env: seatEnv({ OPENRIG_TEST_LISTENER: "loopback" }) })).toEqual({ baseUrl: `http://127.0.0.1:${String(PORT)}` });
  });
});

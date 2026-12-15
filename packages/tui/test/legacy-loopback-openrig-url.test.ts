// workspaces-06u5 F2 (verify-sec review 1; CoS ruling 2026-12-04), the TUI half: a seat launched before the tailnet-only daemon keeps
// OPENRIG_URL=http://127.0.0.1:<home port>. The TUI asks the CLI's resolver about OPENRIG_URL (through the CLI module it loads, as
// main.ts does): that address reaches this home's daemon at its tailnet endpoint, and any other loopback address stops the TUI with
// the cause, before anything is sent. --url is still taken as given.
//
// This host's interfaces are a fixture (node:os is mocked); every request goes through a spy, so nothing here can reach a daemon.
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

import * as cliClient from "../../cli/src/client.js";
import { cliHomeTokenTransport, homeTokenDaemonClient } from "../src/daemon-client.js";

const PORT = 28433;
const OWN = `http://100.64.0.7:${String(PORT)}`;
let scratch = "";

/** The CLI's chokepoint as main.ts builds it, from the CLI's own client module (the source, not a fake). */
function cliHome() {
  return cliHomeTokenTransport("/cli/dist/bin-wrapper.js", () => Promise.resolve(cliClient));
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "06u5-f2-tui-"));
  const home = path.join(scratch, "home");
  fs.mkdirSync(home, { recursive: true });
  for (const name of ["OPENRIG_URL", "RIGGED_URL", "OPENRIG_HOST", "RIGGED_HOST", "RIGGED_PORT", "RIGGED_HOME", "OPENRIG_BIND_HOST"]) vi.stubEnv(name, undefined);
  vi.stubEnv("OPENRIG_HOME", home);
  vi.stubEnv("OPENRIG_PORT", String(PORT));
  vi.stubEnv("OPENRIG_TEST_LISTENER", "");
  hostInterfaces.list = [
    { address: "127.0.0.1", internal: true, family: "IPv4" },
    { address: "100.64.0.7", internal: false, family: "IPv4" },
  ];
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("06u5 F2: the TUI and a pre-upgrade OPENRIG_URL", () => {
  it("a loopback address on the home's port reaches this home's daemon at its tailnet endpoint", async () => {
    vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${String(PORT)}`);
    expect(homeTokenDaemonClient(undefined, await cliHome()).baseUrl).toBe(OWN);
  });

  it("another loopback address stops the TUI with the cause, before anything is sent", async () => {
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:28999");
    const home = await cliHome();
    const fetchFor = vi.spyOn(home, "fetchFor");
    expect(() => homeTokenDaemonClient(undefined, home)).toThrow(/the daemon listens only on the tailnet/);
    expect(fetchFor).not.toHaveBeenCalled();
  });

  it("controls: --url is taken as given, and a non-loopback OPENRIG_URL is unchanged", async () => {
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:28999");
    expect(homeTokenDaemonClient("http://127.0.0.1:28999", await cliHome()).baseUrl).toBe("http://127.0.0.1:28999");
    vi.stubEnv("OPENRIG_URL", "http://100.64.9.9:7433");
    expect(homeTokenDaemonClient(undefined, await cliHome()).baseUrl).toBe("http://100.64.9.9:7433");
  });
});

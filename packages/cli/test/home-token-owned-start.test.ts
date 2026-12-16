// workspaces-8m9u: the owned-start health probe (realDeps().fetchOwnedStartup) asks DaemonClient.homeFetch with the listener the
// spawned child reported recorded as a home address, as base's header source did, so the home-token decision for that listener is
// unchanged. Driven through the real closure against a real loopback server; DaemonClient is wrapped only to record its options.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { must } from "./helpers/must.js";

const constructed: { baseUrl: string | undefined; homeAddresses: unknown }[] = [];
vi.mock("../src/client.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/client.js")>();
  class RecordingDaemonClient extends real.DaemonClient {
    constructor(...args: ConstructorParameters<typeof real.DaemonClient>) {
      super(...args);
      constructed.push({ baseUrl: args[0], homeAddresses: args[1]?.homeAddresses });
    }
  }
  return { ...real, DaemonClient: RecordingDaemonClient };
});

afterEach(() => { vi.unstubAllEnvs(); constructed.length = 0; });

it("workspaces-8m9u: the owned-start probe hands the reported listener to the chokepoint as a recorded home address", async () => {
  // workspaces-06u5 (Jim, 2026-12-03: "writes and reads need no token"): the probe carries no token, a leftover variable ignored.
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "synthetic-8m9u-owned-start-leftover");
  const seen: (string | undefined)[] = [];
  const srv = createServer((req, res) => { seen.push(req.headers.authorization); res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  await new Promise<void>((resolve, reject) => srv.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as AddressInfo).port;
  try {
    const { realDeps } = await import("../src/commands/daemon.js");
    const res = await must(realDeps().fetchOwnedStartup, "fetchOwnedStartup")(`http://127.0.0.1:${String(port)}/healthz`);
    expect(res.ok).toBe(true);
    expect(seen).toEqual([undefined]);
    expect(constructed).toHaveLength(1);
    const first = must(constructed[0], "first constructed DaemonClient");
    expect(first.baseUrl).toBe(`http://127.0.0.1:${String(port)}`);
    expect(first.homeAddresses).toMatchObject({ recordedHost: "127.0.0.1", port });
  } finally { srv.closeAllConnections(); await new Promise<void>((resolve) => srv.close(() => { resolve(); })); }
});

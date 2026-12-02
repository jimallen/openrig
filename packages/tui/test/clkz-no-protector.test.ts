import { afterEach, expect, it, vi } from "vitest";
import { homeTokenDaemonClient } from "../src/daemon-client.js";
import { DaemonClient as CliDaemonClient, missingHomeTokenOf } from "../../cli/src/client.js";

afterEach(() => { vi.unstubAllEnvs(); });

// workspaces-8m9u: the TUI adds no credential of its own; the CLI's chokepoint does. A home-token write beyond loopback with no
// connection protection (an injected transport, no ownership check) is refused before anything is sent.
it("refuses a remote credentialed write if connection protection is unavailable", async () => {
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "synthetic");
  const transport = vi.fn<typeof fetch>(() => Promise.resolve(new Response("{}")));
  const HOME = { tailnetAddress: "100.64.7.8", recordedHost: null, port: 7433 };
  const client = homeTokenDaemonClient("http://100.64.7.8:7433", {
    fetchFor: (base) => new CliDaemonClient(base, { homeAddresses: HOME, fetchImpl: transport }).homeFetch(), missingTokenOf: missingHomeTokenOf,
  });
  await expect(client.openTerminal("rig:acme")).rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED", reason: "inspection-unavailable" });
  expect(transport).not.toHaveBeenCalled();
});

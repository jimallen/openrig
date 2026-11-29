// workspaces-8en0: a seat's CLI sends its launch credential (OPENRIG_SEAT_CREDENTIAL) to its own daemon in X-OpenRig-Seat-Credential, and
// never to another host's daemon: a remote that received it would hold a working credential for a seat here. The rule is the home terminal
// token's (client-write-token.test.ts): only an address this home's daemon serves, never a hosts.yaml remote client.
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonClient, remoteDaemonClient } from "../src/client.js";

const CRED = `orseat1_${"q".repeat(43)}`;
const HOME_TAILNET = { tailnetAddress: "100.64.7.8", recordedHost: null, port: 7433 };
afterEach(() => { vi.unstubAllEnvs(); });

function recording(): { seen: Array<string | null>; fetchImpl: typeof fetch } {
  const seen: Array<string | null> = [];
  const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get("x-openrig-seat-credential"));
    return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
  }) as typeof fetch;
  return { seen, fetchImpl };
}

describe("workspaces-8en0: the seat credential goes to this home's daemon only", () => {
  it("every method to this home's daemon carries it", async () => {
    vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", CRED);
    const { seen, fetchImpl } = recording();
    // This recorder stands in for a transport that has already verified ownership.
    const client = new DaemonClient("http://100.64.7.8:7433", { fetchImpl, homeAddresses: HOME_TAILNET,
      connectionOwnership: { ownedByCurrentUser: () => true }, protectFetch: (transport) => transport });
    await client.post("/api/queue/create", {});
    await client.get("/api/queue/list");
    await client.post("/api/mission-control/action", {}, { headers: { authorization: "Bearer operator-value" } });
    expect(seen).toEqual([CRED, CRED, CRED]);
  });

  it("an address this home's daemon does not serve, or another port, gets none", async () => {
    vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", CRED);
    const { seen, fetchImpl } = recording();
    await new DaemonClient("http://203.0.113.9:7433", { fetchImpl, homeAddresses: HOME_TAILNET }).post("/api/queue/create", {});
    await new DaemonClient("http://100.64.7.8:7434", { fetchImpl, homeAddresses: HOME_TAILNET }).post("/api/queue/create", {});
    expect(seen).toEqual([null, null]);
  });

  it("a hosts.yaml remote client never carries it", async () => {
    vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", CRED);
    const { seen, fetchImpl } = recording();
    await remoteDaemonClient((url) => new DaemonClient(url, { fetchImpl }), "http://100.64.9.9:7433", "self-host").post("/api/queue/create", {});
    await remoteDaemonClient((url) => new DaemonClient(url, { fetchImpl, homeAddresses: HOME_TAILNET }), "http://100.64.7.8:7433", "self-host").post("/api/queue/create", {});
    expect(seen).toEqual([null, null]);
  });

  it("control: outside a seat (no credential in the environment) nothing is sent", async () => {
    const { seen, fetchImpl } = recording();
    await new DaemonClient("http://100.64.7.8:7433", { fetchImpl, homeAddresses: HOME_TAILNET }).post("/api/queue/create", {});
    expect(seen).toEqual([null]);
  });
});

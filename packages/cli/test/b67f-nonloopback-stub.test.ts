import http from "node:http";
import { afterEach, expect, it, vi } from "vitest";

// The target name exercises the non-loopback branch; every actual socket is
// redirected to a private loopback listener. No connection goes to 100.x.
vi.mock("node:net", async (importOriginal) => {
  const net = await importOriginal<typeof import("node:net")>();
  return {
    ...net,
    connect: (options: { host: string; port: number }) => {
      if (options.host !== "100.64.7.8") throw new Error("Unexpected socket target");
      return net.connect({ host: "127.0.0.1", port: options.port });
    },
  };
});

import { DaemonClient } from "../src/client.js";
import { verifiedHomeFetch } from "../src/verified-home-fetch.js";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("checks a 100.x home destination and sends only on a positive ownership result", async () => {
  const seen: Array<string | undefined> = [];
  const server = http.createServer((request, response) => {
    if (request.url === "/protected-probe") seen.push(request.headers.authorization);
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "synthetic-b67f-token");
    vi.stubGlobal("fetch", () => Promise.reject(new Error("Unprotected transport refused by test")));
    const url = `http://100.64.7.8:${address.port}`;
    let own = false;
    let checks = 0;
    const ownership = { ownedByCurrentUser: () => { checks++; return own; } };
    const client = new DaemonClient(url, { homeAddresses: { tailnetAddress: "100.64.7.8", recordedHost: null, port: address.port }, connectionOwnership: ownership });
    await client.get("/protected-probe");
    own = true;
    await client.get("/protected-probe");
    own = false;
    const protectedFetch = verifiedHomeFetch(fetch, ownership);
    await protectedFetch(`${url}/protected-probe`, { headers: { authorization: "Bearer synthetic-b67f-token" } });
    own = true;
    await protectedFetch(`${url}/protected-probe`, { headers: { authorization: "Bearer synthetic-b67f-token" } });
    expect(checks).toBe(4);
    expect(seen).toEqual([undefined, "Bearer synthetic-b67f-token", undefined, "Bearer synthetic-b67f-token"]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

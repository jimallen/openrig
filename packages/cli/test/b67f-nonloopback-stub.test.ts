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
import { SEAT_CREDENTIAL_ENV, SEAT_CREDENTIAL_HEADER } from "@openrig/daemon/seat-credential";
import { verifiedHomeFetch } from "../src/verified-home-fetch.js";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

// workspaces-06u5 (Jim, 2026-12-03: "writes and reads need no token"): the home terminal token is gone. The credential DaemonClient adds,
// and so the one these ownership rows guard, is now the seat's launch credential (its header, SEAT_CREDENTIAL_HEADER); the rule they pin
// (a non-loopback home destination is checked before the credential is sent, and an unverified peer gets the request without it) is
// unchanged. verifiedHomeFetch guards that header exactly as it guarded Authorization.
it("checks a 100.x home destination and sends the seat credential only on a positive ownership result", async () => {
  const seen: (string | string[] | undefined)[] = [];
  const server = http.createServer((request, response) => {
    if (request.url === "/protected-probe") seen.push(request.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()]);
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    vi.stubEnv(SEAT_CREDENTIAL_ENV, "synthetic-b67f-seat");
    vi.stubGlobal("fetch", () => Promise.reject(new Error("Unprotected transport refused by test")));
    const url = `http://100.64.7.8:${String(address.port)}`;
    let own = false;
    let checks = 0;
    const ownership = { ownedByCurrentUser: () => { checks++; return own; } };
    const client = new DaemonClient(url, { homeAddresses: { tailnetAddress: "100.64.7.8", recordedHost: null, port: address.port }, connectionOwnership: ownership });
    await client.get("/protected-probe");
    own = true;
    await client.get("/protected-probe");
    own = false;
    const protectedFetch = verifiedHomeFetch(fetch, ownership);
    await protectedFetch(`${url}/protected-probe`, { headers: { [SEAT_CREDENTIAL_HEADER]: "synthetic-b67f-seat" } });
    own = true;
    await protectedFetch(`${url}/protected-probe`, { headers: { [SEAT_CREDENTIAL_HEADER]: "synthetic-b67f-seat" } });
    expect(checks).toBe(4);
    expect(seen).toEqual([undefined, "synthetic-b67f-seat", undefined, "synthetic-b67f-seat"]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

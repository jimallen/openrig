import http from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { SEAT_CREDENTIAL_ENV, SEAT_CREDENTIAL_HEADER } from "@openrig/daemon/seat-credential";
import { verifiedHomeFetch } from "../src/verified-home-fetch.js";

afterEach(() => vi.unstubAllEnvs());

// workspaces-06u5 (Jim, 2026-12-03: "writes and reads need no token"): the home terminal token is gone. The credential DaemonClient adds,
// and so the one these ownership rows guard, is now the seat's launch credential (its header, SEAT_CREDENTIAL_HEADER); the rule they pin
// (a non-loopback home destination is checked before the credential is sent, and an unverified peer gets the request without it) is
// unchanged. verifiedHomeFetch guards that header exactly as it guarded Authorization.
it("checks a non-loopback-classified home host before sending its seat credential", async () => {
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
    // This host resolves to loopback but the policy classifies its spelling as non-loopback;
    // recordedHost makes it a permitted home destination without binding a public interface.
    const url = `http://localhost.:${String(address.port)}`;
    vi.stubEnv(SEAT_CREDENTIAL_ENV, "synthetic-b67f-seat");
    let own = false;
    const homeAddresses = { tailnetAddress: null, recordedHost: "localhost.", port: address.port };
    const client = new DaemonClient(url, { homeAddresses, connectionOwnership: { ownedByCurrentUser: () => own } });
    await client.get("/protected-probe");
    own = true;
    await client.get("/protected-probe");
    own = false;
    const protectedFetch = verifiedHomeFetch(fetch, { ownedByCurrentUser: () => own });
    await protectedFetch(`${url}/protected-probe`, { headers: { [SEAT_CREDENTIAL_HEADER]: "synthetic-b67f-seat" } });
    own = true;
    await protectedFetch(`${url}/protected-probe`, { headers: { [SEAT_CREDENTIAL_HEADER]: "synthetic-b67f-seat" } });
    expect(seen).toEqual([undefined, "synthetic-b67f-seat", undefined, "synthetic-b67f-seat"]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

it("does not hand the seat credential to an opaque injected fetch", async () => {
  const seen: (string | null)[] = [];
  vi.stubEnv(SEAT_CREDENTIAL_ENV, "synthetic-b67f-seat");
  const fetchImpl: typeof fetch = (input, init) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (href.endsWith("/protected-probe")) seen.push(new Headers(init?.headers).get(SEAT_CREDENTIAL_HEADER));
    return Promise.resolve(new Response("{}", { headers: { "content-type": "application/json" } }));
  };
  const client = new DaemonClient("http://127.0.0.1:7433", { fetchImpl, homeAddresses: { tailnetAddress: null, recordedHost: null, port: null } });
  await client.get("/protected-probe");
  expect(seen).toEqual([null]);
});

it("requires both an ownership port and an explicitly protected injected transport", async () => {
  const seen: (string | null)[] = [];
  vi.stubEnv(SEAT_CREDENTIAL_ENV, "synthetic-b67f-seat");
  const fetchImpl: typeof fetch = (input, init) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (href.endsWith("/protected-probe")) seen.push(new Headers(init?.headers).get(SEAT_CREDENTIAL_HEADER));
    return Promise.resolve(new Response("{}", { headers: { "content-type": "application/json" } }));
  };
  const homeAddresses = { tailnetAddress: null, recordedHost: null, port: null };
  const protectFetch = (transport: typeof fetch): typeof fetch => transport; // in-memory test double, no network
  await new DaemonClient("http://127.0.0.1:7433", { fetchImpl, protectFetch, homeAddresses }).get("/protected-probe");
  await new DaemonClient("http://127.0.0.1:7433", { fetchImpl, protectFetch, homeAddresses, connectionOwnership: { ownedByCurrentUser: () => true } }).get("/protected-probe");
  expect(seen).toEqual([null, "synthetic-b67f-seat"]);
});

it("rechecks a same-origin redirect for a non-loopback-classified home host", async () => {
  const seen: { path: string | undefined; credential: string | string[] | undefined }[] = [];
  const server = http.createServer((request, response) => {
    seen.push({ path: request.url, credential: request.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()] });
    if (request.url === "/redirect-probe") { response.writeHead(302, { location: "/redirect-final" }); response.end(); }
    else { response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); }
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    let checks = 0;
    const guarded = verifiedHomeFetch(fetch, { ownedByCurrentUser: () => { checks++; return false; } });
    const response = await guarded(`http://localhost.:${String(address.port)}/redirect-probe`, { headers: { [SEAT_CREDENTIAL_HEADER]: "synthetic-b67f-seat" } });
    expect(response.status).toBe(200);
    expect(checks).toBe(2);
    expect(seen).toEqual([{ path: "/redirect-probe", credential: undefined }, { path: "/redirect-final", credential: undefined }]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

it("does not use a supplied protector with global fetch unless ownership is also injected", async () => {
  const server = http.createServer((_request, response) => { response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    vi.stubEnv(SEAT_CREDENTIAL_ENV, "synthetic-b67f-seat");
    const protector = vi.fn((transport: typeof fetch): typeof fetch => transport);
    const client = new DaemonClient(`http://127.0.0.1:${String(address.port)}`, { protectFetch: protector, homeAddresses: { tailnetAddress: null, recordedHost: null, port: null } });
    expect((await client.get("/protected-probe")).status).toBe(200);
    expect(protector).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

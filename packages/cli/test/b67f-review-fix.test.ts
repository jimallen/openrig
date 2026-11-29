import http from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { verifiedHomeFetch } from "../src/verified-home-fetch.js";

afterEach(() => vi.unstubAllEnvs());

it("checks a non-loopback-classified home host before sending its token", async () => {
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
    // This host resolves to loopback but the policy classifies its spelling as non-loopback;
    // recordedHost makes it a permitted home destination without binding a public interface.
    const url = `http://localhost.:${address.port}`;
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "synthetic-b67f-token");
    let own = false;
    const homeAddresses = { tailnetAddress: null, recordedHost: "localhost.", port: address.port };
    const client = new DaemonClient(url, { homeAddresses, connectionOwnership: { ownedByCurrentUser: () => own } });
    await client.get("/protected-probe");
    own = true;
    await client.get("/protected-probe");
    own = false;
    const protectedFetch = verifiedHomeFetch(fetch, { ownedByCurrentUser: () => own });
    await protectedFetch(`${url}/protected-probe`, { headers: { authorization: "Bearer synthetic-b67f-token" } });
    own = true;
    await protectedFetch(`${url}/protected-probe`, { headers: { authorization: "Bearer synthetic-b67f-token" } });
    expect(seen).toEqual([undefined, "Bearer synthetic-b67f-token", undefined, "Bearer synthetic-b67f-token"]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

it("does not hand the home token to an opaque injected fetch", async () => {
  const seen: Array<string | null> = [];
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "synthetic-b67f-token");
  const fetchImpl: typeof fetch = (input, init) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (href.endsWith("/protected-probe")) seen.push(new Headers(init?.headers).get("authorization"));
    return Promise.resolve(new Response("{}", { headers: { "content-type": "application/json" } }));
  };
  const client = new DaemonClient("http://127.0.0.1:7433", { fetchImpl, homeAddresses: { tailnetAddress: null, recordedHost: null, port: null } });
  await client.get("/protected-probe");
  expect(seen).toEqual([null]);
});

it("requires both an ownership port and an explicitly protected injected transport", async () => {
  const seen: Array<string | null> = [];
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "synthetic-b67f-token");
  const fetchImpl: typeof fetch = (input, init) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (href.endsWith("/protected-probe")) seen.push(new Headers(init?.headers).get("authorization"));
    return Promise.resolve(new Response("{}", { headers: { "content-type": "application/json" } }));
  };
  const homeAddresses = { tailnetAddress: null, recordedHost: null, port: null };
  const protectFetch = (transport: typeof fetch): typeof fetch => transport; // in-memory test double, no network
  await new DaemonClient("http://127.0.0.1:7433", { fetchImpl, protectFetch, homeAddresses }).get("/protected-probe");
  await new DaemonClient("http://127.0.0.1:7433", { fetchImpl, protectFetch, homeAddresses, connectionOwnership: { ownedByCurrentUser: () => true } }).get("/protected-probe");
  expect(seen).toEqual([null, "Bearer synthetic-b67f-token"]);
});

it("rechecks a same-origin redirect for a non-loopback-classified home host", async () => {
  const seen: Array<{ path: string | undefined; authorization: string | undefined }> = [];
  const server = http.createServer((request, response) => {
    seen.push({ path: request.url, authorization: request.headers.authorization });
    if (request.url === "/redirect-probe") { response.writeHead(302, { location: "/redirect-final" }); response.end(); }
    else { response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); }
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    let checks = 0;
    const guarded = verifiedHomeFetch(fetch, { ownedByCurrentUser: () => { checks++; return false; } });
    const response = await guarded(`http://localhost.:${address.port}/redirect-probe`, { headers: { authorization: "Bearer synthetic-b67f-token" } });
    expect(response.status).toBe(200);
    expect(checks).toBe(2);
    expect(seen).toEqual([{ path: "/redirect-probe", authorization: undefined }, { path: "/redirect-final", authorization: undefined }]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

it("does not use a supplied protector with global fetch unless ownership is also injected", async () => {
  const server = http.createServer((_request, response) => { response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "synthetic-b67f-token");
    const protector = vi.fn((transport: typeof fetch): typeof fetch => transport);
    const client = new DaemonClient(`http://127.0.0.1:${address.port}`, { protectFetch: protector, homeAddresses: { tailnetAddress: null, recordedHost: null, port: null } });
    expect((await client.get("/protected-probe")).status).toBe(200);
    expect(protector).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

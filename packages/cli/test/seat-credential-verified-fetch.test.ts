import http from "node:http";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { verifiedHomeFetch } from "../src/verified-home-fetch.js";
import { answersPeerProof } from "./helpers/peer-proof-daemon.js";

afterEach(() => vi.unstubAllEnvs());
const credential = "orseat1_" + "A".repeat(43);
async function listen(handler: http.RequestListener): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP listener");
  return { server, url: `http://127.0.0.1:${String(address.port)}` };
}
async function close(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
}

it.each([false, true])("sends the seat credential on loopback without ownership inspection; owned=%s", async (owned) => {
  let seen: string | undefined;
  const { server, url } = await listen((request, response) => {
    if (answersPeerProof(request, response, credential)) return;
    seen = request.headers["x-openrig-seat-credential"] as string | undefined;
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  try {
    vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", credential);
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "");
    vi.stubEnv("OPENRIG_HOME", join(tmpdir(), `openrig-f2-absent-${randomUUID()}`));
    const client = new DaemonClient(url, { homeAddresses: { tailnetAddress: null, recordedHost: null, port: null }, connectionOwnership: { ownedByCurrentUser: () => owned } });
    await client.get("/probe");
    expect(seen).toBe(credential);
  } finally { await close(server); }
});

it("sends the seat credential on loopback with caller Authorization", async () => {
  let seen: string | undefined;
  const { server, url } = await listen((request, response) => {
    if (answersPeerProof(request, response, credential)) return;
    seen = request.headers["x-openrig-seat-credential"] as string | undefined;
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  try {
    vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", credential);
    const client = new DaemonClient(url, { homeAddresses: { tailnetAddress: null, recordedHost: null, port: null }, connectionOwnership: { ownedByCurrentUser: () => false } });
    await client.get("/probe", { headers: { Authorization: "Bearer supplied" } });
    expect(seen).toBe(credential);
  } finally { await close(server); }
});

it("does not send a seat credential through an opaque transport without an ownership verifier", async () => {
  let seen: string | null = null;
  vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", credential);
  const fetchImpl = ((_input: string | URL | Request, init?: RequestInit) => {
    seen = new Headers(init?.headers).get("x-openrig-seat-credential");
    return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
  }) as typeof fetch;
  const client = new DaemonClient("http://127.0.0.1:7433", { fetchImpl, homeAddresses: { tailnetAddress: null, recordedHost: null, port: null } });
  await client.get("/probe");
  expect(seen).toBeNull();
});

it("strips a seat credential on a cross-origin redirect even with no bearer", async () => {
  let destination: string | undefined;
  const target = await listen((request, response) => { destination = request.headers["x-openrig-seat-credential"] as string | undefined; response.writeHead(200).end("ok"); });
  const source = await listen((request, response) => { if (!answersPeerProof(request, response, credential)) response.writeHead(302, { location: `${target.url}/final` }).end(); });
  try {
    const fetchProtected = verifiedHomeFetch(fetch, { ownedByCurrentUser: () => true });
    expect((await fetchProtected(`${source.url}/start`, { headers: { "X-OpenRig-Seat-Credential": credential } })).status).toBe(200);
    expect(destination).toBeUndefined();
  } finally { await close(source.server); await close(target.server); }
});

it("keeps a seat credential on an owned same-origin redirect", async () => {
  let destination: string | undefined;
  const source = await listen((request, response) => {
    if (answersPeerProof(request, response, credential)) return;
    if (request.url === "/start") response.writeHead(302, { location: "/final" }).end();
    else { destination = request.headers["x-openrig-seat-credential"] as string | undefined; response.writeHead(200).end("ok"); }
  });
  try {
    const fetchProtected = verifiedHomeFetch(fetch, { ownedByCurrentUser: () => true });
    expect((await fetchProtected(`${source.url}/start`, { headers: { "X-OpenRig-Seat-Credential": credential } })).status).toBe(200);
    expect(destination).toBe(credential);
  } finally { await close(source.server); }
});

it("retains a seat credential on a same-origin loopback redirect without ownership checks", async () => {
  let destination: string | undefined;
  let checks = 0;
  const source = await listen((request, response) => {
    if (answersPeerProof(request, response, credential)) return;
    if (request.url === "/start") response.writeHead(302, { location: "/final" }).end();
    else { destination = request.headers["x-openrig-seat-credential"] as string | undefined; response.writeHead(200).end("ok"); }
  });
  try {
    const fetchProtected = verifiedHomeFetch(fetch, { ownedByCurrentUser: () => ++checks === 1 });
    expect((await fetchProtected(`${source.url}/start`, { headers: { "X-OpenRig-Seat-Credential": credential } })).status).toBe(200);
    expect(checks).toBe(0);
    expect(destination).toBe(credential);
  } finally { await close(source.server); }
});

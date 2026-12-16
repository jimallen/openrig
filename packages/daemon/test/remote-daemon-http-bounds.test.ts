// The shared transport's per-call options, used by usage across hosts: a byte bound on the answer, redirects not
// followed (and their bodies not read). All are off unless a call asks, so
// every other remote command keeps today's behaviour (the default cases below, beside remote-daemon-http.test.ts
// unchanged).
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nodeRemoteDaemonClient, remoteJsonRequest } from "../src/adapters/remote-daemon-http.js";
import type { HttpHostEntry } from "../src/domain/hosts/hosts-registry-reader.js";

const servers: http.Server[] = [];
async function serve(handler: http.RequestListener): Promise<HttpHostEntry> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => { resolve(); }));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected a TCP listener");
  return { id: "h", transport: "http", url: `http://127.0.0.1:${String(address.port)}` };
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => { resolve(); }); })));
});

const json = (body: unknown, chunked = false): http.RequestListener => (_req, res) => {
  const text = JSON.stringify(body);
  res.writeHead(200, { "content-type": "application/json", ...(chunked ? {} : { "content-length": Buffer.byteLength(text) }) });
  if (!chunked) { res.end(text); return; }
  // No content-length: the bound must hold while streaming.
  for (let i = 0; i < text.length; i += 1024) res.write(text.slice(i, i + 1024));
  res.end();
};

describe("maxBytes", () => {
  it("an answer within the bound is read and parsed as before", async () => {
    const host = await serve(json({ ok: 1 }));
    expect(await remoteJsonRequest(host, "/x", { method: "GET", timeoutMs: 2_000, maxBytes: 100 })).toEqual({ ok: true, status: 200, payload: { ok: 1 } });
  });

  it("over the bound, by its declared length or while streaming, is a failure that is never parsed", async () => {
    for (const chunked of [false, true]) {
      const host = await serve(json({ pad: "x".repeat(10_000) }, chunked));
      expect(await remoteJsonRequest(host, "/x", { method: "GET", timeoutMs: 2_000, maxBytes: 4_096 })).toEqual({
        ok: false, kind: "network", status: 200, tooLarge: true, detail: "answer larger than 4096 bytes",
      });
    }
  });

  it("absent, there is no bound (today's default)", async () => {
    const host = await serve(json({ pad: "x".repeat(10_000) }, true));
    const res = await remoteJsonRequest(host, "/x", { method: "GET", timeoutMs: 2_000 });
    expect(res.ok && (res.payload as { pad: string }).pad.length).toBe(10_000);
  });
});

describe("redirect", () => {
  it("manual: a 3xx comes back as an http failure and the target sees nothing; absent: followed as before", async () => {
    const seen: string[] = [];
    const target = await serve((req, res) => { seen.push(`${req.method ?? "undefined"} ${req.url ?? "undefined"}`); json({ reached: true })(req, res); });
    const relay = await serve((req, res) => { res.writeHead(307, { Location: `${target.url}${req.url ?? "undefined"}` }); res.end(); });
    const manual = await remoteJsonRequest(relay, "/api/provider/usage/refresh", { method: "POST", body: { provider: "codex" }, timeoutMs: 2_000, redirect: "manual" });
    expect(manual).toMatchObject({ ok: false, kind: "http", status: 307 });
    expect(seen).toEqual([]);
    const followed = await remoteJsonRequest(relay, "/x", { method: "GET", timeoutMs: 2_000 });
    expect(followed).toEqual({ ok: true, status: 200, payload: { reached: true } });
    expect(seen).toEqual(["GET /x"]);
  });
});

describe("manual redirect body", () => {
  it("manual: a 3xx whose body never finishes is classified at once, without reading the body", async () => {
    const relay = await serve((_req, res) => { res.writeHead(307, { Location: "http://127.0.0.1:9/x", "content-type": "application/json" }); res.write("{"); });
    const started = Date.now();
    expect(await remoteJsonRequest(relay, "/x", { method: "GET", timeoutMs: 2_000, redirect: "manual" })).toEqual({ ok: false, kind: "http", status: 307, detail: "" });
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

// workspaces-06u5 (Jim, 2026-12-03: "Trust the tailnet"): the daemon-to-daemon transport sends no Authorization, whatever a host
// entry was written with and whatever the environment holds. (This replaces the resolvedBearer and ilu0 slice 4 rows: there is no
// bearer to resolve, hand over or read from an environment.)
describe("no bearer goes out (workspaces-06u5)", () => {
  it("the production client sends no Authorization, even with a token in the process environment", async () => {
    vi.stubEnv("ILU0_S4_PROD_TOKEN", "from-process-prod");
    vi.stubEnv("OPENRIG_AUTH_BEARER_TOKEN", "from-process-operator");
    try {
      const seen: (string | undefined)[] = [];
      const host = await serve((req, res) => { seen.push(req.headers.authorization); json({ ok: 1 })(req, res); });
      expect((await nodeRemoteDaemonClient().requestJson({ ...host }, "/x", { method: "GET", timeoutMs: 2_000 })).ok).toBe(true);
      expect((await nodeRemoteDaemonClient().requestRaw({ ...host }, "/x", { timeoutMs: 2_000 })).ok).toBe(true);
      expect((await remoteJsonRequest({ ...host }, "/x", { method: "POST", body: {}, timeoutMs: 2_000 })).ok).toBe(true);
      expect(seen).toEqual([undefined, undefined, undefined]);
    } finally { vi.unstubAllEnvs(); }
  });
});

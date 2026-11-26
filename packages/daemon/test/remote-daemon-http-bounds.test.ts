// The shared transport's per-call options, used by usage across hosts: a byte bound on the answer, redirects not
// followed (and their bodies not read), and a bearer resolution the caller made. All are off unless a call asks, so
// every other remote command keeps today's behaviour (the default cases below, beside remote-daemon-http.test.ts
// unchanged).
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nodeRemoteDaemonClient, remoteJsonRequest, resolveBearer } from "../src/adapters/remote-daemon-http.js";
import type { HttpHostEntry } from "../src/domain/hosts/hosts-registry-reader.js";

const servers: http.Server[] = [];
async function serve(handler: http.RequestListener): Promise<HttpHostEntry> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { id: "h", transport: "http", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()); })));
});

const json = (body: unknown, chunked = false): http.RequestListener => (_req, res) => {
  const text = JSON.stringify(body);
  res.writeHead(200, { "content-type": "application/json", ...(chunked ? {} : { "content-length": Buffer.byteLength(text) }) });
  if (!chunked) return res.end(text);
  // No content-length: the bound must hold while streaming.
  for (let i = 0; i < text.length; i += 1024) res.write(text.slice(i, i + 1024));
  res.end();
};

describe("maxBytes", () => {
  it("an answer within the bound is read and parsed as before", async () => {
    const host = await serve(json({ ok: 1 }));
    expect(await remoteJsonRequest(host, "/x", { credentialFiles: NO_CREDENTIAL_FILES, env: {}, method: "GET", timeoutMs: 2_000, maxBytes: 100 })).toEqual({ ok: true, status: 200, payload: { ok: 1 } });
  });

  it("over the bound, by its declared length or while streaming, is a failure that is never parsed", async () => {
    for (const chunked of [false, true]) {
      const host = await serve(json({ pad: "x".repeat(10_000) }, chunked));
      expect(await remoteJsonRequest(host, "/x", { credentialFiles: NO_CREDENTIAL_FILES, env: {}, method: "GET", timeoutMs: 2_000, maxBytes: 4_096 })).toEqual({
        ok: false, kind: "network", status: 200, tooLarge: true, detail: "answer larger than 4096 bytes",
      });
    }
  });

  it("absent, there is no bound (today's default)", async () => {
    const host = await serve(json({ pad: "x".repeat(10_000) }, true));
    const res = await remoteJsonRequest(host, "/x", { credentialFiles: NO_CREDENTIAL_FILES, env: {}, method: "GET", timeoutMs: 2_000 });
    expect(res.ok && (res.payload as { pad: string }).pad.length).toBe(10_000);
  });
});

describe("redirect", () => {
  it("manual: a 3xx comes back as an http failure and the target sees nothing; absent: followed as before", async () => {
    const seen: string[] = [];
    const target = await serve((req, res) => { seen.push(`${req.method} ${req.url}`); json({ reached: true })(req, res); });
    const relay = await serve((req, res) => { res.writeHead(307, { Location: `${target.url}${req.url}` }); res.end(); });
    const manual = await remoteJsonRequest(relay, "/api/provider/usage/refresh", { credentialFiles: NO_CREDENTIAL_FILES, env: {}, method: "POST", body: { provider: "codex" }, timeoutMs: 2_000, redirect: "manual" });
    expect(manual).toMatchObject({ ok: false, kind: "http", status: 307 });
    expect(seen).toEqual([]);
    const followed = await remoteJsonRequest(relay, "/x", { credentialFiles: NO_CREDENTIAL_FILES, env: {}, method: "GET", timeoutMs: 2_000 });
    expect(followed).toEqual({ ok: true, status: 200, payload: { reached: true } });
    expect(seen).toEqual(["GET /x"]);
  });
});

describe("manual redirect body", () => {
  it("manual: a 3xx whose body never finishes is classified at once, without reading the body", async () => {
    const relay = await serve((_req, res) => { res.writeHead(307, { Location: "http://127.0.0.1:9/x", "content-type": "application/json" }); res.write("{"); });
    const started = Date.now();
    expect(await remoteJsonRequest(relay, "/x", { credentialFiles: NO_CREDENTIAL_FILES, env: {}, method: "GET", timeoutMs: 2_000, redirect: "manual" })).toEqual({ ok: false, kind: "http", status: 307, detail: "" });
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("resolvedBearer", () => {
  it("sends the caller's resolution instead of resolving again; absent, resolves as before", async () => {
    const seen: Array<string | undefined> = [];
    const host = await serve((req, res) => { seen.push(req.headers.authorization); json({ ok: 1 })(req, res); });
    const env: Record<string, string | undefined> = { XB: "token-one" };
    const withEnv = { ...host, bearer_env: "XB" };
    const resolved = resolveBearer(withEnv, { credentialFiles: NO_CREDENTIAL_FILES, env });
    env["XB"] = "token-two";
    await remoteJsonRequest(withEnv, "/x", { credentialFiles: NO_CREDENTIAL_FILES, method: "GET", timeoutMs: 2_000, env, resolvedBearer: resolved });
    await remoteJsonRequest(withEnv, "/x", { credentialFiles: NO_CREDENTIAL_FILES, method: "GET", timeoutMs: 2_000, env });
    expect(seen).toEqual(["Bearer token-one", "Bearer token-two"]);
  });

  it("an unresolvable resolution is the transport's own bearer failure, and nothing is sent", async () => {
    const seen: string[] = [];
    const host = await serve((req, res) => { seen.push(String(req.url)); json({})(req, res); });
    const withEnv = { ...host, bearer_env: "XB_UNSET" };
    const resolved = resolveBearer(withEnv, { credentialFiles: NO_CREDENTIAL_FILES, env: {} });
    expect(await remoteJsonRequest(withEnv, "/x", { credentialFiles: NO_CREDENTIAL_FILES, env: {}, method: "GET", timeoutMs: 2_000, resolvedBearer: resolved }))
      .toEqual(await remoteJsonRequest(withEnv, "/x", { credentialFiles: NO_CREDENTIAL_FILES, method: "GET", timeoutMs: 2_000, env: {} }));
    expect(seen).toEqual([]);
  });
});

describe("the environment the bearer is read from (workspaces-ilu0 slice 4)", () => {
  it("resolveBearer reads the environment it is handed, never the process", () => {
    vi.stubEnv("ILU0_S4_TOKEN", "from-process");
    try {
      const host: HttpHostEntry = { id: "h", transport: "http", url: "http://127.0.0.1:1", bearer_env: "ILU0_S4_TOKEN" };
      expect(resolveBearer(host, { credentialFiles: NO_CREDENTIAL_FILES, env: { ILU0_S4_TOKEN: "from-handed-env" } })).toEqual({ ok: true, token: "from-handed-env" });
      expect(resolveBearer(host, { credentialFiles: NO_CREDENTIAL_FILES, env: {} }).ok).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });

  it("the production client (nodeRemoteDaemonClient) hands the process environment to the bearer", async () => {
    vi.stubEnv("ILU0_S4_PROD_TOKEN", "from-process-prod");
    try {
      const seen: Array<string | undefined> = [];
      const host = await serve((req, res) => { seen.push(req.headers.authorization); json({ ok: 1 })(req, res); });
      const result = await nodeRemoteDaemonClient().requestJson({ ...host, bearer_env: "ILU0_S4_PROD_TOKEN" }, "/x", { method: "GET", timeoutMs: 2_000 });
      expect(result.ok).toBe(true);
      expect(seen).toEqual(["Bearer from-process-prod"]);
    } finally { vi.unstubAllEnvs(); }
  });
});

// OPR.0.4.4.15 — the shared daemon→daemon transport core (arch cell 1).
//
// The bounded-abort discipline lives HERE now (one deadline through request
// AND body — the G-R2B1-1 class closed structurally for every consumer);
// remote-up-leaf's own tests keep pinning its shipped error strings, which
// proves the consumer formatting; these tests pin the structured result.

import { nodeCredentialFileReader } from "../src/adapters/node-credential-file-reader.js";
import { describe, it, expect } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { Hono } from "hono";
import { remoteUpLeaf } from "../src/domain/topology/remote-up-leaf.js";
import { hostReadThrough } from "../src/middleware/host-read-through.js";
import { remoteJsonRequest as realRemoteJsonRequest, remoteRawRequest as realRemoteRawRequest, contextRemoteDaemonClient, HttpRemoteDaemonClient } from "../src/adapters/remote-daemon-http.js";
import type { RemoteJsonFailure, RemoteRawResult } from "../src/adapters/remote-daemon-http.js";
import { validateHostRegistry, resolveHost } from "../src/domain/hosts/hosts-registry-reader.js";
import { fakeCredentialProtection } from "./helpers/xow7-protection.js";
import { LOCAL_HOST_ID, hostsCovered } from "../src/domain/hosts/fanout-contract.js";
import type { AggregatedPayload } from "../src/domain/hosts/fanout-contract.js";
import type { HttpHostEntry } from "../src/domain/hosts/hosts-registry-reader.js";

it("types body timeouts and HTTP refusals as carrying a status", () => {
  const jsonBodyMissing: { ok: false; kind: "timeout"; phase: "body"; detail: string } extends RemoteJsonFailure ? false : true = true;
  const rawBodyMissing: { ok: false; kind: "timeout"; phase: "body"; detail: string } extends RemoteRawResult ? false : true = true;
  const httpMissing: { ok: false; kind: "http"; detail: string } extends RemoteJsonFailure ? false : true = true;
  const requestWithoutStatus: { ok: false; kind: "timeout"; phase: "request"; detail: string } extends RemoteJsonFailure ? true : false = true;
  const unphasedWithoutStatus: { ok: false; kind: "timeout"; detail: string } extends RemoteRawResult ? true : false = true;
  const networkWithoutStatus: { ok: false; kind: "network"; detail: string } extends RemoteJsonFailure ? true : false = true;
  expect([jsonBodyMissing, rawBodyMissing, httpMissing, requestWithoutStatus, unphasedWithoutStatus, networkWithoutStatus]).toEqual([true, true, true, true, true, true]);
});

const remoteJsonRequest: typeof realRemoteJsonRequest = (host, path, opts) =>
  realRemoteJsonRequest(host, path, opts.fetchImpl ? { ...opts, protection: fakeCredentialProtection } : opts);
const remoteRawRequest: typeof realRemoteRawRequest = (host, path, opts) =>
  realRemoteRawRequest(host, path, opts.fetchImpl ? { ...opts, protection: fakeCredentialProtection } : opts);

const HOST: HttpHostEntry = { id: "vps-b", transport: "http", url: "http://vps-b:7433/" };

function fetchStub(status: number, payload?: unknown, capture?: { url?: string; init?: RequestInit | undefined }) {
  return ((url: string | URL | Request, init?: RequestInit) => {
    if (capture) {
      capture.url = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      capture.init = init;
    }
    return Promise.resolve(new Response(payload === undefined ? "not-json" : JSON.stringify(payload), {
      status,
      headers: { "Content-Type": "application/json" },
    }));
  }) as typeof fetch;
}

describe("typed remote-host capabilities", () => {
  it.each([
    ["read-attention", "read timed out: response headers arrived (HTTP 503) but the body never completed"],
    ["read-composed-rig", "fleet read budget exhausted: response headers arrived (HTTP 503) but the body never completed"],
    ["read-provider-status", "read timed out: response headers arrived (HTTP 503) but the body never completed"],
    ["read-provider-settings", "read timed out: response headers arrived (HTTP 503) but the body never completed"],
  ] as const)("keeps the %s body-timeout diagnostic", async (kind, diagnostic) => {
    const fetchImpl: typeof fetch = () => Promise.resolve(new Response(new ReadableStream({ start() {} }), { status: 503 }));
    const client = new HttpRemoteDaemonClient({ fetchImpl, protection: fakeCredentialProtection });
    expect(await client.exchange(HOST, { kind, deadlineMs: 20 })).toEqual({ ok: false, kind: "timeout", diagnostic });
  });
  it("returns one opaque diagnostic with typed failure reasons and no wire phase or duplicate text slots", async () => {
    const refused = await new HttpRemoteDaemonClient({ fetchImpl: fetchStub(403, { error: "denied" }), protection: fakeCredentialProtection })
      .exchange(HOST, { kind: "launch-rig", launch: { sourceRef: "r" }, deadlineMs: 1_000 });
    expect(refused).toEqual({ ok: false, kind: "rejected", reason: "permission-denied",
      diagnostic: "remote up on host vps-b failed: HTTP 403: denied" });

    const neverSettling = ((_u: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      })) as typeof fetch;
    const timedOut = await new HttpRemoteDaemonClient({ fetchImpl: neverSettling, protection: fakeCredentialProtection })
      .exchange(HOST, { kind: "read-attention", deadlineMs: 20 });
    expect(timedOut).toEqual({ ok: false, kind: "timeout", diagnostic: "read timed out after 20ms" });

    const unreachable = await new HttpRemoteDaemonClient({ fetchImpl: () => Promise.reject(new Error("offline")), protection: fakeCredentialProtection })
      .exchange(HOST, { kind: "read-attention", deadlineMs: 1_000 });
    expect(unreachable).toEqual({ ok: false, kind: "unreachable", diagnostic: "offline" });
  });

  it("reads provider status without following a redirect or sending Authorization", async () => {
    const capture: { url?: string; init?: RequestInit | undefined } = {};
    let calls = 0;
    const client = new HttpRemoteDaemonClient({
      fetchImpl: ((url: string | URL | Request, init?: RequestInit) => {
        calls += 1;
        capture.url = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
        capture.init = init;
        return Promise.resolve(new Response(null, { status: 302, headers: { location: "http://other.invalid/private" } }));
      }),
      protection: fakeCredentialProtection,
    });
    const answer = await client.exchange(HOST, { kind: "read-provider-status", deadlineMs: 1_000 });
    expect(answer).toEqual({ ok: false, kind: "rejected", reason: "redirect-refused", diagnostic: "redirected (HTTP 302); not followed" });
    expect(calls).toBe(1);
    expect(capture.url).toBe("http://vps-b:7433/api/provider/status");
    expect(capture.init?.redirect).toBe("manual");
    expect(new Headers(capture.init?.headers).has("authorization")).toBe(false);
  });
});

describe("remoteJsonRequest — structured outcomes (never hangs, never throws)", () => {
  it("uses the configured URL for transport after registry validation returns a display URL", async () => {
    const raw = "http://alice:synthetic-secret-bzttc@vps-b:7433";
    const validated = validateHostRegistry({ hosts: [{ id: "h", transport: "http", url: raw }] }, "test.yaml");
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const host = validated.registry.hosts[0] as HttpHostEntry;
    const capture: { url?: string } = {};
    const result = await remoteJsonRequest(host, "/api/ps", {
      method: "GET", timeoutMs: 1_000, fetchImpl: fetchStub(200, { ok: true }, capture),
    });
    expect(result.ok).toBe(true);
    expect(capture.url).toBe(`${raw}/api/ps`);
    expect(host.url).toBe("http://vps-b:7433");
  });
  it("uses the configured URL for a raw response after registry validation returns a display URL", async () => {
    const raw = "http://alice:synthetic-secret-bzttc@vps-b:7433";
    const validated = validateHostRegistry({ hosts: [{ id: "h", transport: "http", url: raw }] }, "test.yaml");
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const host = validated.registry.hosts[0] as HttpHostEntry;
    const capture: { url?: string } = {};
    const result = await remoteRawRequest(host, "/api/ps", {
      timeoutMs: 1_000, fetchImpl: fetchStub(200, { ok: true }, capture),
    });
    expect(result.ok).toBe(true);
    expect(capture.url).toBe(`${raw}/api/ps`);
    expect(host.url).toBe("http://vps-b:7433");
  });
  it("keeps synthetic host URL userinfo out of transport failure detail", async () => {
    const host: HttpHostEntry = { ...HOST, url: "http://alice:synthetic-secret@vps-b:7433/" };
    const failure = new Error("request to http://alice:synthetic-secret@vps-b:7433/ failed");
    const json = await remoteJsonRequest(host, "/api/ps", {
      method: "GET", timeoutMs: 1_000, fetchImpl: () => Promise.reject(failure),
    });
    const raw = await remoteRawRequest(host, "/api/ps", {
      timeoutMs: 1_000, fetchImpl: () => Promise.reject(failure),
    });
    expect(json.ok).toBe(false);
    expect(raw.ok).toBe(false);
    if (!json.ok) expect(json.detail).not.toContain("synthetic-secret");
    if (!raw.ok) expect(raw.detail).not.toContain("synthetic-secret");
  });
  it("scrubs an opaque URL echoed by transport after registry validation and resolution", async () => {
    const rawUrl = "alice:synthetic-secret-bzttc@host.invalid";
    const loaded = validateHostRegistry({ hosts: [{ id: "h", transport: "http", url: rawUrl }] }, "test.yaml");
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const resolved = resolveHost(loaded.registry, "h");
    expect(resolved.ok).toBe(true);
    if (!resolved.ok || resolved.host.transport !== "http") return;
    const fetchImpl = () => Promise.reject(new Error(`failed at ${rawUrl}/api/ps`));
    const json = await remoteJsonRequest(resolved.host, "/api/ps", { method: "GET", timeoutMs: 1_000, fetchImpl });
    const raw = await remoteRawRequest(resolved.host, "/api/ps", { timeoutMs: 1_000, fetchImpl });
    expect(json).toMatchObject({ ok: false, kind: "network", detail: "failed at [redacted host URL]/api/ps" });
    expect(raw).toMatchObject({ ok: false, kind: "network", detail: "failed at [redacted host URL]/api/ps" });
  });
  it("keeps URL userinfo out of remote error bodies and failed body reads", async () => {
    const host: HttpHostEntry = { ...HOST, url: "http://alice:synthetic-secret@vps-b:7433/" };
    const remoteError = await remoteJsonRequest(host, "/api/ps", {
      method: "GET", timeoutMs: 1_000,
      fetchImpl: fetchStub(500, { error: "failed at http://alice:synthetic-secret@vps-b:7433/api/ps" }),
    });
    expect(remoteError).toMatchObject({ ok: false, kind: "http", status: 500 });
    if (!remoteError.ok) expect(remoteError.detail).not.toContain("synthetic-secret");

    const unreadableBody = () => Promise.resolve(new Response(new ReadableStream({
      pull() { throw new Error("body from http://alice:synthetic-secret@vps-b:7433/api/ps"); },
    }), { status: 500 }));
    const json = await remoteJsonRequest(host, "/api/ps", { method: "GET", timeoutMs: 1_000, fetchImpl: unreadableBody });
    const raw = await remoteRawRequest(host, "/api/ps", { timeoutMs: 1_000, fetchImpl: unreadableBody });
    expect(json).toMatchObject({ ok: false, kind: "network", status: 500 });
    expect(raw).toMatchObject({ ok: false, kind: "network", status: 500 });
    if (!json.ok) expect(json.detail).not.toContain("synthetic-secret");
    if (!raw.ok) expect(raw.detail).not.toContain("synthetic-secret");
  });
  it("GET carries no Authorization (workspaces-06u5), no Content-Type/body; trailing-slash url joins cleanly; 2xx returns the parsed payload", async () => {
    const capture: { url?: string; init?: RequestInit } = {};
    const res = await remoteJsonRequest(HOST, "/api/queue/list?attention=1", {
      method: "GET",
      timeoutMs: 1000,
      fetchImpl: fetchStub(200, { items: [1, 2] }, capture),
    });
    expect(res).toEqual({ ok: true, status: 200, payload: { items: [1, 2] } });
    expect(capture.url).toBe("http://vps-b:7433/api/queue/list?attention=1");
    expect(capture.init?.method).toBe("GET");
    const headers = capture.init?.headers as Record<string, string>;
    expect("Authorization" in headers).toBe(false);
    expect(headers["Content-Type"]).toBeUndefined();
    expect(capture.init?.body).toBeUndefined();
    expect(capture.init?.signal).toBeInstanceOf(AbortSignal); // deadline wired to the request
  });

  it("POST serializes the body with Content-Type", async () => {
    const capture: { url?: string; init?: RequestInit } = {};
    await remoteJsonRequest(HOST, "/api/up", {
      method: "POST",
      body: { sourceRef: "r" },
      timeoutMs: 1000,
      fetchImpl: fetchStub(201, {}, capture),
    });
    expect((capture.init?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(typeof capture.init?.body === "string" ? capture.init.body : "")).toEqual({ sourceRef: "r" });
  });

  it("never-settling request → kind=timeout phase=request within the caller's deadline", async () => {
    const neverSettling = ((_u: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_res, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      })) as typeof fetch;
    const res = await remoteJsonRequest(HOST, "/api/x", { method: "GET", timeoutMs: 20, fetchImpl: neverSettling });
    expect(res).toMatchObject({ ok: false, kind: "timeout", phase: "request" });
  });

  it("headers-then-stalled-body → kind=timeout phase=body carrying the status (the G-R2B1-1 class, now structural)", async () => {
    const stalled = (() =>
      Promise.resolve(new Response(new ReadableStream({ start() {} }), { status: 500, headers: { "Content-Type": "application/json" } }))) as typeof fetch;
    const res = await remoteJsonRequest(HOST, "/api/x", { method: "GET", timeoutMs: 20, fetchImpl: stalled });
    expect(res).toEqual({ ok: false, kind: "timeout", phase: "body", status: 500, detail: "" });
    const raw = await remoteRawRequest(HOST, "/api/x", { timeoutMs: 20, fetchImpl: stalled });
    expect(raw).toEqual({ ok: false, kind: "timeout", phase: "body", status: 500, detail: "" });
  });

  it("non-2xx with a JSON error body → kind=http with the remote text; non-JSON body → empty detail (status is the honest fact)", async () => {
    const withText = await remoteJsonRequest(HOST, "/api/x", { method: "GET", timeoutMs: 1000, fetchImpl: fetchStub(409, { error: "conflict!" }) });
    expect(withText).toMatchObject({ ok: false, kind: "http", status: 409, detail: "conflict!" });
    const nonJson = await remoteJsonRequest(HOST, "/api/x", { method: "GET", timeoutMs: 1000, fetchImpl: fetchStub(500) });
    expect(nonJson).toEqual({ ok: false, kind: "http", status: 500, detail: "" });
  });

  it("network failure → kind=network with the error message", async () => {
    const res = await remoteJsonRequest(HOST, "/api/x", {
      method: "GET",
      timeoutMs: 1000,
      fetchImpl: () => Promise.reject(new Error("ECONNREFUSED")),
    });
    expect(res).toMatchObject({ ok: false, kind: "network", detail: "ECONNREFUSED" });
  });
});

describe("fanout-contract — the shared intra-P4 payload (arch adjudication: 15 defines, 21 imports)", () => {
  it("LOCAL_HOST_ID is the S11-matching literal, defined once", () => {
    expect(LOCAL_HOST_ID).toBe("local");
  });

  it("hostsCovered: true only when EVERY expected host appears exactly once (omission-proof, near the contract per arch pin B)", () => {
    const payload: AggregatedPayload<number> = {
      items: [1],
      hosts: [
        { hostId: LOCAL_HOST_ID, status: "ok" },
        { hostId: "vps-b", status: "unreachable", error: "timeout", failedStep: "remote-daemon-unreachable" },
        { hostId: "ssh-1", status: "unsupported-transport", error: "ssh transport cannot carry the read" },
      ],
    };
    expect(hostsCovered(payload, [LOCAL_HOST_ID, "vps-b", "ssh-1"])).toBe(true);
    expect(hostsCovered(payload, [LOCAL_HOST_ID, "vps-b", "ssh-1", "missing"])).toBe(false); // silent thinning caught
    expect(hostsCovered({ items: [], hosts: [...payload.hosts, { hostId: "vps-b", status: "ok" }] }, [LOCAL_HOST_ID, "vps-b", "ssh-1"])).toBe(false); // duplicates caught
  });
});

describe("anonymous (URL-only) http host — no Authorization header, no request short-circuit", () => {
  const ANON: HttpHostEntry = { id: "anon-b", transport: "http", url: "http://anon-b:7433/" };

  it("remoteJsonRequest: URL-only host sends NO Authorization header; 2xx still returns payload", async () => {
    const capture: { url?: string; init?: RequestInit } = {};
    const res = await remoteJsonRequest(ANON, "/api/queue/list", {
      method: "GET",
      timeoutMs: 1000,
      fetchImpl: fetchStub(200, { items: [] }, capture),
    });
    expect(res).toMatchObject({ ok: true, status: 200 });
    const headers = capture.init?.headers as Record<string, string>;
    expect("Authorization" in headers).toBe(false);
  });

  it("remoteRawRequest: URL-only host sends NO Authorization header; origin answer is ok:true", async () => {
    const capture: { url?: string; init?: RequestInit } = {};
    const res = await remoteRawRequest(ANON, "/api/ps", {
      timeoutMs: 1000,
      fetchImpl: fetchStub(200, { rigs: [] }, capture),
    });
    expect(res).toMatchObject({ ok: true, status: 200 });
    // The raw GET sets no headers at all (an absent headers object is the strongest form of "no Authorization").
    expect(new Headers(capture.init?.headers).has("authorization")).toBe(false);
  });
});


describe("remote response body transport — native HTTP consumers", () => {
  it.each(["truncated", "complete", "plain-error", "non-json"] as const)(
    "%s response preserves truthful outcomes without retries or local fallback", async (mode) => {
      const requests: string[] = [];
      const server = createServer((req, res) => {
        req.resume();
        req.on("end", () => {
          requests.push(`${req.method ?? "undefined"} ${req.url ?? "undefined"}`);
          if (mode === "truncated") {
            res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "200" });
            res.flushHeaders();
            res.write('{"ok":');
            setTimeout(() => res.destroy(), 30);
          } else if (mode === "plain-error") {
            res.writeHead(503, { "Content-Type": "text/plain" });
            res.end("fixture unavailable");
          } else {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(mode === "non-json" ? "not-json" : '{"ok":true}');
          }
        });
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing fixture port");
      const host: HttpHostEntry = { id: "fixture-edge", transport: "http", url: `http://127.0.0.1:${String(address.port)}` };
      const app = new Hono();
      app.use("*", async (c, next) => {
        const set = c.set.bind(c) as (key: string, value: unknown) => void;
        set("hostRegistryLoader", () => ({ ok: true, registry: { hosts: [host] } }));
        await next();
      });
      app.use("/api/*", hostReadThrough(nodeCredentialFileReader, contextRemoteDaemonClient));
      let localHits = 0;
      app.get("/api/rigs/summary", c => { localHits++; return c.json({ local: true }); });
      try {
        const up = await remoteUpLeaf({ sourceRef: "fixture" }, host, { remoteDaemons: new HttpRemoteDaemonClient({ }), timeoutMs: 2000 });
        const json = await remoteJsonRequest(host, "/api/rigs/summary", { method: "GET", timeoutMs: 2000 });
        const raw = await remoteRawRequest(host, "/api/rigs/summary", { timeoutMs: 2000 });
        const edge = await app.request("/api/rigs/summary?host=fixture-edge");
        const edgeBody = await edge.text();
        expect(requests).toEqual(["POST /api/up", "GET /api/rigs/summary", "GET /api/rigs/summary", "GET /api/rigs/summary"]);
        expect(localHits).toBe(0);
        if (mode === "truncated") {
          expect(up.ok).toBe(false);
          expect(up.error).toContain("operation outcome is unknown");
          for (const result of [json, raw]) {
            expect(result).toMatchObject({ ok: false, kind: "network", status: 200 });
            if (!result.ok) expect(result.detail).toContain("operation outcome is unknown");
          }
          expect(edge.status).toBe(502);
          expect(JSON.parse(edgeBody)).toMatchObject({ failureClass: "unreachable" });
          expect(edgeBody).toContain("operation outcome is unknown");
        } else if (mode === "plain-error") {
          expect(up.ok).toBe(false);
          expect(json).toEqual({ ok: false, kind: "http", status: 503, detail: "" });
          expect(raw).toEqual({ ok: true, status: 503, contentType: "text/plain", bodyText: "fixture unavailable" });
          expect(edge.status).toBe(503);
          expect(edgeBody).toBe("fixture unavailable");
        } else {
          expect(up).toEqual({ ok: true });
          expect(json).toEqual({ ok: true, status: 200, payload: mode === "non-json" ? undefined : { ok: true } });
          expect(raw.ok).toBe(true);
          expect(edge.status).toBe(200);
          expect(edgeBody).toBe(mode === "non-json" ? "not-json" : '{"ok":true}');
        }
      } finally {
        server.close();
        server.closeAllConnections();
        await once(server, "close");
      }
    },
  );
});

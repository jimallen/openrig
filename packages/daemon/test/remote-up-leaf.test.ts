// OPR.0.4.4.11 — daemon-side remote single-rig leaf (FR-4).
//
// The leaf mirrors the CLI transport's status classification vocabulary — these tests pin the mirrored semantics and
// that failures surface the EXISTING classes, never a new taxonomy. Since workspaces-06u5 no bearer is sent.

import { describe, it, expect } from "vitest";
import { remoteUpLeaf } from "../src/domain/topology/remote-up-leaf.js";
import type { HttpHostEntry } from "../src/domain/hosts/hosts-registry-reader.js";
import { HttpRemoteDaemonClient } from "../src/adapters/remote-daemon-http.js";
import { fakeCredentialProtection } from "./helpers/xow7-protection.js";

/** workspaces-o9o.161: each row still names the transport it wants (fetch, deadline); it reaches remoteUpLeaf through
 *  the domain's port, as the real HTTP client built over that transport. */
interface Transport { fetchImpl?: typeof fetch; timeoutMs?: number }
const upLeaf = (body: Parameters<typeof remoteUpLeaf>[0], host: HttpHostEntry, t: Transport) => remoteUpLeaf(body, host, {
  remoteDaemons: new HttpRemoteDaemonClient({ ...(t.fetchImpl ? { fetchImpl: t.fetchImpl, protection: fakeCredentialProtection } : {}) }),
  ...(t.timeoutMs !== undefined ? { timeoutMs: t.timeoutMs } : {}),
});

const HOST: HttpHostEntry = { id: "vps-b", transport: "http", url: "http://vps-b:7433" };
const HOST_SLASH: HttpHostEntry = { id: "vps-f", transport: "http", url: "http://vps-f:7433/" };

function fetchStub(status: number, payload?: unknown, capture?: { url?: string; init?: RequestInit | undefined }) {
  return ((url: string | URL | Request, init?: RequestInit) => {
    if (capture) {
      capture.url = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      capture.init = init;
    }
    return Promise.resolve(new Response(payload === undefined ? null : JSON.stringify(payload), {
      status,
      headers: { "Content-Type": "application/json" },
    }));
  }) as typeof fetch;
}

describe("remoteUpLeaf — the shipped POST /api/up transport", () => {
  it("POSTs the body to {url}/api/up with no Authorization (workspaces-06u5); 2xx is ok", async () => {
    const capture: { url?: string; init?: RequestInit } = {};
    const res = await upLeaf(
      { sourceRef: "specs/factory.yaml", autoApprove: true },
      HOST_SLASH, // trailing-slash url — normalized
      { fetchImpl: fetchStub(200, { status: "completed" }, capture) },
    );
    expect(res).toEqual({ ok: true });
    expect(capture.url).toBe("http://vps-f:7433/api/up");
    expect(capture.init?.method).toBe("POST");
    expect("Authorization" in (capture.init?.headers as Record<string, string>)).toBe(false);
    expect(JSON.parse(typeof capture.init?.body === "string" ? capture.init.body : "")).toEqual({ sourceRef: "specs/factory.yaml", autoApprove: true });
  });

  it("401/403 classifies permission-gate; 4xx/5xx classifies remote-command-failed with the remote error text verbatim", async () => {
    const auth = await upLeaf({ sourceRef: "r" }, HOST, {
      fetchImpl: fetchStub(401),
    });
    expect(auth.error).toContain("[permission-gate]");

    const forbidden = await upLeaf({ sourceRef: "r" }, HOST, {
      fetchImpl: fetchStub(403),
    });
    expect(forbidden.error).toContain("[permission-gate]");

    const failed = await upLeaf({ sourceRef: "r" }, HOST, {
      fetchImpl: fetchStub(409, { error: "Already in progress for this source" }),
    });
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("[remote-command-failed]");
    expect(failed.error).toContain("HTTP 409: Already in progress for this source");
  });

  it("R2-B1: a remote /api/up that NEVER settles returns a structured timeout failure instead of hanging the walk", async () => {
    // fetch stub honors AbortSignal exactly as real fetch does: never
    // resolves on its own, rejects with AbortError when the signal fires.
    let sawSignal = false;
    const neverSettling = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        sawSignal = init?.signal instanceof AbortSignal;
        init?.signal?.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")));
      })) as typeof fetch;
    const res = await upLeaf({ sourceRef: "r" }, HOST, {
      fetchImpl: neverSettling,
      timeoutMs: 25,
    });
    expect(sawSignal).toBe(true); // the abort path is actually wired to the request
    expect(res.ok).toBe(false);
    expect(res.error).toContain("[remote-daemon-unreachable]");
    expect(res.error).toContain("timed out after 25ms");
    expect(res.error).toContain("vps-b");
  });

  it("G-R2B1-1: failure HEADERS followed by a NEVER-COMPLETING error body still returns the structured timeout (deadline stays armed through body parse)", async () => {
    // Guard's exact recipe: the response resolves with 500 headers and a
    // body stream that never produces bytes — Response.json() stays pending
    // forever unless the leaf bounds the parse itself.
    const stalledBody = (() =>
      Promise.resolve(
        new Response(new ReadableStream({ start() {} }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }),
      )) as typeof fetch;
    const res = await upLeaf({ sourceRef: "r" }, HOST, {
      fetchImpl: stalledBody,
      timeoutMs: 25,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("[remote-daemon-unreachable]");
    expect(res.error).toContain("timed out after 25ms");
    expect(res.error).toContain("response headers arrived (HTTP 500)");
    expect(res.error).toContain("vps-b");
  });

  it("G-R2B1-1: a COMPLETE error body within the deadline still yields the classified failure with the remote text verbatim (no regression)", async () => {
    const res = await upLeaf({ sourceRef: "r" }, HOST, {
      fetchImpl: fetchStub(500, { error: "boom from remote" }),
      timeoutMs: 5_000,
    });
    expect(res.error).toContain("[remote-command-failed]");
    expect(res.error).toContain("HTTP 500: boom from remote");
  });

  it("R2-B1: the default deadline is the long-running rig-up budget, not the generic metadata default", async () => {
    const { REMOTE_UP_TIMEOUT_MS } = await import("../src/domain/topology/remote-up-leaf.js");
    expect(REMOTE_UP_TIMEOUT_MS).toBe(120_000);
  });

  it("network failure classifies remote-daemon-unreachable naming host + url", async () => {
    const res = await upLeaf({ sourceRef: "r" }, HOST, {
      fetchImpl: (() => Promise.reject(new Error("ECONNREFUSED"))),
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("[remote-daemon-unreachable]");
    expect(res.error).toContain("vps-b");
    expect(res.error).toContain("ECONNREFUSED");
  });

  it("keeps synthetic URL userinfo out of remote-up errors", async () => {
    const host: HttpHostEntry = { ...HOST, url: "http://alice:synthetic-secret@vps-b:7433" };
    const result = await upLeaf({ sourceRef: "r" }, host, {
      fetchImpl: () => Promise.reject(new Error("network down")),
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("vps-b:7433");
    expect(result.error).not.toContain("alice");
    expect(result.error).not.toContain("synthetic-secret");
  });
});

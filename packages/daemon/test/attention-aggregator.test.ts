// OPR.0.4.4.15 FR-1 — the daemon-side attention aggregator.
//
// The honesty legs are load-bearing: every subscribed host appears in
// hosts[] every call (asserted through the CONTRACT's hostsCovered — arch
// pin B), failures are per-host structured statuses (never all-or-nothing,
// never silent thinning), the registry is lazy, and the local leg INVOKES
// the injected query (reuse, not reimplementation).

import { describe, it, expect } from "vitest";
import { aggregateAttention, ATTENTION_READ_TIMEOUT_MS } from "../src/domain/feed/attention-aggregator.js";
import type { AttentionAggregatorDeps } from "../src/domain/feed/attention-aggregator.js";
import { LOCAL_HOST_ID, hostsCovered } from "../src/domain/hosts/fanout-contract.js";
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { HttpRemoteDaemonClient } from "../src/adapters/remote-daemon-http.js";
import { fakeCredentialProtection } from "./helpers/xow7-protection.js";
import { must } from "./helpers/must.js";

const REGISTRY: HostRegistry = {
  hosts: [
    { id: "vps-b", transport: "http", url: "http://vps-b:7433" },
    { id: "vps-c", transport: "http", url: "http://vps-c:7433" },
    { id: "ssh-1", transport: "ssh", target: "x.local" },
  ],
};

function attentionResponse(items: unknown[]): Response {
  return new Response(JSON.stringify(items), { status: 200, headers: { "Content-Type": "application/json" } });
}

/** The rows still set the transport they want (fetch); workspaces-o9o.161: it reaches the aggregator through the port, as the
 *  real HTTP client built over that transport. */
type TestDeps = Partial<AttentionAggregatorDeps> & { fetchImpl?: typeof fetch };
function deps(overrides: TestDeps = {}): AttentionAggregatorDeps {
  const { fetchImpl, ...rest } = overrides;
  return {
    remoteDaemons: new HttpRemoteDaemonClient({ ...(fetchImpl ? { fetchImpl, protection: fakeCredentialProtection } : {}) }),
    listLocalAttention: () => [{ qitemId: "local-1" }],
    listSubscriptions: () => [],
    loadRegistry: () => ({ ok: true, registry: REGISTRY }),
    ...rest,
  };
}

describe("aggregateAttention — zero-config + local leg", () => {
  it("no enabled subscriptions: local items stamped LOCAL_HOST_ID, registry NEVER read", async () => {
    const res = await aggregateAttention(
      deps({
        listSubscriptions: () => [{ hostId: "vps-b", enabled: false }],
        loadRegistry: () => {
          throw new Error("registry must not be read without an enabled remote subscription");
        },
      }),
    );
    expect(res.items).toEqual([{ qitemId: "local-1", hostId: LOCAL_HOST_ID }]);
    expect(res.hosts).toEqual([{ hostId: LOCAL_HOST_ID, status: "ok" }]);
  });

  it("local items come from the INJECTED query (the same repo query the route runs)", async () => {
    let invoked = 0;
    await aggregateAttention(
      deps({
        listLocalAttention: () => {
          invoked += 1;
          return [];
        },
      }),
    );
    expect(invoked).toBe(1);
  });
});

describe("aggregateAttention — fan-out + per-host honesty (FR-1/R15-2)", () => {
  it("merges multi-host items with origin stamping; hosts[] complete per the CONTRACT predicate", async () => {
    const res = await aggregateAttention(
      deps({
        listSubscriptions: () => [
          { hostId: "vps-b", enabled: true },
          { hostId: "vps-c", enabled: true },
        ],
        fetchImpl: ((url: string | URL | Request) =>
          Promise.resolve(
            (typeof url === "string" ? url : url instanceof URL ? url.href : url.url).includes("vps-b")
              ? attentionResponse([{ qitemId: "b-1" }, { qitemId: "b-2" }])
              : attentionResponse([{ qitemId: "c-1" }]),
          )),
      }),
    );
    expect(res.items).toEqual([
      { qitemId: "local-1", hostId: LOCAL_HOST_ID },
      { qitemId: "b-1", hostId: "vps-b" },
      { qitemId: "b-2", hostId: "vps-b" },
      { qitemId: "c-1", hostId: "vps-c" },
    ]);
    expect(hostsCovered(res, [LOCAL_HOST_ID, "vps-b", "vps-c"])).toBe(true); // arch pin B — at the contract
  });

  it("one unreachable host degrades to a structured status; the other hosts' items still return (never all-or-nothing)", async () => {
    const res = await aggregateAttention(
      deps({
        listSubscriptions: () => [
          { hostId: "vps-b", enabled: true },
          { hostId: "vps-c", enabled: true },
        ],
        fetchImpl: ((url: string | URL | Request) => {
          if ((typeof url === "string" ? url : url instanceof URL ? url.href : url.url).includes("vps-b")) {
            return Promise.reject(new Error("ECONNREFUSED"));
          }
          return Promise.resolve(attentionResponse([{ qitemId: "c-1" }]));
        }),
      }),
    );
    expect(res.hosts).toEqual([
      { hostId: LOCAL_HOST_ID, status: "ok" },
      { hostId: "vps-b", status: "unreachable", error: "ECONNREFUSED", failedStep: "remote-daemon-unreachable" },
      { hostId: "vps-c", status: "ok" },
    ]);
    expect(res.items.map((i) => i["qitemId"])).toEqual(["local-1", "c-1"]);
  });

  it("SSH-declared host → unsupported-transport (R15-2); unknown host id and registry failure → per-host unreachable with the reader's error", async () => {
    const res = await aggregateAttention(
      deps({
        listSubscriptions: () => [
          { hostId: "ssh-1", enabled: true },
          { hostId: "ghost", enabled: true },
        ],
        fetchImpl: (() => Promise.resolve(attentionResponse([]))),
      }),
    );
    expect(res.hosts[1]).toMatchObject({ hostId: "ssh-1", status: "unsupported-transport" });
    expect(must(res.hosts[1]).error).toContain("http-transport");
    expect(must(res.hosts[2]).status).toBe("unreachable");
    expect(must(res.hosts[2]).error).toContain("unknown host id 'ghost'");
    expect(hostsCovered(res, [LOCAL_HOST_ID, "ssh-1", "ghost"])).toBe(true);
  });

  // workspaces-06u5: no bearer is resolved, so nothing fails before the dial; a refusal is the remote's own 401/403.
  it("a remote 401 or 403 classifies auth-failed, with the FailedStep detail riding additively", async () => {
    const res = await aggregateAttention(
      deps({
        listSubscriptions: () => [
          { hostId: "vps-b", enabled: true },
          { hostId: "vps-c", enabled: true },
        ],
        fetchImpl: ((u: string | URL | Request) => Promise.resolve(new Response("{}", { status: (typeof u === "string" ? u : u instanceof URL ? u.href : u.url).includes("vps-b") ? 401 : 403 }))),
      }),
    );
    expect(res.hosts[1]).toMatchObject({ hostId: "vps-b", status: "auth-failed", failedStep: "permission-gate" });
    expect(res.hosts[2]).toMatchObject({ hostId: "vps-c", status: "auth-failed", failedStep: "permission-gate" });
  });

  it("a stalled remote read times out within the READ deadline class and reports unreachable (the walk never hangs)", async () => {
    const res = await aggregateAttention(
      deps({
        listSubscriptions: () => [{ hostId: "vps-b", enabled: true }],
        timeoutMs: 20,
        fetchImpl: ((_u: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((_r, reject) => {
            init?.signal?.addEventListener("abort", () => { reject(new DOMException("aborted", "AbortError")); });
          })),
      }),
    );
    expect(res.hosts[1]).toMatchObject({ hostId: "vps-b", status: "unreachable", failedStep: "remote-daemon-unreachable" });
    expect(must(res.hosts[1]).error).toContain("timed out");
  });

  it("the read deadline class is the 5s poll bound, not the up-leaf budget", () => {
    expect(ATTENTION_READ_TIMEOUT_MS).toBe(5_000);
  });

  it("fan-out cap: at most `concurrency` remote reads in flight; subscription order preserved in the payload", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const res = await aggregateAttention(
      deps({
        listSubscriptions: () => [
          { hostId: "vps-b", enabled: true },
          { hostId: "vps-c", enabled: true },
        ],
        concurrency: 1,
        fetchImpl: (async (url: string | URL | Request) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 5));
          inFlight -= 1;
          return attentionResponse([{ qitemId: (typeof url === "string" ? url : url instanceof URL ? url.href : url.url).includes("vps-b") ? "b-1" : "c-1" }]);
        }),
      }),
    );
    expect(maxInFlight).toBe(1);
    expect(res.hosts.map((h) => h.hostId)).toEqual([LOCAL_HOST_ID, "vps-b", "vps-c"]);
    expect(res.items.map((i) => i["qitemId"])).toEqual(["local-1", "b-1", "c-1"]);
  });
});

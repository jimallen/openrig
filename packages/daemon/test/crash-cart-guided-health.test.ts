import { describe, expect, it, vi } from "vitest";
import * as probes from "../src/domain/crash/crash-cart-probes.js";
import { healthzFetchFailureOf, healthzRequestFromFetch } from "../src/adapters/node-crash-cart-probes.js";
import { resolveDaemonState } from "../src/domain/crash/crash-cart-detect.js";
import { must } from "./helpers/must.js";

const guide = { error: "outside_tailnet", what_to_do: "Connect to the trusted tailnet." };

function probeWithFetch(url: string, deps: { fetch: (url: string, init?: { signal?: AbortSignal }) => Promise<Response>; fetchFailureOf: typeof healthzFetchFailureOf; timeoutMs?: number }) {
  return probes.probeHealthz(url, { requestHealth: healthzRequestFromFetch(deps.fetch), fetchFailureOf: deps.fetchFailureOf, ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}) });
}

describe("guided crash-cart health evidence", () => {
  it.each([
    { status: 403, body: JSON.stringify(guide), result: "guided" },
    { status: 200, body: JSON.stringify(guide), result: "guided" },
    { status: 403, body: "{}", result: "not-openrig" },
    { status: 200, body: "{}", result: "answered" },
    { status: 200, body: JSON.stringify({ what_to_do: "  " }), result: "answered" },
    { status: 403, body: "not-json", result: "not-openrig" },
  ])("classifies status=$status body=$body", async ({ status, body, result }) => {
    const response = await probeWithFetch("http://fixture/healthz", { fetchFailureOf: healthzFetchFailureOf, fetch: () => Promise.resolve(new Response(body, { status })) });
    expect(response.result).toBe(result);
    if (result === "guided") expect(response.guidance).toEqual({ status, error: "outside_tailnet", whatToDo: guide.what_to_do });
  });

  it("the pure answer rule rejects an oversized body", () => {
    const body = JSON.stringify({ ...guide, padding: "x".repeat(16 * 1024) });
    expect(probes.healthzAnswerOf(403, body)).toEqual({ result: "not-openrig", status: 403 });
  });

  it("falls back to the HTTP error and trims the next step", () => {
    expect(probes.healthzAnswerOf(401, JSON.stringify({ what_to_do: "  Retry safely.  " }))).toEqual({ result: "guided", status: 401, guidance: { status: 401, error: "HTTP 401", whatToDo: "Retry safely." } });
  });

  it("treats an unreadable response body as unguided by status", async () => {
    const response = new Response("{}", { status: 503 });
    Object.defineProperty(response, "body", { get() { throw new Error("unreadable body"); } });
    await expect(probeWithFetch("http://fixture/healthz", { fetchFailureOf: healthzFetchFailureOf, fetch: () => Promise.resolve(response) }))
      .resolves.toEqual({ result: "not-openrig", status: 503 });
  });

  it("bounds a stalled response body by the probe deadline", async () => {
    const body: ReadableStream<Uint8Array> = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("{")); } });
    const started = Date.now();
    const result = await probeWithFetch("http://fixture/healthz", { fetchFailureOf: healthzFetchFailureOf, fetch: () => Promise.resolve(new Response(body, { status: 503 })), timeoutMs: 40 });
    expect(result).toEqual({ result: "not-openrig", status: 503 });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(20);
    expect(elapsed).toBeLessThan(1000);
  });

  it.each([200, 403])("treats a response body over 16 KiB as unguided (status=%s)", async (status) => {
    const body = JSON.stringify({ ...guide, padding: "x".repeat(16 * 1024) });
    const response = await probeWithFetch("http://fixture/healthz", { fetchFailureOf: healthzFetchFailureOf, fetch: () => Promise.resolve(new Response(body, { status })) });
    expect(response.result).toBe(status === 200 ? "answered" : "not-openrig");
    expect(response.guidance).toBeUndefined();
  });

  it("accepts a guided body exactly at the 16 KiB limit", async () => {
    const prefix = '{"what_to_do":"Connect.","pad":"'; const suffix = '"}';
    const body = prefix + "x".repeat(16 * 1024 - prefix.length - suffix.length) + suffix;
    expect(new TextEncoder().encode(body)).toHaveLength(16 * 1024);
    const response = await probeWithFetch("http://fixture/healthz", { fetchFailureOf: healthzFetchFailureOf, fetch: () => Promise.resolve(new Response(body, { status: 403 })) });
    expect(response.guidance?.whatToDo).toBe("Connect.");
  });

  it("stops consuming chunks once the body exceeds the byte limit", async () => {
    let pulls = 0;
    const body: ReadableStream<Uint8Array> = new ReadableStream({ pull(controller) { pulls++; controller.enqueue(new Uint8Array(4096)); if (pulls === 100) controller.close(); } });
    const response = await probeWithFetch("http://fixture/healthz", { fetchFailureOf: healthzFetchFailureOf, fetch: () => Promise.resolve(new Response(body, { status: 403 })) });
    expect(response.result).toBe("not-openrig");
    expect(pulls).toBeLessThan(10);
  });

  it.each([{ result: "answered" as const, state: "up" }, { result: "refused" as const, state: "down" }])("retains the deciding probe for $state", async ({ result, state }) => {
    const probe = { result }; const probeHealthz = vi.fn(() => Promise.resolve(probe)); const sleep = vi.fn(() => Promise.resolve());
    const verdict = await resolveDaemonState({ openrigHome: "/private", readDaemonJson: () => undefined, isProcessAlive: () => false, probeHealthz, sleep });
    expect(verdict).toEqual({ state, lastProbe: probe });
    expect(probeHealthz).toHaveBeenCalledOnce(); expect(sleep).not.toHaveBeenCalled();
  });

  it("retains the last probe after unguided retries", async () => {
    const responses = [{ result: "timeout" as const }, { result: "not-openrig" as const, status: 500 }]; let index = 0;
    const probeHealthz = vi.fn(() => Promise.resolve(must(responses[Math.min(index++, responses.length - 1)]))); const sleep = vi.fn(() => Promise.resolve());
    const verdict = await resolveDaemonState({ openrigHome: "/private", readDaemonJson: () => undefined, isProcessAlive: () => false, probeHealthz, sleep, maxProbes: 2 });
    expect(verdict).toEqual({ state: "unverified", lastProbe: { result: "not-openrig", status: 500 } });
    expect(probeHealthz).toHaveBeenCalledTimes(2); expect(sleep).toHaveBeenCalledOnce();
  });

  it("a guided response is decisive and the deciding probe is retained", async () => {
    const probe = { result: "guided" as const, guidance: { status: 403, error: "outside_tailnet", whatToDo: guide.what_to_do } };
    const probeHealthz = vi.fn(() => Promise.resolve(probe)); const sleep = vi.fn(() => Promise.resolve());
    const verdict = await resolveDaemonState({ openrigHome: "/private", readDaemonJson: () => undefined, isProcessAlive: () => false, probeHealthz, sleep });
    expect(verdict).toEqual({ state: "unverified", lastProbe: probe });
    expect(probeHealthz).toHaveBeenCalledOnce(); expect(sleep).not.toHaveBeenCalled();
  });
});

import { describe, expect, it, vi } from "vitest";
import { DaemonClient, refusalOf } from "../src/daemon-client.js";
import { PageRead } from "../src/page-read.js";

describe("TUI daemon refusal boundary", () => {
  it.each([403, 200])("classifies a guided %s response", status => {
    expect(refusalOf("GET", "/api/rigs/summary", status, { error: "outside_tailnet", what_to_do: " Connect first. " })).toEqual({
      method: "GET", route: "/api/rigs/summary", status, error: "outside_tailnet", whatToDo: "Connect first.",
    });
  });
  it("represents an unguided HTTP failure without inventing guidance", () => {
    expect(refusalOf("GET", "/api/rigs/summary", 403, { error: "denied" })).toEqual({
      method: "GET", route: "/api/rigs/summary", status: 403, error: "denied", whatToDo: null,
    });
  });
  it("keeps a non-JSON failed response unguided", () => {
    expect(refusalOf("GET", "/api/rigs/summary", 403, "not JSON")).toEqual({
      method: "GET", route: "/api/rigs/summary", status: 403, error: "HTTP 403", whatToDo: null,
    });
  });
  it("treats a blank hint as unguided on an HTTP failure", () => {
    expect(refusalOf("GET", "/api/rigs/summary", 403, { error: "denied", what_to_do: "  " })).toEqual({
      method: "GET", route: "/api/rigs/summary", status: 403, error: "denied", whatToDo: null,
    });
  });
  it.each([{}, { what_to_do: "   " }, "not JSON"])("does not classify a successful unguided response %#", body => {
    expect(refusalOf("GET", "/api/rigs/summary", 200, body)).toBeNull();
  });
  it("reports a guided refusal reached through a page-derived client once", async () => {
    const report = vi.fn();
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report },
      fetchImpl: () => Promise.resolve(Response.json({ error: "outside_tailnet", what_to_do: "Connect first." }, { status: 403 })) });
    const page = client.forPage(new PageRead(() => 0), new AbortController().signal);
    await expect(page.rigsSummary()).rejects.toThrow("Connect first.");
    expect(report).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ origin: "ambient", whatToDo: "Connect first." }));
  });
  it("reports a guided 503 before a page cache can discard its body", async () => {
    const report = vi.fn();
    let calls = 0;
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report },
      fetchImpl: () => Promise.resolve(++calls === 1 ? Response.json([])
        : Response.json({ error: "denied", what_to_do: "Connect first." }, { status: 503 })) });
    const cache = new PageRead(() => 0);
    const page = client.forPage(cache, new AbortController().signal);
    await expect(page.rigsSummary()).resolves.toEqual([]);
    await expect(page.rigsSummary()).rejects.toThrow("Connect first.");
    expect(report).toHaveBeenCalledOnce();
    expect(cache.errors).toEqual([]);
    expect(cache.retainedAt).toBeUndefined();
  });
  it("reports an action refusal as action and permits a later independent request", async () => {
    const report = vi.fn();
    let calls = 0;
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report },
      fetchImpl: () => { calls++; return Promise.resolve(calls === 1
        ? Response.json({ error: "outside_tailnet", what_to_do: "Connect first." }, { status: 403 })
        : Response.json([])); } });
    await expect(client.forAction().launchNode("rig", "operator.agent")).rejects.toThrow("Connect first.");
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ origin: "action", presentation: "caller", whatToDo: "Connect first." }));
    await expect(client.rigsSummary()).resolves.toEqual([]);
    expect(calls).toBe(2);
  });
  it("makes no later request after an ambient guided refusal", async () => {
    const report = vi.fn();
    const fetchImpl = vi.fn(() => Promise.resolve(Response.json({ error: "outside_tailnet", what_to_do: "Connect first." }, { status: 403 })));
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report }, fetchImpl });
    await expect(client.rigsSummary()).rejects.toThrow("Connect first.");
    await expect(client.ps()).rejects.toThrow("Connect first.");
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledOnce();
  });
  it.each([404, 500])("does not stop on an unguided optional HTTP %s", async status => {
    const report = vi.fn();
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report },
      fetchImpl: () => Promise.resolve(Response.json({ error: "unavailable" }, { status })) });
    await expect(client.providerStatus()).resolves.toMatchObject({ status, error: "unavailable" });
    expect(report).not.toHaveBeenCalled();
  });
  it("keeps an unguided optional rig-list failure from stopping later reads", async () => {
    const report = vi.fn();
    let calls = 0;
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report },
      fetchImpl: () => { calls++; return Promise.resolve(calls === 1 ? Response.json({ error: "busy" }, { status: 503 }) : Response.json([])); } });
    await expect(client.rigsSummary()).rejects.toThrow("busy");
    await expect(client.ps()).resolves.toEqual([]);
    expect(report).not.toHaveBeenCalled();
    expect(calls).toBe(2);
  });
});

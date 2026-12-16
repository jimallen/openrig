import { describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { hydrateSnapshot } from "../src/hydrate.js";
import { createViewState } from "../src/state.js";
import { readTerminals } from "../src/terminals/terminal-model.js";

const hint = "Connect this host to the private network before retrying.";
function clientFor(denied: string): DaemonClient {
  return new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl: (url) => {
    const route = new URL((typeof url === "string" ? url : url instanceof URL ? url.href : url.url)).pathname;
    if (route === denied) return Promise.resolve(new Response(JSON.stringify({ error: "outside_tailnet", what_to_do: hint }), { status: 403 }));
    if (route === "/api/terminal/views") return Promise.resolve(new Response(JSON.stringify({ saved: [], rigs: [] })));
    if (route === "/api/files/roots") return Promise.resolve(new Response(JSON.stringify({ roots: [] })));
    return Promise.reject(new Error(`unexpected fixture request ${route}`));
  } });
}
async function displayed(result: Promise<unknown>): Promise<string> {
  try { return JSON.stringify(await result); }
  catch (error) { return error instanceof Error ? error.message : String(error); }
}

describe("refusal guidance at hydration and display boundaries", () => {
  it("preserves guidance when terminal names cannot be read", async () => {
    expect(await displayed(readTerminals(clientFor("/api/terminal/views")))).toContain(hint);
  });
  it("preserves guidance when a terminal preview is refused", async () => {
    expect(await displayed(readTerminals(clientFor("/api/terminal/preview"), "saved:example"))).toContain(hint);
  });
  it("preserves guidance when a file read is refused", async () => {
    const view = createViewState({ instanceId: "opho" });
    view.dispatch({ type: "file-open", target: { root: "project", path: "README.md" } });
    expect(await displayed(hydrateSnapshot(clientFor("/api/files/read"), undefined, null, null, null, view.get()))).toContain(hint);
  });
  it.each([
    { section: "config", target: "/api/gateway/connections" },
    { section: "connections", target: "/api/gateway/slack/manifest" },
    { section: "topology", target: "/api/queue/qitem-blocker" },
    { section: "cost", target: "/api/graphs/summary" },
  ] as const)("preserves $target guidance through $section hydration", async ({ section, target }) => {
    const calls: string[] = [];
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl: (url) => {
      const request = new URL((typeof url === "string" ? url : url instanceof URL ? url.href : url.url));
      calls.push(request.pathname);
      if (request.pathname === target) return Promise.resolve(new Response(JSON.stringify({ error: "outside_tailnet", what_to_do: hint }), { status: 403 }));
      if (request.pathname === "/api/config") return Promise.resolve(Response.json({ readOnly: true, entries: [], sources: [], exclusions: [] }));
      if (request.pathname === "/api/telemetry/usage/cost") return Promise.resolve(Response.json({ seats: [], note: "" }));
      if (request.pathname === "/api/queue/list" && request.searchParams.get("state") === "blocked") return Promise.resolve(Response.json([{
        qitemId: "qitem-waiter", blockedOn: "qitem-blocker", state: "blocked", destinationSession: "worker@rig",
        handedOffTo: null, tier: null, tags: null, summary: "Waiting", claimedAt: null, tsUpdated: "2026-09-11T00:00:00Z",
      }]));
      if (request.pathname === "/api/views/execution") return Promise.resolve(Response.json({ rows: [] }));
      if (request.pathname === "/api/scopes") return Promise.resolve(Response.json({ missions: [] }));
      if (request.pathname === "/api/health") return Promise.resolve(Response.json({ records: [], total: 0, truncated: false }));
      return Promise.resolve(Response.json([]));
    } });
    const view = { ...createViewState({ instanceId: "opho" }).get(), section, viewTab: "pulse" as const };
    const rendered = await displayed(hydrateSnapshot(client, undefined, null, null, null, view));
    expect(calls).toContain(target);
    expect(rendered).toContain(hint);
  });
  it.each([
    { section: "config", target: "/api/config" },
    { section: "config", target: "/healthz" },
    { section: "config", target: "/api/gateway/connections" },
    { section: "file", target: "/api/files/read" },
    { section: "file", target: "/api/files/roots" },
  ] as const)("reports $target as an action during $section", async ({ section, target }) => {
    const report = vi.fn();
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report }, fetchImpl: (url) => {
      const request = new URL((typeof url === "string" ? url : url instanceof URL ? url.href : url.url));
      if (request.pathname === target) return Promise.resolve(Response.json({ error: "outside_tailnet", what_to_do: hint }, { status: 403 }));
      if (request.pathname === "/api/config") return Promise.resolve(Response.json({ readOnly: true, entries: [], sources: [], exclusions: [] }));
      if (request.pathname === "/api/files/read") return Promise.resolve(Response.json({ content: "", absolutePath: "/fixture", mtime: "x", contentHash: "x", truncated: false }));
      if (request.pathname === "/api/files/roots") return Promise.resolve(Response.json({ roots: [] }));
      return Promise.resolve(Response.json([]));
    } });
    const view = createViewState({ instanceId: "opho" });
    if (section === "file") view.dispatch({ type: "file-open", target: { root: "project", path: "README.md" } });
    const state = section === "config" ? { ...view.get(), section: "config" as const } : view.get();
    await displayed(hydrateSnapshot(client, undefined, null, null, null, state));
    expect(report).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ origin: "action", presentation: "session", whatToDo: hint }));
  });
  it.each([404, 500])("keeps an unguided optional HTTP %s as a read error", async status => {
    const report = vi.fn();
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report }, fetchImpl: (url) => {
      const request = new URL((typeof url === "string" ? url : url instanceof URL ? url.href : url.url));
      if (request.pathname === "/api/gateway/connections") return Promise.resolve(Response.json({ error: "unavailable" }, { status }));
      return Promise.resolve(Response.json([]));
    } });
    const view = { ...createViewState({ instanceId: "opho" }).get(), section: "connections" as const };
    const snapshot = await hydrateSnapshot(client, undefined, null, null, null, view);
    expect(snapshot.readErrors.some(error => error.includes("connections") && error.includes(String(status)))).toBe(true);
    expect(report).not.toHaveBeenCalled();
    expect(snapshot.hydratedAt).toBeTruthy();
  });
});

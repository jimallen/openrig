import { describe, expect, it } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { hydrateSnapshot } from "../src/hydrate.js";
import { createViewState } from "../src/state.js";
import { readTerminals } from "../src/terminals/terminal-model.js";

const hint = "Connect this host to the private network before retrying.";
function clientFor(denied: string): DaemonClient {
  return new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl: async (url) => {
    const route = new URL(String(url)).pathname;
    if (route === denied) return new Response(JSON.stringify({ error: "outside_tailnet", what_to_do: hint }), { status: 403 });
    if (route === "/api/terminal/views") return new Response(JSON.stringify({ saved: [], rigs: [] }));
    if (route === "/api/files/roots") return new Response(JSON.stringify({ roots: [] }));
    throw new Error(`unexpected fixture request ${route}`);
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
  ] as const)("preserves $target guidance through $section hydration", async ({ section, target }) => {
    const calls: string[] = [];
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl: async (url) => {
      const request = new URL(String(url));
      calls.push(request.pathname);
      if (request.pathname === target) return new Response(JSON.stringify({ error: "outside_tailnet", what_to_do: hint }), { status: 403 });
      if (request.pathname === "/api/config") return Response.json({ readOnly: true, entries: [], sources: [], exclusions: [] });
      if (request.pathname === "/api/queue/list" && request.searchParams.get("state") === "blocked") return Response.json([{
        qitemId: "qitem-waiter", blockedOn: "qitem-blocker", state: "blocked", destinationSession: "worker@rig",
        handedOffTo: null, tier: null, tags: null, summary: "Waiting", claimedAt: null, tsUpdated: "2026-09-11T00:00:00Z",
      }]);
      if (request.pathname === "/api/views/execution") return Response.json({ rows: [] });
      if (request.pathname === "/api/scopes") return Response.json({ missions: [] });
      if (request.pathname === "/api/health") return Response.json({ records: [], total: 0, truncated: false });
      return Response.json([]);
    } });
    const view = { ...createViewState({ instanceId: "opho" }).get(), section, viewTab: "pulse" as const };
    const rendered = await displayed(hydrateSnapshot(client, undefined, null, null, null, view));
    expect(calls).toContain(target);
    expect(rendered).toContain(hint);
  });
});

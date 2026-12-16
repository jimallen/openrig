import { expect, it } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { hydrateSnapshot } from "../src/hydrate.js";
import { createViewState, emptySnapshot, computeExplorerRows } from "../src/state.js";
import { attentionLines } from "../src/attention/attention-model.js";
import { parseCommand } from "../src/grammar.js";
import type { AttentionRead } from "@openrig/daemon/attention";
import type { FleetSnapshot } from "../src/types.js";

it.each([140, 80])("keeps readable summaries, passive exact source navigation and Back at width %i", async width => {
  const requests: string[] = [];
  const item = { id: "queue:request", kind: "action" as const, summary: "Choose the readable cover for the book", unblocks: "Print the approved edition", urgency: "urgent", at: "2026-09-10T01:00:00Z", scope: "project alpha", project: { id: "alpha", root: "/books/alpha" }, source: "/api/queue/request" };
  const data: AttentionRead = { scope: "instance", readAt: item.at, items: [item], sources: [{ source: "queue", state: "available", detail: "Actual source" }], detail: null, detailError: null };
  let unavailable = false;
  const client = new DaemonClient({ baseUrl: "http://fixture", fetchImpl: ((url, init) => {
    const u = new URL(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url); requests.push(`${init?.method ?? "GET"} ${u.pathname}${u.search}`);
    if (u.pathname === "/api/attention") {
      if (unavailable) return Promise.reject(new Error("source offline"));
      return Promise.resolve(Response.json({ ...data, detail: u.searchParams.get("item") ? { item, lines: ["Full original request", "History: still pending"], files: [{ label: "Evidence", path: "/books/alpha/proof.md#decision" }] } : null }));
    }
    if (u.pathname === "/api/queue/human-updates") { if (unavailable) return Promise.reject(new Error("source offline")); return Promise.resolve(Response.json({ items: [], limit: 20, truncated: false })); }
    if (u.pathname === "/api/files/roots") return Promise.resolve(Response.json({ roots: [{ name: "alpha", path: "/books/alpha" }] }));
    if (u.pathname === "/api/files/read") return Promise.resolve(Response.json({ root: "alpha", path: "proof.md", absolutePath: "/books/alpha/proof.md", content: "# Decision\nReadable cover", mtime: item.at, contentHash: "fixture", size: 25, truncated: false, totalBytes: 25 }));
    return Promise.reject(new Error(`Unexpected request: ${u.toString()}`));
  }) });
  let snap: FleetSnapshot = emptySnapshot();
  const view = createViewState({ instanceId: "attention", getSnapshot: () => snap });
  const refresh = async () => { snap = await hydrateSnapshot(client, undefined, null, null, null, view.get()); };
  view.dispatch(parseCommand("attention")); await refresh();
  const lines = attentionLines(view.get(), snap, width - 33), text = lines.map(l => l.text).join("\n");
  expect(text).toContain("Human requests"); expect(text).toContain("Updates");
  expect(text.replace(/\s+/g, " ")).toContain(item.summary);
  expect(lines.every(l => l.text.length <= width - 33)).toBe(true);
  const openAction = lines.find(l => l.action?.type === "attention-open")?.action;
  if (!openAction) throw new Error("Expected attention-open action");
  view.dispatch(openAction); await refresh();
  expect(view.get().attentionOpen).toBe(item.id);
  expect(attentionLines(view.get(), snap, width).map(l => l.text).join("\n")).toContain("Full original request");
  if (!snap.attentionRead) throw new Error("Expected attentionRead on snapshot");
  const retained = { ...snap, attentionRead: { ...snap.attentionRead, items: [] } };
  const resolved = attentionLines(view.get(), retained, width).map(l => l.text).join("\n");
  expect(resolved).toContain("Source record"); expect(resolved).not.toContain("Human requests");
  const caller = view.get();
  view.dispatch({ type: "attention-source", path: "/books/alpha/proof.md#decision" });
  expect(view.get().file).toEqual({ root: "alpha", path: "proof.md", anchor: "decision" });
  expect(view.get().project).toEqual(item.project); await refresh();
  view.dispatch({ type: "back" }); await refresh();
  expect(view.get().project).toEqual(caller.project);
  expect(view.get().attentionOpen).toBe(item.id);
  view.dispatch({ type: "back" }); await refresh(); expect(view.get().attentionOpen).toBeNull();
  view.dispatch({ type: "attention-open", id: item.id }); await refresh();
  view.dispatch({ type: "attention-source", path: "/books/alpha/proof.md#decision" }); await refresh();
  view.dispatch({ type: "select", index: computeExplorerRows(view.get(), snap).findIndex(r => r.key === "section:needs") });
  view.dispatch({ type: "activate" }); await refresh();
  expect(view.get().attentionOpen).toBeNull(); expect(view.get().file).toBeNull();
  unavailable = true; await refresh();
  const failed = attentionLines(view.get(), snap, width).map(l => l.text).join("\n");
  expect(failed).toContain("Unavailable"); expect(failed).not.toContain("No current items");
  expect(requests.every(r => r.startsWith("GET "))).toBe(true);
  expect(requests.filter(r => r.includes("/api/files/read")).every(r => r === "GET /api/files/read?root=alpha&path=proof.md")).toBe(true);
});

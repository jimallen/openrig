import { expect, it } from "vitest";
import { createViewState, computeExplorerRows, emptySnapshot } from "../src/state.js";
import { DaemonClient } from "../src/daemon-client.js";
import { hydrateSnapshot } from "../src/hydrate.js";
import { attentionLines, composeHumanUpdates } from "../src/attention/attention-model.js";
import { renderScreen } from "../src/render.js";
import { parseCommand } from "../src/grammar.js";
import { pageReadKey } from "../src/page-read.js";
import { createLiveRefresh } from "../src/live.js";

it("orders delivered updates by instant across stored timestamp spellings", () => {
  const item = (qitemId: string, deliveredAt: string) => ({ qitemId, deliveredAt, summary: qitemId, body: qitemId,
    humanDetail: null, destinationSession: "human@rig", sourceSession: "agent@rig", tags: null,
    evidenceRef: null, deliveryReceipt: "confirmed" });
  const result = composeHumanUpdates(null, { items: [item("earlier", "2026-11-24T11:00:00.000Z"), item("later", "2026-11-24 12:00:00")], limit: 20, truncated: false });
  expect(result?.items.map((row) => row.id)).toEqual(["human-update:later", "human-update:earlier"]);
});

it("groups the existing views under six entries and preserves direct aliases and Back", () => {
  const view = createViewState({ instanceId: "s03" });
  expect(computeExplorerRows(view.get(), emptySnapshot()).filter(r => !r.label.startsWith(" ")).map(r => r.label)).toEqual(["TOPOLOGY", "SPECS", "PROJECTS", "TERMINALS", "FEED", "SYSTEM"]);
  view.dispatch(parseCommand("system"));
  expect(view.get().section).toBe("system");
  const healthKey = pageReadKey(view.get());
  expect(computeExplorerRows(view.get(), emptySnapshot()).map(r => r.label)).toEqual(expect.arrayContaining(["  Health", "  Configuration", "  Connections"]));
  for (const command of ["config", "connections"]) {
    view.dispatch(parseCommand(command)); expect(view.get().section).toBe(command);
    expect(pageReadKey(view.get())).not.toBe(healthKey);
    view.dispatch({ type: "back" }); expect(view.get().section).toBe("system");
  }
  view.dispatch(parseCommand("feed")); expect(view.get().section).toBe("needs");
  view.dispatch(parseCommand("attention")); expect(view.get().section).toBe("needs");
});

it.each([80, 140])("joins delivered FYIs without making a decision and retains partial sources at %i", async width => {
  const requests: string[] = []; let failUpdates = false; let failFeed = false; let now = 1000;
  const q = { qitemId: "fyi", humanIntent: "update", humanDetail: "Supplemental exact detail", summary: "Book proof ready", body: "Read the proof. No action needed.", destinationSession: "human-reader@external", sourceSession: "writer@books", tags: ["project:book"], evidenceRef: "/book/proof.md", deliveredAt: "2026-09-10T20:00:00Z", deliveryReceipt: "1000.0001", state: "done" };
  const client = new DaemonClient({ baseUrl: "http://fixture", fetchImpl: ((url, init) => {
    const u = new URL(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url); requests.push(`${init?.method ?? "GET"} ${u.pathname}${u.search}`);
    if (u.pathname === "/api/attention") {
      if (failFeed) return Promise.reject(new Error("feed unavailable"));
      return Promise.resolve(Response.json({ scope: "instance", readAt: q.deliveredAt, items: [{ id: "health:old", kind: "update", summary: "Existing health episode", scope: "instance", source: "/api/health/old", urgency: "warning", at: q.deliveredAt, project: null, unblocks: null }], sources: [{ source: "queue", state: "available", detail: "bounded" }], detail: null, detailError: null }));
    }
    if (u.pathname === "/api/queue/human-updates") {
      if (failUpdates) return Promise.reject(new Error("updates unavailable"));
      return Promise.resolve(Response.json({ items: [q], limit: 20, truncated: true }));
    }
    if (u.pathname === "/api/files/roots") return Promise.resolve(Response.json({ roots: [] }));
    return Promise.reject(new Error(`unexpected read ${u.toString()}`));
  }) });
  const view = createViewState({ instanceId: "s03" }); view.dispatch(parseCommand("attention"));
  const live = createLiveRefresh({ hydrate: (page, signal) => hydrateSnapshot(client.forPage(page, signal), undefined, null, null, null, view.get()), scopeKey: () => pageReadKey(view.get()), now: () => now, onFrame: () => { /* noop */ } });
  await live.refresh();
  let snap = live.snapshot();
  expect(snap.attentionRead?.items.map(i => i.summary)).toContain("Book proof ready");
  expect(snap.attentionRead?.items.find(i => i.summary === "Book proof ready")?.kind).toBe("update");
  const text = attentionLines(view.get(), snap, width - 25).map(l => l.text).join("\n");
  expect(text).toContain("All humans"); expect(text).toContain("Human requests"); expect(text).toContain("human-reader@external"); expect(text).toContain("project book"); expect(text).toContain("Existing health episode");
  expect(snap.attentionRead?.sources.find(s => s.source === "delivered updates")?.state).toBe("partial");
  failUpdates = true; now = 2000; await live.refresh();
  expect(live.snapshot().attentionRead?.items.map(i => i.summary)).toContain("Book proof ready");
  expect(live.load()).toMatchObject({ stale: true, retainedAt: 1000, lastSuccessAt: 1000 });
  failUpdates = false; view.dispatch({ type: "attention-open", id: "human-update:fyi" }); await live.refresh();
  snap = live.snapshot();
  expect(snap.attentionRead?.detail?.lines.join("\n")).toContain("Supplemental exact detail");
  expect(snap.attentionRead?.detail?.lines.join("\n")).toContain("1000.0001");
  expect(attentionLines(view.get(), snap, width).map(l => l.text).join("\n")).toContain("Viewing is not approval");
  failFeed = true; view.dispatch({ type: "back" }); await live.refresh();
  expect(live.snapshot().attentionRead?.items.map(i => i.summary)).toContain("Book proof ready");
  expect(live.load().stale).toBe(true);
  expect(requests.every(r => r.startsWith("GET "))).toBe(true);
  live.close();
});

it("reads instance Health directly and renders its explicit scope", async () => {
  const calls: string[] = [];
  const client = new DaemonClient({ fetchImpl: (url => { calls.push(new URL(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url).pathname); return Promise.resolve(Response.json({ records: [], evaluatedAt: null, total: 0, truncated: false })); }) });
  const view = createViewState({ instanceId: "s03" }); view.dispatch(parseCommand("system"));
  const snap = await hydrateSnapshot(client, undefined, null, null, null, view.get());
  expect(calls).toEqual(["/api/health"]);
  expect(snap.health?.availability).toBe("loaded");
  expect(renderScreen(view.get(), snap, { cols: 80, rows: 24 }).lines.join("\n")).toContain("Instance health");
});

import { beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { TerminalService } from "../../daemon/src/domain/terminal/terminal-service.js";
import { HerdrAppProvider } from "../../daemon/src/domain/terminal/herdr-app-provider.js";
import { hcViewPaneCommands } from "../../daemon/src/adapters/hc-view-pane-commands.js";
import { terminalRoutes } from "../../daemon/src/routes/terminal.js";
import { DaemonClient } from "../src/daemon-client.js";
import { hydrateSnapshot } from "../src/hydrate.js";
import { createViewState, emptySnapshot, computeExplorerRows } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import { terminalLines } from "../src/terminals/terminal-model.js";
import { terminalWindowNotice } from "../src/terminals/open-window.js";
import { parseCommand } from "../src/grammar.js";
import type { FleetSnapshot, ViewStateStore } from "../src/types.js";
import { logicalId as mintLogicalId } from "../../daemon/src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../../daemon/src/domain/session-name.js";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value == null) throw new Error(`expected ${label} to be defined`);
  return value;
}

let snap: FleetSnapshot, view: ViewStateStore, client: DaemonClient, service: TerminalService;
let effects: { method: string; params: unknown }[], requests: string[], alive: boolean, providerAlive: boolean, failPage: boolean;
beforeEach(() => {
  effects = []; requests = []; alive = true; providerAlive = true; failPage = false;
  let seq = 0;
  const opened = (method: string, params: unknown) => {
    effects.push({ method, params });
    if (failPage) throw new Error("fixture layout refused");
    const id = ++seq;
    return { space: "own-fixture", tab: `tb${String(id)}`, terminal: `t${String(id)}` };
  };
  const provider = new HerdrAppProvider({
    layout: () => { if (!providerAlive) return Promise.reject(new Error("the Herdr app is not running")); return Promise.resolve({ spaces: [{ id: "sp", name: "s", tabs: [{ id: "tb", name: "t", terminals: Array.from({ length: 60 }, (_, i) => ({ terminal: `t${String(i + 1)}`, pane: `p${String(i + 1)}` })) }] }] }); },
    openSpace: (params) => new Promise((resolve) => { resolve(opened("openSpace", params)); }),
    openTab: (params) => new Promise((resolve) => { resolve(opened("openTab", params)); }),
    splitPane: (params) => { effects.push({ method: "splitPane", params }); return Promise.resolve({ pane: `p${String(++seq)}` }); },
    selectTab: (tab) => { effects.push({ method: "selectTab", params: { tab } }); return Promise.resolve(); },
    renameSpace: () => Promise.reject(new Error("not used")),
    renameTab: () => Promise.reject(new Error("not used")),
    parkTerminal: () => Promise.reject(new Error("not used")),
  }, hcViewPaneCommands);
  const saved = { id: "fixture", name: "Reading room", members: [
    ...Array.from({ length: 19 }, (_, i) => ({ seat: `member-${String(i + 1)}`, tmuxSession: `member-${String(i + 1)}`, readOnly: i === 0 })),
    { seat: "missing", tmuxSession: "missing" }, { seat: "remote-http", host: "http" },
  ] };
  service = new TerminalService({ paneCommands: hcViewPaneCommands, resolveProvider: name => name === "herdr" ? provider : null, viewsStore: { get: id => id === "fixture" ? saved : null, list: () => [saved] }, listRigNames: () => ["fixture"], listRigSeats: name => name === "fixture" ? [{ canonicalSessionName: mintSessionName("derived"), tmuxSession: mintSessionName("member-1"), attachmentType: "tmux", rigName: "fixture", logicalId: mintLogicalId("derived") }] : null, listPodSeats: () => null, listScopeSeats: () => null, resolveHost: () => ({ id: "http", transport: "http", url: "http://fixture" }), hasSession: name => name !== "missing" && (alive || name !== "member-1") });
  const app: Hono<{ Variables: { terminalService: TerminalService } }> = new Hono();
  app.use("*", async (c, next) => { c.set("terminalService", service); await next(); });
  app.get("/api/rigs/summary", c => c.json([]));
  app.route("/api/terminal", terminalRoutes());
  client = new DaemonClient({ baseUrl: "http://fixture", fetchImpl: (async (url, init) => {
    const u = new URL(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url); requests.push(`${init?.method ?? "GET"} ${u.pathname}`);
    return app.request(u.pathname + u.search, init);
  }) });
  snap = emptySnapshot(); view = createViewState({ instanceId: "fixture", getSnapshot: () => snap });
});
async function refresh() { snap = await hydrateSnapshot(client, undefined, null, null, null, view.get()); }
function draw(cols: number, rows: number) {
  const screen = renderScreen(view.get(), snap, { cols, rows });
  view.dispatch({ type: "layout", contentMaxOffset: screen.contentMaxOffset, contentTargetCount: screen.contentTargets.length });
  return renderScreen(view.get(), snap, { cols, rows });
}

describe("terminal browser → preview → explicit Open", () => {
  it.each([[140, 42], [80, 24]])("uses the opened plan, pages and Back at %ix%i", async (cols, rows) => {
    view.dispatch(parseCommand("terminals", view.get().sections)); await refresh();
    expect(snap.terminals?.catalog.map(e => [e.kind, e.readinessUnverified, e.members.length])).toEqual([["saved", true, 21], ["derived", true, 0]]);
    const savedRow = computeExplorerRows(view.get(), snap).findIndex(r => r.key === "terminal:saved:fixture");
    view.dispatch({ type: "select", index: savedRow });
    const before = view.get();
    view.dispatch({ type: "activate" }); await refresh();
    expect(view.get().terminalView).toBe("saved:fixture");
    let screen = draw(cols, rows);
    expect(screen.lines.every(line => line.length <= cols && !/[\r\n]/.test(line))).toBe(true);
    expect(screen.lines.join("\n")).toContain("Open terminals");
    const preview = must(must(snap.terminals, "terminals").preview, "terminal preview");
    // OPR.0.6.0.8: Herdr pages hold 16 (4×4); 19 openable members → 16 + 3 (2×2, one blank).
    expect(preview.grids.map(g => [g.columns, g.rows, g.blanks])).toEqual([[4, 4, 0], [2, 2, 1]]);
    view.dispatch({ type: "terminal-page", page: 1 }); await refresh();
    const detail = terminalLines(view.get(), snap, 50).map(l => l.text).join("\n");
    expect(detail).toContain("blank"); expect(detail).toContain("member-19"); expect(detail).toContain("Unavailable · missing"); expect(detail).toContain("remote-http");
    screen = draw(cols, rows);
    expect(screen.lines.join("\n")).toContain("Page 2/2");
    expect(effects).toEqual([]); expect(requests.every(r => r.startsWith("GET /api/terminal/"))).toBe(true);
    // Attention is a side trip: Help and Back must preserve this exact preview page.
    view.dispatch(parseCommand("attention"));
    view.dispatch({ type: "attention-open", id: "queue:fixture-request" });
    view.dispatch({ type: "palette-open" });
    expect(draw(cols, rows).lines.join("\n")).toContain("Esc return");
    view.dispatch({ type: "palette-close" });
    expect(view.get().attentionOpen).toBe("queue:fixture-request");
    view.dispatch({ type: "back" });
    expect(view.get().attentionOpen).toBeNull();
    view.dispatch({ type: "back" }); await refresh();
    expect(view.get()).toMatchObject({ section: "terminals", terminalView: "saved:fixture", terminalPage: 1 });
    screen = draw(cols, rows);
    expect(screen.lines.join("\n")).toContain("Page 2/2");
    const open = must(screen.contentTargets.find(t => t.action.type === "act"), "act target").action;
    if (open.type !== "act" || open.act !== "open-terminal") throw new Error("missing explicit Open");
    const result = await client.openTerminal(open.view, open.expectedPlan);
    expect(result.opened).toEqual(preview.composed.opened.map(m => m.seat));
    expect(result.absent).toHaveLength(1); expect(result.degraded).toHaveLength(1);
    const pageSizes = preview.composed.pages.map(p => p.length);
    const firstPageSize = must(pageSizes[0], "first page size");
    const secondPageSize = must(pageSizes[1], "second page size");
    expect(effects.map(e => e.method)).toEqual(["openSpace", ...Array<string>(firstPageSize - 1).fill("splitPane"), "openTab", ...Array<string>(secondPageSize - 1).fill("splitPane"), "selectTab"]);
    view.dispatch({ type: "back" }); await refresh();
    expect(view.get().terminalView).toBe(before.terminalView);
    expect(view.get().selection).toBe(before.selection);
  });

  it("refuses a changed plan before any launch, then allows a fresh preview", async () => {
    const p = await client.previewTerminal("saved:fixture"); alive = false;
    await expect(client.openTerminal(p.view, p.planId)).rejects.toThrow(/409.*changed/);
    expect(effects).toEqual([]);
    const fresh = await client.previewTerminal(p.view);
    expect(fresh.planId).not.toBe(p.planId);
    expect((await client.openTerminal(fresh.view, fresh.planId)).opened).toHaveLength(18); // 19 openable, one now down
  });

  it("offers the same explicit window action without Herdr, before any effect", async () => {
    providerAlive = false;
    view.dispatch({ type: "terminal-preview", view: "saved:fixture" }); await refresh();
    const lines = terminalLines(view.get(), snap, 70);
    expect(lines.map(l => l.text).join("\n")).toContain("Open terminals");
    const preview = must(must(snap.terminals, "terminals").preview, "terminal preview");
    expect(lines.find(l => l.action?.type === "act")?.action).toEqual({
      type: "act", act: "open-terminal", view: "saved:fixture", expectedPlan: preview.planId,
    });
    expect(lines.some(l => l.action?.type === "back")).toBe(true);
    const narrow = terminalLines(view.get(), snap, 54).map(line => line.text).join(" ").replace(/\s+/g, " ");
    expect(narrow).toContain("On a desktop");
    expect(narrow).toContain("Without Herdr it stops and tells you to run rig setup");
    const screen = draw(80, 24);
    expect(screen.lines.join("\n")).toContain("Open terminals");
    expect(screen.contentTargets.some(t => t.action.type === "act" && t.action.act === "open-terminal")).toBe(true);
    expect(lines.findIndex(l => l.action?.type === "act")).toBeLessThan(lines.findIndex(l => l.text.startsWith("Page ")));
    expect(effects).toEqual([]);
  });

  it("keeps the selected daemon explicit in desktop guidance for remote members", async () => {
    providerAlive = false;
    const remote = { id: "remote view", name: "Remote", members: [{ seat: "quoted-seat", tmuxSession: "seat with spaces", host: "remote", readOnly: true }] };
    const passive = (): Promise<never> => Promise.reject(new Error("must remain passive"));
    const provider = new HerdrAppProvider({ layout: () => Promise.reject(new Error("must remain passive: no window")), openSpace: passive, openTab: passive, splitPane: passive, selectTab: passive, renameSpace: passive, renameTab: passive, parkTerminal: passive }, hcViewPaneCommands);
    service = new TerminalService({ paneCommands: hcViewPaneCommands, resolveProvider: () => provider, viewsStore: { get: () => remote, list: () => [remote] }, listRigNames: () => [], listRigSeats: () => null, listPodSeats: () => null, listScopeSeats: () => null, resolveHost: () => ({ id: "remote", transport: "ssh", target: "other.example", user: "viewer" }), hasSession: () => { throw new Error("remote is not a local session"); } });
    client = new DaemonClient({ baseUrl: "http://selected.example:7654", fetchImpl: (async (url, init) => {
      const u = new URL(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url);
      const app: Hono<{ Variables: { terminalService: TerminalService } }> = new Hono(); app.use("*", async (c, next) => { c.set("terminalService", service); await next(); }); app.route("/api/terminal", terminalRoutes());
      return app.request(u.pathname + u.search, init);
    }) });
    view.dispatch({ type: "terminal-preview", view: "saved:remote view" }); await refresh();
    const text = terminalLines(view.get(), snap, 1000).map(line => line.text).join("\n");
    expect(text).toContain("http://selected.example:7654");
    expect(text).toContain("saved:remote view");
    expect(text).toContain("selected daemon's desktop");
    expect(text).toContain("Headless or remote");
    const preview = must(must(snap.terminals, "terminals").preview, "terminal preview");
    const firstPage = must(preview.composed.pages[0], "first page");
    const command = must(firstPage[0], "first pane").paneCommand;
    expect(text).toContain(`env -u TMUX ${command.replace(/^ssh /, "ssh -t ")}`);
    // A remote seat is reached through hc's machine link: no ssh, and an observer, so a viewer can't type.
    expect(command).toMatch(/^hc attach --observe -- 'remote\//);
    expect(text).not.toContain("ssh");
    expect(effects).toEqual([]);
  });

  it("preserves a failed Open as failure, without a success notice", async () => {
    const p = await client.previewTerminal("saved:fixture"); failPage = true;
    await expect(client.openTerminal(p.view, p.planId)).rejects.toThrow("fixture layout refused");
    expect(effects.filter(e => e.method === "openSpace")).toHaveLength(2);
  });

  it("keeps wrapped partial/failure receipts readable across layout and refresh", async () => {
    view.dispatch({ type: "terminal-preview", view: "saved:fixture" }); await refresh();
    view.dispatch({ type: "terminal-result", view: "saved:fixture", message: "Partial Open: 9 opened, 1 absent, 6 degraded. Herdr refused page two." });
    draw(80, 24); await refresh(); draw(80, 24);
    expect(terminalLines(view.get(), snap, 40).map(l => l.text).join(" ").replace(/\s+/g, " ")).toContain("Herdr refused page two.");
  });

  it("shows the window outcome in the content pane for direct rig actions, across refresh", async () => {
    const message = terminalWindowNotice("rig:fixture", {
      provider: "tmux", ok: true, opened: ["advisor", "operator"], absent: [], degraded: [], pages: 1,
      notes: ["Check the new terminal shows the intended view."],
    });
    view.dispatch({ type: "notice", message });
    draw(80, 24); await refresh();
    const screen = draw(80, 24);
    expect(screen.lines.join("\n")).toContain("ACTION RESULT");
    expect(screen.lines.join("\n")).toContain("2 tiles prepared");
    expect(screen.lines.every(line => !/[\r\n]/.test(line))).toBe(true);
    expect(view.get().notice).toBe(message);
  });
});

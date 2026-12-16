// workspaces-2d1: a daemon that stops (or stops answering) WHILE the TUI is open is named as such, the Explorer keeps the last tree it
// knew (marked stale) instead of collapsing, the recovery screen is offered, and the TUI recovers by itself when the daemon answers again.
//
// Found by the workspaces-eig TUI survey (verify-screen, release-7 58ab4538b): after `rig daemon stop` (or kill -STOP) the header said only
// "Could not refresh · refresh to Retry"; opening another rig then emptied the Explorer (every rig gone, the host renamed "local") and the
// "daemon is stopped / s start" screen was reachable only by pressing S, which nothing on screen pointed to.
//
// These rows drive the real DaemonClient, page reader, hydrate, refresh owner and renderer, in process, against a fixture daemon whose
// transport can be cut (fetch rejects: the daemon is stopped) or hung (the request times out: the daemon is paused).
import { describe, expect, it } from "vitest";
import { createLiveRefresh } from "../src/live.js";
import { DaemonClient } from "../src/daemon-client.js";
import { hydrateSnapshot } from "../src/hydrate.js";
import { pageReadKey } from "../src/page-read.js";
import { computeExplorerRows, createViewState, emptySnapshot } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import type { FleetSnapshot } from "../src/types.js";
import { displayTime } from "../src/time.js";

const TARGET = "http://127.0.0.1:7499";
const T0 = Date.parse("2031-07-08T09:00:00.000Z");
it("keeps userinfo out of a directly rendered down-target status", () => {
  const raw = "http://alice:synthetic-secret-e9nvl@host.invalid:7433";
  const view = createViewState({ instanceId: "direct-render" });
  const screen = renderScreen(view.get(), emptySnapshot(), {
    cols: 160, rows: 24,
    load: { inFlight: false, settled: true, unreachable: { since: T0, detail: "unavailable", target: raw } },
  });
  const output = screen.lines.join("\n");
  expect(output).toContain("Daemon not answering at http://host.invalid:7433");
  expect(output).not.toContain("synthetic-secret-e9nvl");
});
type Mode = "up" | "stopped" | "hung" | "erroring" | "partial";

/** A fixture daemon with two rigs. `mode` is read on every request. */
function fixture() {
  const state = { mode: "up" as Mode };
  /** What the daemon does with one request: answers (a Response) or fails to answer (throws, as a refused or timed-out fetch rejects). */
  const answer = (input: string | URL | Request): Response => {
    const u = new URL(input instanceof Request ? input.url : input);
    if (state.mode === "stopped") throw new TypeError("fetch failed");
    if (state.mode === "hung") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    if (state.mode === "erroring") return Response.json({ error: "boom" }, { status: 500 });
    if (state.mode === "partial" && u.pathname === "/api/rigs/summary") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    if (u.pathname === "/healthz") return Response.json({ selfHostId: "host-66bc0b44" });
    if (u.pathname === "/api/rigs/summary") return Response.json([
      { id: "r-alpha", name: "alpha", lifecycleState: "running" },
      { id: "r-beta", name: "beta", lifecycleState: "running" },
    ]);
    return Response.json([]);
  };
  const fetchImpl = ((input: string | URL | Request) => {
    try { return Promise.resolve(answer(input)); } catch (error) { return Promise.reject(error instanceof Error ? error : new Error(String(error))); }
  }) as typeof fetch;
  return { state, client: new DaemonClient({ baseUrl: TARGET, fetchImpl }) };
}

function harness() {
  const daemon = fixture();
  let clock = T0;
  let snap: FleetSnapshot | undefined;
  const view = createViewState({
    instanceId: "tui-2d1",
    getSnapshot: () => {
      if (!snap) throw new Error("Expected initialized snapshot");
      return snap;
    },
  });
  const selectedRig = () => view.get().drill.find((part) => part.kind === "rig")?.name ?? null;
  const live = createLiveRefresh({
    target: TARGET,
    scopeKey: () => pageReadKey(view.get()),
    hydrate: (page, signal) => hydrateSnapshot(daemon.client.forPage(page, signal), new Map(), view.get().scopesMission, null, selectedRig(), view.get()),
    onFrame: () => { /* noop */ }, now: () => clock,
  });
  snap = live.snapshot();
  const refresh = async () => { await live.refresh(); snap = live.snapshot(); };
  const rigNames = () => live.snapshot().hosts.flatMap((host) => host.rigs.map((rig) => rig.name)).sort();
  const hostNames = () => live.snapshot().hosts.map((host) => host.name);
  const screen = () => renderScreen(view.get(), live.snapshot(), { cols: 120, rows: 40, nowMs: clock, load: live.load() });
  const header = () => {
    const line = screen().lines[0];
    if (line === undefined) throw new Error("Expected header line");
    return line;
  };
  const openRig = (name: string) => view.dispatch({ type: "drill", resource: "rig", name, target: { host: "host-66bc0b44" } });
  return { daemon, view, live, refresh, rigNames, hostNames, screen, header, openRig, advance: (ms: number) => { clock += ms; } };
}

describe("workspaces-2d1: the daemon stops answering while the TUI is open", () => {
  for (const cut of ["stopped", "hung"] as const) {
    it(`RED: a ${cut} daemon is named in the header, and opening another rig keeps the Explorer's last tree`, async () => {
      const h = harness();
      await h.refresh();
      expect(h.rigNames()).toEqual(["alpha", "beta"]);
      h.openRig("alpha"); await h.refresh();
      h.advance(60_000);
      h.daemon.state.mode = cut;                       // `rig daemon stop`, or kill -STOP
      await h.refresh();                               // the operator types `refresh`
      const since = displayTime(new Date(T0 + 60_000).toISOString(), h.view.get().timeZone);
      expect(h.header(), "named, with its target and since when").toContain(`Daemon not answering at ${TARGET} since ${since}`);
      expect(h.header(), "the recovery screen is offered").toContain("S recovery");
      h.advance(5_000);
      h.view.dispatch({ type: "back" });
      h.openRig("beta"); await h.refresh();            // Down and Enter on another rig
      expect(h.rigNames(), "the Explorer keeps the rigs it knew").toEqual(["alpha", "beta"]);
      expect(h.hostNames(), "the host keeps its name").toEqual(["host-66bc0b44"]);
      expect(h.live.load().stale, "the kept tree is marked stale").toBe(true);
      expect(h.header(), "still named, since the FIRST missed answer").toContain(`Daemon not answering at ${TARGET} since ${since}`);
      expect(computeExplorerRows(h.view.get(), h.live.snapshot()).some((row) => row.key?.includes("beta") === true), "the opened rig is in the Explorer").toBe(true);
      const page = h.screen().lines.join("\n");
      expect(page, "the page says why it is empty, plainly").toContain("✕ beta not read: the daemon is not answering (named above) · S recovery");
      expect(page).not.toContain("Reading beta…");
      h.live.close();
    });
  }

  it("when the daemon answers again the TUI recovers by itself: the name clears and fresh reads are adopted", async () => {
    const h = harness();
    await h.refresh();
    h.daemon.state.mode = "stopped";
    await h.refresh();
    expect(h.live.load().unreachable).toBeDefined();
    h.daemon.state.mode = "up";
    h.advance(30_000);
    await h.refresh();                                 // the quiet refresh or the event stream's reconnect
    expect(h.live.load().unreachable).toBeUndefined();
    expect(h.header()).not.toContain("Daemon not answering");
    expect(h.live.snapshot().readErrors).toEqual([]);
    expect(h.rigNames()).toEqual(["alpha", "beta"]);
    h.live.close();
  });

  it("control: a daemon that ANSWERS with errors is not called not-answering (it is reachable); its reads fail as before", async () => {
    const h = harness();
    await h.refresh();
    h.daemon.state.mode = "erroring";
    await h.refresh();
    expect(h.live.load().unreachable).toBeUndefined();
    expect(h.header()).not.toContain("Daemon not answering");
    expect(h.header()).toMatch(/Could not refresh|Read failed/);
    expect(h.screen().lines.join("\n")).not.toContain("the daemon is not answering");
    h.live.close();
  });

  it("control: one read times out while the daemon answers the others: that is a failed read, not a daemon that stopped answering", async () => {
    const h = harness();
    await h.refresh();
    h.daemon.state.mode = "partial";
    await h.refresh();
    expect(h.live.load().unreachable).toBeUndefined();
    expect(h.header()).not.toContain("Daemon not answering");
    // workspaces-yl3 review N3 / nrxj: a read past its deadline reads "timed out", words first (it was the TimeoutError's own message)
    expect(h.live.snapshot().readErrors.join()).toContain("timed out · GET /api/rigs/summary");
    h.live.close();
  });

  it("control: before the daemon has ever answered (a stopped daemon at launch) the TUI names it the same way", async () => {
    const h = harness();
    h.daemon.state.mode = "stopped";
    await h.refresh();
    expect(h.header()).toContain(`Daemon not answering at ${TARGET} since ${displayTime(new Date(T0).toISOString(), h.view.get().timeZone)}`);
    const page = h.screen().lines.join("\n");
    expect(page).toContain("✕ Rigs not read: the daemon is not answering (named above) · S recovery");
    expect(page, "no internal wording").not.toContain("honest-empty");
    h.live.close();
  });
});

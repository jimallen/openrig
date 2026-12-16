// workspaces-6v0: `rig <name>` for a rig that came up since the TUI's last read opens it on the first try. A name the held rig list does
// not contain is read again before the TUI calls it absent, as the empty-snapshot path already did (pendingDrill, resolved after the read).
//
// Found by verify-screen (release-7 58ab4538b): `rig up` a second rig "late", then `rig late` in the TUI 2 s later answered
// `no such rig "late"` from the list read up to 30 s earlier and the view stayed put; the same command worked 5 s later.
//
// The rows drive the real DaemonClient, page reader, hydrate, refresh owner, view reducer and pending-address resolver, in process.
import { describe, expect, it } from "vitest";
import { createLiveRefresh } from "../src/live.js";
import { DaemonClient } from "../src/daemon-client.js";
import { hydrateSnapshot } from "../src/hydrate.js";
import { pageReadKey } from "../src/page-read.js";
import { createViewState } from "../src/state.js";
import { resolvePendingAddress } from "../src/pending-address.js";
import type { FleetSnapshot } from "../src/types.js";

const HOST = "host-1a8ca979";

function harness() {
  const daemon = { rigs: ["first"], down: false };
  const answer = (input: string | URL | Request): Response => {
    const u = new URL(input instanceof Request ? input.url : input);
    if (daemon.down) throw new TypeError("fetch failed");
    if (u.pathname === "/healthz") return Response.json({ selfHostId: HOST });
    if (u.pathname === "/api/rigs/summary") return Response.json(daemon.rigs.map((name) => ({ id: `r-${name}`, name, lifecycleState: "running" })));
    return Response.json([]);
  };
  const fetchImpl = ((input: string | URL | Request) => {
    try { return Promise.resolve(answer(input)); } catch (error) { return Promise.reject(error instanceof Error ? error : new Error(String(error))); }
  }) as typeof fetch;
  const client = new DaemonClient({ baseUrl: "http://127.0.0.1:7498", fetchImpl });
  let snap: FleetSnapshot | undefined;
  const view = createViewState({
    instanceId: "tui-6v0",
    getSnapshot: () => {
      if (!snap) throw new Error("snapshot not initialized");
      return snap;
    },
  });
  const selectedRig = () => view.get().drill.find((part) => part.kind === "rig")?.name ?? null;
  const live = createLiveRefresh({
    scopeKey: () => pageReadKey(view.get()),
    hydrate: (page, signal) => hydrateSnapshot(client.forPage(page, signal), new Map(), view.get().scopesMission, null, selectedRig(), view.get()),
    onFrame: () => { /* noop */ }, now: () => Date.parse("2031-08-09T10:00:00.000Z"),
  });
  snap = live.snapshot();
  /** What main.ts does around every command: the refresh it requests, then each frame's pending-address check (draw). */
  const settle = async () => {
    for (let i = 0; i < 4; i += 1) {
      await live.refresh(); snap = live.snapshot();
      if (!resolvePendingAddress(view, live.load())) break;
    }
  };
  /** The operator types `rig <name>` and presses Enter. */
  const command = async (name: string) => { view.dispatch({ type: "drill", resource: "rig", name }); snap = live.snapshot(); await settle(); };
  const drill = () => view.get().drill.map((part) => `${part.kind}:${part.name}`);
  return { daemon, view, live, settle, command, drill };
}

describe("workspaces-6v0: a drill to a name the held list lacks reads again before answering", () => {
  it("RED: a rig that came up after the last read opens on the first try (the bead's steps)", async () => {
    const h = harness();
    await h.settle();
    await h.command("first");
    expect(h.drill()).toEqual([`host:${HOST}`, "rig:first"]);
    h.daemon.rigs = ["first", "late"];                // `rig up late` from another shell; the TUI's list still says only "first"
    await h.command("late");
    expect(h.view.get().lastError, "not declared absent from the stale list").toBeFalsy();
    expect(h.drill()).toEqual([`host:${HOST}`, "rig:late"]);
    h.live.close();
  });

  it("control: a name the daemon does not serve is still `no such rig` after the fresh read, and the view stays where it was typed", async () => {
    const h = harness();
    await h.settle();
    await h.command("first");
    await h.command("nope");
    expect(h.view.get().lastError).toBe('no such rig "nope"');
    expect(h.drill()).toEqual([`host:${HOST}`, "rig:first"]);
    expect(h.view.get().pendingDrill ?? null).toBeNull();
    h.live.close();
  });

  it("Back after the waited drill opens the rig returns to where it was typed", async () => {
    const h = harness();
    await h.settle();
    await h.command("first");
    h.daemon.rigs = ["first", "late"];
    await h.command("late");
    expect(h.drill()).toEqual([`host:${HOST}`, "rig:late"]);
    h.view.dispatch({ type: "back" });
    expect(h.drill()).toEqual([`host:${HOST}`, "rig:first"]);
    h.live.close();
  });

  it("moving away before the read answers cancels the waiting drill: it never opens later", async () => {
    const h = harness();
    await h.settle();
    await h.command("first");
    h.daemon.rigs = ["first", "late"];
    h.view.dispatch({ type: "drill", resource: "rig", name: "late" });
    expect(h.view.get().pendingDrill).toMatchObject({ resource: "rig", name: "late" });
    h.view.dispatch({ type: "back" });                // the operator moves on before the read lands
    expect(h.view.get().pendingDrill ?? null).toBeNull();
    await h.settle();
    expect(h.drill()).toEqual([]);                     // where Back went (the Topology root), not rig:late
    h.live.close();
  });

  it("control: when the fresh read fails, absence is not claimed (the resolve-pending guard)", async () => {
    const h = harness();
    await h.settle();
    await h.command("first");
    h.daemon.down = true;
    await h.command("late");
    expect(h.view.get().lastError ?? "").toMatch(/^could not confirm rig "late"/);
    h.live.close();
  });
});

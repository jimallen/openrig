// workspaces-rang: a seat's placement in this host's own Herdr app. The domain is driven through in-memory fakes of its two outbound ports; the
// adapters are driven through fakes of the app port (and the real herdr-app CLI adapter over a fake exec) and of the hc client.
import { describe, expect, it } from "vitest";
import { logicalId } from "../src/domain/logical-id.js";
import {
  NO_SEAT_TERMINAL, placementOf, rigSpaceName, seatPlacementReader,
  type AppView, type AppViewReading, type PlacementSeat, type SeatTerminals, type SeatTerminalsReading, type ShownAt,
} from "../src/domain/seat-placement/seat-placement.js";
import { herdrAppSeatView } from "../src/adapters/herdr-app-seat-view.js";
import { hcSeatTerminals } from "../src/adapters/hc-seat-terminals.js";
import { createHerdrAppCli, type HerdrAppExec } from "../src/adapters/herdr-app-cli.js";
import { HerdrAppUnavailableError } from "../src/domain/terminal/herdr-app-provider.js";
import { rigSpaceId } from "../src/adapters/hc-placement.js";
import { SEAT_LABEL, hcTerminalName } from "../src/adapters/hc-seat.js";
import type { AppLayout, AppPort } from "../src/domain/terminal/herdr-app-port.js";

const seat = (session: string, rig = "openrig"): PlacementSeat => {
  const member = session.split("@")[0]!;
  return { rigName: rig, logicalId: logicalId(member.replace("-", ".")), sessionName: session };
};
const impl = seat("build-impl@openrig");
const shown = (entries: Record<string, ShownAt[]>): AppViewReading => ({ kind: "read", shown: new Map(Object.entries(entries)) });
const terminals = (entries: Record<string, string>): SeatTerminalsReading => ({ kind: "read", addressOf: new Map(Object.entries(entries)) });

describe("placementOf (workspaces-rang)", () => {
  it("is placed when the app shows the seat's terminal in a tab of its rig's space", () => {
    expect(placementOf(impl, shown({ t8v: [{ space: "rig:openrig", tab: "build" }] }), terminals({ "build-impl@openrig": "t8v" })))
      .toEqual({ state: "placed", space: "rig:openrig", tab: "build" });
  });

  it("is placed when one of several places is in its rig's space, whichever comes first", () => {
    expect(placementOf(impl, shown({ t8v: [{ space: "~", tab: "1" }, { space: "rig:openrig", tab: "build" }] }), terminals({ "build-impl@openrig": "t8v" })))
      .toEqual({ state: "placed", space: "rig:openrig", tab: "build" });
  });

  it("is unplaced, naming where, when the app shows the terminal only outside its rig's space", () => {
    expect(placementOf(impl, shown({ t8v: [{ space: "rig:other", tab: "build" }] }), terminals({ "build-impl@openrig": "t8v" })))
      .toEqual({ state: "unplaced", shownIn: { space: "rig:other", tab: "build" } });
  });

  it("is unplaced when the app answered and does not show the seat's terminal at all", () => {
    expect(placementOf(impl, shown({ t8x: [{ space: "rig:openrig", tab: "build" }] }), terminals({ "build-impl@openrig": "t8v" })))
      .toEqual({ state: "unplaced", shownIn: null });
    expect(placementOf(impl, shown({}), terminals({ "build-impl@openrig": "t8v" }))).toEqual({ state: "unplaced", shownIn: null });
  });

  it("is UNKNOWN, never unplaced, when the app could not be read", () => {
    expect(placementOf(impl, { kind: "unknown", reason: "no window" }, terminals({ "build-impl@openrig": "t8v" })))
      .toEqual({ state: "unknown", reason: "the app: no window" });
  });

  it("is UNKNOWN, never unplaced, when the terminal core could not be read, even with an app that shows nothing", () => {
    expect(placementOf(impl, shown({}), { kind: "unknown", reason: "no core" })).toEqual({ state: "unknown", reason: "the terminal core: no core" });
  });

  it("is UNKNOWN, never unplaced, when the core runs no terminal for the seat", () => {
    expect(placementOf(impl, shown({}), terminals({}))).toEqual({ state: "unknown", reason: NO_SEAT_TERMINAL });
  });

  it("names a rig's space exactly as the placer labels it", () => {
    for (const rig of ["openrig", "jims-team-eztrack", "kernel"]) expect(rigSpaceName(rig)).toBe(rigSpaceId(rig));
  });
});

describe("seatPlacementReader (workspaces-rang)", () => {
  const seats = [impl, seat("verify-qa@openrig"), seat("exec-cos@other", "other")];
  const counting = (view: AppViewReading, read: SeatTerminalsReading) => {
    const calls = { app: 0, terminals: 0, asked: [] as string[][] };
    const app: AppView = { read: () => { calls.app++; return Promise.resolve(view); } };
    const core: SeatTerminals = { addresses: (s) => { calls.terminals++; calls.asked.push(s.map((x) => x.sessionName)); return Promise.resolve(read); } };
    return { calls, reader: seatPlacementReader({ seats: () => seats, app, terminals: core }) };
  };

  it("reads the app and the core once per report, for the seats reported, in order", async () => {
    const { calls, reader } = counting(
      shown({ t8v: [{ space: "rig:openrig", tab: "build" }] }),
      terminals({ "build-impl@openrig": "t8v", "verify-qa@openrig": "t91" }),
    );
    const rows = await reader.read("openrig");
    expect(rows.map((r) => [r.seat.sessionName, r.placement.state])).toEqual([["build-impl@openrig", "placed"], ["verify-qa@openrig", "unplaced"]]);
    expect(calls).toEqual({ app: 1, terminals: 1, asked: [["build-impl@openrig", "verify-qa@openrig"]] });
    expect((await reader.read()).length).toBe(3);
  });

  it("asks nothing for a rig with no live seats", async () => {
    const { calls, reader } = counting(shown({}), terminals({}));
    expect(await reader.read("none")).toEqual([]);
    expect(calls.app + calls.terminals).toBe(0);
  });

  it("reads a throwing port as UNKNOWN for every seat, never unplaced", async () => {
    const reader = seatPlacementReader({
      seats: () => [impl],
      app: { read: () => Promise.reject(new Error("app exploded")) },
      terminals: { addresses: () => Promise.resolve(terminals({ "build-impl@openrig": "t8v" })) },
    });
    expect((await reader.read())[0]!.placement).toEqual({ state: "unknown", reason: "the app: app exploded" });
    const reader2 = seatPlacementReader({
      seats: () => [impl],
      app: { read: () => Promise.resolve(shown({})) },
      terminals: { addresses: () => Promise.reject(new Error("core exploded")) },
    });
    expect((await reader2.read())[0]!.placement).toEqual({ state: "unknown", reason: "the terminal core: core exploded" });
  });
});

describe("herdrAppSeatView (workspaces-rang)", () => {
  const unused = (): Promise<never> => Promise.reject(new Error("a placement read only lists the layout"));
  const appOf = (layout: () => Promise<AppLayout>): AppPort => ({
    layout, openSpace: unused, openTab: unused, splitPane: unused, selectTab: unused, renameSpace: unused, renameTab: unused, parkTerminal: unused,
  });

  it("lists every place each terminal shows, by space and tab name", async () => {
    const view = await herdrAppSeatView(appOf(() => Promise.resolve({ spaces: [
      { id: "sp1", name: "rig:openrig", tabs: [
        { id: "tb0", name: "cos", terminals: [{ terminal: "t8w", pane: "p0" }] },
        { id: "tb1", name: "build", terminals: [{ terminal: "t8v", pane: "p1" }, { terminal: "t8x", pane: "p2" }] },
      ] },
      { id: "sp2", name: "~", tabs: [{ id: "tb2", name: "1", terminals: [{ terminal: "t8v", pane: "p3" }] }] },
    ] }))).read();
    expect(view).toEqual(shown({
      t8w: [{ space: "rig:openrig", tab: "cos" }],
      t8v: [{ space: "rig:openrig", tab: "build" }, { space: "~", tab: "1" }],
      t8x: [{ space: "rig:openrig", tab: "build" }],
    }));
  });

  it("answers UNKNOWN, never an empty view, when the app port fails", async () => {
    const view = await herdrAppSeatView(appOf(() => Promise.reject(new HerdrAppUnavailableError("the Herdr app is not running", "open it")))).read();
    expect(view).toEqual({ kind: "unknown", reason: "the Herdr app is not running" });
  });

  describe("through the real herdr-app CLI adapter", () => {
    const cli = (out: Awaited<ReturnType<HerdrAppExec>>) => {
      const runs: Array<{ args: string[]; timeoutMs: number }> = [];
      const exec: HerdrAppExec = (_file, args, timeoutMs) => { runs.push({ args, timeoutMs }); return Promise.resolve(out); };
      return { runs, view: herdrAppSeatView(createHerdrAppCli("/bin/herdr-app", exec, 5000)) };
    };
    const wire = JSON.stringify({ spaces: [{ id: "sp1", name: "rig:openrig", machine: null, tabs: [{ id: "tb1", name: "cos", terminals: [{ terminal: "t8w", pane: "p1", status: "idle" }] }] }] });

    it("reads `herdr-app ls`, bounded, into the view", async () => {
      const { runs, view } = cli({ code: 0, stdout: wire, stderr: "" });
      expect(await view.read()).toEqual(shown({ t8w: [{ space: "rig:openrig", tab: "cos" }] }));
      expect(runs).toEqual([{ args: ["ls"], timeoutMs: 5000 }]);
    });

    it("is UNKNOWN when no window is open, when herdr-app is missing, and when the answer is unreadable", async () => {
      expect((await cli({ code: 1, stdout: "", stderr: "no window" }).view.read()).kind).toBe("unknown");
      expect((await cli({ code: null, stdout: "", stderr: "", missing: true }).view.read()).kind).toBe("unknown");
      expect((await cli({ code: 0, stdout: "not json", stderr: "" }).view.read()).kind).toBe("unknown");
      expect((await cli({ code: 0, stdout: JSON.stringify({ spaces: "x" }), stderr: "" }).view.read()).kind).toBe("unknown");
      expect((await cli({ code: null, stdout: "", stderr: "" }).view.read()).kind).toBe("unknown");
    });
  });
});

describe("hcSeatTerminals (workspaces-rang)", () => {
  const term = (session: string, address: string, labelled = session) =>
    ({ address, name: hcTerminalName(session), labels: { [SEAT_LABEL]: labelled }, argv: [], cwd: "/", state: "live", created_ms: 0, screen: "", cols: 80, rows: 24 });
  const client = (answer: () => Promise<unknown>) => {
    const calls: Array<{ method: string; params: unknown; options: unknown }> = [];
    return { calls, c: { call: <T,>(method: string, params?: unknown, options?: unknown) => { calls.push({ method, params, options }); return answer() as Promise<T>; } } };
  };

  it("maps each seat to the live terminal named for it and labelled with it, in one bounded list call", async () => {
    const { calls, c } = client(() => Promise.resolve({ terminals: [
      term("build-impl@openrig", "t8v"),
      term("verify-qa@openrig", "t91", "someone-else@openrig"),
      { ...term("exec-cos@openrig", "t8w"), name: "s-not-the-digest" },
    ] }));
    const read = await hcSeatTerminals(c, 1234).addresses([impl, seat("verify-qa@openrig"), seat("exec-cos@openrig")]);
    expect(read).toEqual(terminals({ "build-impl@openrig": "t8v" }));
    expect(calls).toEqual([{ method: "terminal.list", params: {}, options: { timeoutMs: 1234 } }]);
  });

  it("is UNKNOWN with no core, a failing core and an unreadable list", async () => {
    expect((await hcSeatTerminals(undefined).addresses([impl])).kind).toBe("unknown");
    expect(await hcSeatTerminals(client(() => Promise.reject(new Error("refused"))).c).addresses([impl])).toEqual({ kind: "unknown", reason: "refused" });
    expect((await hcSeatTerminals(client(() => Promise.resolve({})).c).addresses([impl])).kind).toBe("unknown");
    expect((await hcSeatTerminals(client(() => Promise.resolve(null)).c).addresses([impl])).kind).toBe("unknown");
  });
});

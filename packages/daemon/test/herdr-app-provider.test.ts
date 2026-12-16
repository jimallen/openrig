// hc cutover W37: `rig terminal open` has a working app path. The daemon's only provider spoke the OLD herdr multiplexer's
// control socket, so against the Herdr app every open answered `herdr_unavailable` (live-pi-hc-20261101.md 4b). These rows pin
// the app provider with an injected `AppPort` and, for the real `herdr-app` boundary, `createHerdrAppCli` over an injected exec.
// The real-process and private-core proof is herdr-app-provider.real.test.ts. No app is started anywhere.
import { hcViewPaneCommands } from "../src/adapters/hc-view-pane-commands.js";
import { describe, expect, it } from "vitest";
import type { AppLayout, AppPort } from "../src/adapters/hc-placement.js";
import type { AppOpenedTab } from "../src/domain/terminal/herdr-app-port.js";
import {
  balancedSplits, HerdrAppCommandError, HerdrAppProvider, HerdrAppUnavailableError,
} from "../src/domain/terminal/herdr-app-provider.js";
import { createHerdrAppCli, type HerdrAppExec } from "../src/adapters/herdr-app-cli.js";
import type { ComposedPane, ComposedView } from "../src/domain/terminal/terminal-provider.js";
import { must } from "./helpers/must.js";

// Restated, not imported: rig-here's `balanced_splits` (~/.agents/scripts/rig-here, measured there on herdr-app 0.1.10),
// run for 1..8 panes. [pane to split, direction, new pane].
const RIG_HERE_SPLITS: Record<number, [number, string, number][]> = {
  1: [], 2: [[0, "right", 1]], 3: [[0, "right", 1], [1, "down", 2]],
  4: [[0, "right", 2], [0, "down", 1], [2, "down", 3]],
  5: [[0, "right", 2], [0, "down", 1], [2, "down", 4], [2, "right", 3]],
  6: [[0, "right", 3], [0, "down", 2], [0, "right", 1], [3, "down", 5], [3, "right", 4]],
  7: [[0, "right", 3], [0, "down", 2], [0, "right", 1], [3, "down", 5], [3, "right", 4], [5, "right", 6]],
  8: [[0, "right", 4], [0, "down", 2], [0, "right", 1], [2, "right", 3], [4, "down", 6], [4, "right", 5], [6, "right", 7]],
};

describe("balancedSplits", () => {
  it.each(Object.keys(RIG_HERE_SPLITS).map(Number))("%i panes are split as rig-here splits them", (n) => {
    expect(balancedSplits(n).map((s) => [s.pane, s.direction, s.new])).toEqual(RIG_HERE_SPLITS[n]);
  });
  it.each([1, 2, 5, 9, 16])("%i panes: every new pane is made once, after the pane it splits", (n) => {
    const made = new Set([0]);
    for (const s of balancedSplits(n)) {
      expect(made.has(s.pane), `pane ${String(s.pane)} exists before it is split`).toBe(true);
      expect(made.has(s.new), `pane ${String(s.new)} is new`).toBe(false);
      made.add(s.new);
    }
    expect([...made].sort((a, b) => a - b)).toEqual([...Array(n).keys()]);
  });
});

const pane = (seat: string, command = `'/x/hc' attach -- 'term-${seat}'`): ComposedPane => ({ seat, label: seat, paneCommand: command, readOnly: false });
const view = (pages: ComposedPane[][], extra: Partial<ComposedView> = {}): ComposedView => ({
  id: "demo", opened: pages.flat(), absent: [], degraded: [], pages, ...extra,
});

// A call that throws becomes a rejected promise, as an app that refuses does.
const settle = <T,>(run: () => T): Promise<T> => new Promise((resolve) => { resolve(run()); });

/** An AppPort that behaves like the app for the operations the provider uses, and records every call under the port's own method name. */
function fakeApp(opts: { down?: boolean; failDo?: (command: string, args: Record<string, unknown>, n: number) => boolean } = {}) {
  const calls: { command: string; args: Record<string, unknown> }[] = [];
  // A window that already shows something else: the new terminal must be found by its own address, not by being first.
  const spaces: AppLayout["spaces"] = [{ id: "sp0", name: "someone else's", tabs: [{ id: "tb0", name: "t", terminals: [{ terminal: "t0", pane: "pn0" }] }] }];
  let seq = 0;
  let doCount = 0;
  const act = (command: string, args: Record<string, unknown>): number => {
    calls.push({ command, args });
    doCount++;
    if (opts.failDo?.(command, args, doCount)) throw new HerdrAppCommandError(`herdr-app do ${command} failed: refused`);
    return ++seq;
  };
  const addTab = (id: number, spaceId: string, spaceName: string, tabName: string): AppOpenedTab => {
    let space = spaces.find((s) => s.id === spaceId);
    if (!space) { space = { id: `sp${String(id)}`, name: spaceName, tabs: [] }; spaces.push(space); }
    space.tabs.push({ id: `tb${String(id)}`, name: tabName, terminals: [{ terminal: `t${String(id)}`, pane: `pn${String(id)}` }] });
    return { space: space.id, tab: `tb${String(id)}`, terminal: `t${String(id)}` };
  };
  const app: AppPort = {
    layout() {
      calls.push({ command: "ls", args: {} });
      if (opts.down) return Promise.reject(new HerdrAppUnavailableError("the Herdr app is not running (herdr-app ls found no window)"));
      return Promise.resolve({ spaces: structuredClone(spaces) });
    },
    openSpace: (spec) => settle(() => addTab(act("openSpace", { ...spec }), "", spec.name, spec.firstTabName)),
    openTab: (spec) => settle(() => addTab(act("openTab", { ...spec }), spec.space, "", spec.name)),
    splitPane: (spec) => settle(() => ({ pane: `pn${String(act("splitPane", { ...spec }))}` })),
    selectTab: (tab) => settle(() => { act("selectTab", { tab }); }),
    renameSpace: () => Promise.reject(new Error("not used by the provider")),
    renameTab: () => Promise.reject(new Error("not used by the provider")),
    parkTerminal: () => Promise.reject(new Error("not used by the provider")),
  };
  return { app, calls, spaces };
}

describe("HerdrAppProvider.openView", () => {
  it("refuses by name, and touches nothing, when no app window answers", async () => {
    const f = fakeApp({ down: true });
    const result = await new HerdrAppProvider(f.app, hcViewPaneCommands).openView(view([[pane("a@r")]]));
    expect(result).toMatchObject({ provider: "herdr", ok: false, opened: [], pages: 0, code: "herdr_unavailable" });
    expect(result.error).toMatch(/Herdr app is not running.*nothing was opened/);
    expect(f.calls.map((c) => c.command)).toEqual(["ls"]);
  });

  it("one seat: one new space and tab running the composed command as sh -c, named for the view, never rig:", async () => {
    const f = fakeApp();
    const result = await new HerdrAppProvider(f.app, hcViewPaneCommands).openView(view([[pane("a@r", "'/x/hc' attach -- 'term a'")]]));
    expect(result).toMatchObject({ ok: true, opened: ["a@r"], pages: 1, absent: [], degraded: [] });
    const made = f.calls.filter((c) => c.command !== "ls");
    expect(made).toEqual([{ command: "openSpace", args: { name: "view:demo", firstTabName: "view", argv: ["sh", "-c", "'/x/hc' attach -- 'term a'"] } }]);
    expect(String(must(made[0]).args["name"]).startsWith("rig:"), "rig-here owns rig:<rig> spaces and closes a duplicate").toBe(false);
  });

  it("the kernel view keeps its own space label and names each tab for what it shows", async () => {
    const f = fakeApp();
    await new HerdrAppProvider(f.app, hcViewPaneCommands).openView(view([[pane("a@r"), pane("b@r")], [pane("c@r")]], { spaceLabel: "openrig kernel" }));
    const made = f.calls.filter((c) => c.command === "openSpace" || c.command === "openTab");
    expect(must(made[0]).args).toMatchObject({ name: "openrig kernel", firstTabName: "a@r · b@r" });
    expect(must(made[1]).args).toMatchObject({ name: "c@r" });
  });

  it("three seats: splits in rig-here's order, each pane running its own command, all reported opened", async () => {
    const f = fakeApp();
    const result = await new HerdrAppProvider(f.app, hcViewPaneCommands).openView(view([[pane("a@r"), pane("b@r"), pane("c@r")]]));
    expect(result.opened.sort()).toEqual(["a@r", "b@r", "c@r"]);
    const splits = f.calls.filter((c) => c.command === "splitPane");
    expect(splits.map((c) => [c.args["direction"], (c.args["argv"] as string[])[2]])).toEqual([
      ["right", "'/x/hc' attach -- 'term-b@r'"], ["down", "'/x/hc' attach -- 'term-c@r'"],
    ]);
    // the first split is of the lead's pane (found through ls), the second of the pane the first split made
    expect(must(splits[0]).args["pane"]).toBe("pn1");
    expect(must(splits[1]).args["pane"]).toBe("pn2");
  });

  it("lists the opened seats in the composed view's order, though splits make the panes out of it", async () => {
    const f = fakeApp();
    const seats = ["a@r", "b@r", "c@r", "d@r", "e@r"];
    const result = await new HerdrAppProvider(f.app, hcViewPaneCommands).openView(view([seats.map((s) => pane(s))]));
    expect(result.opened).toEqual(seats);
  });

  it("two pages: the first page makes the space, the second a tab in it, and the first tab is selected again", async () => {
    const f = fakeApp();
    const result = await new HerdrAppProvider(f.app, hcViewPaneCommands).openView(view([[pane("a@r")], [pane("b@r")]]));
    expect(result).toMatchObject({ ok: true, pages: 2 });
    const made = f.calls.filter((c) => c.command !== "ls" && c.command !== "splitPane");
    expect(made.map((c) => c.command)).toEqual(["openSpace", "openTab", "selectTab"]);
    expect(must(made[1]).args).toMatchObject({ name: "view 2", space: "sp1" });
    expect(must(made[0]).args["firstTabName"]).toBe("view 1");
    expect(must(made[2]).args).toEqual({ tab: "tb1" });
  });

  it("a split the app refuses degrades that seat alone; a seat whose own split does not depend on it stays opened", async () => {
    // three panes: b splits a's pane, c splits b's. Refusing c leaves a and b.
    const f = fakeApp({ failDo: (command, args) => command === "splitPane" && must((args["argv"] as string[])[2]).includes("term-c@r") });
    const result = await new HerdrAppProvider(f.app, hcViewPaneCommands).openView(view([[pane("a@r"), pane("b@r"), pane("c@r")]]));
    expect(result.opened.sort()).toEqual(["a@r", "b@r"]);
    expect(result.degraded).toEqual([{ seat: "c@r", host: "herdr", reason: expect.stringContaining("herdr-app could not open the pane") as string }]);
    expect(result.ok).toBe(true);
  });

  it("a pane that was never made cannot be split: its dependants are degraded by name, not sent to the app", async () => {
    const f = fakeApp({ failDo: (command, args) => command === "splitPane" && must((args["argv"] as string[])[2]).includes("term-b@r") });
    const result = await new HerdrAppProvider(f.app, hcViewPaneCommands).openView(view([[pane("a@r"), pane("b@r"), pane("c@r")]]));
    expect(result.opened).toEqual(["a@r"]);
    expect(result.degraded.map((d) => d.seat).sort()).toEqual(["b@r", "c@r"]);
    expect(must(result.degraded.find((d) => d.seat === "c@r")).reason).toMatch(/pane to split was not made/);
    expect(f.calls.filter((c) => c.command === "splitPane")).toHaveLength(1);
  });

  it("a refused openSpace degrades every seat of the page and opens nothing", async () => {
    const f = fakeApp({ failDo: () => true });
    const result = await new HerdrAppProvider(f.app, hcViewPaneCommands).openView(view([[pane("a@r"), pane("b@r")]]));
    expect(result).toMatchObject({ ok: false, opened: [], pages: 0 });
    expect(result.degraded.map((d) => d.seat).sort()).toEqual(["a@r", "b@r"]);
    expect(f.calls.map((c) => c.command)).toEqual(["ls", "openSpace"]);
  });

  it("carries the composer's absent and degraded seats through, and an all-absent view makes no space", async () => {
    const f = fakeApp();
    const absent = [{ seat: "z@r", host: null, reason: "hc terminal z@r is not alive" }];
    const result = await new HerdrAppProvider(f.app, hcViewPaneCommands).openView(view([], { absent }));
    expect(result).toMatchObject({ ok: true, opened: [], absent, pages: 0 });
    expect(f.calls.map((c) => c.command)).toEqual(["ls"]);
  });

  it("status and liveness follow the window: alive when ls answers, not alive with the reason when it does not", async () => {
    expect(await new HerdrAppProvider(fakeApp().app, hcViewPaneCommands).liveness()).toEqual({ alive: true });
    expect(await new HerdrAppProvider(fakeApp().app, hcViewPaneCommands).status()).toEqual({ provider: "herdr", available: true, capabilities: { app: true, openSpace: true, splitPane: true } });
    const down = new HerdrAppProvider(fakeApp({ down: true }).app, hcViewPaneCommands);
    expect(await down.liveness()).toEqual({ alive: false, detail: expect.stringContaining("not running") as string });
    expect(await down.status()).toEqual({ provider: "herdr", available: false, capabilities: { app: false, openSpace: false, splitPane: false } });
  });
});

describe("createHerdrAppCli bounds each call (OF-281)", () => {
  // The seat host builds the port with 2000 ms so that a hung app cannot hold a seat launch; the provider for `rig terminal open` keeps the 30 s default.
  const timeouts = (): { seen: number[]; exec: HerdrAppExec } => {
    const seen: number[] = [];
    return { seen, exec: (_file, _args, timeoutMs) => { seen.push(timeoutMs); return Promise.resolve({ code: 0, stdout: '{"spaces":[],"ok":true}', stderr: "" }); } };
  };
  it("passes the given timeout to `ls` and to `do`", async () => {
    const { seen, exec } = timeouts();
    const app = createHerdrAppCli("h", exec, 1234);
    await app.layout();
    await app.renameTab("t", "n");
    expect(seen).toEqual([1234, 1234]);
  });
  it("without one, keeps the 30 s default for both", async () => {
    const { seen, exec } = timeouts();
    const app = createHerdrAppCli("h", exec);
    await app.layout();
    await app.renameTab("t", "n");
    expect(seen).toEqual([30_000, 30_000]);
  });
});

describe("createHerdrAppCli (the process boundary, exec injected)", () => {
  /** A successful exit that prints `stdout`; the calls it receives are recorded in `seen`. */
  const replying = (stdout: string, seen: [string, string[]][] = []): HerdrAppExec => (file, args) => { seen.push([file, args]); return Promise.resolve({ code: 0, stdout, stderr: "" }); };
  const exec = (answer: Awaited<ReturnType<HerdrAppExec>>, seen: [string, string[]][] = []): HerdrAppExec => (file, args) => { seen.push([file, args]); return Promise.resolve(answer); };

  it("layout: `herdr-app ls`, mapped to the domain layout; a non-zero exit is 'not running', a missing binary is 'not installed'", async () => {
    const seen: [string, string[]][] = [];
    await expect(createHerdrAppCli("/opt/herdr-app", exec({ code: 0, stdout: '{"spaces":[]}', stderr: "" }, seen)).layout()).resolves.toEqual({ spaces: [], unreadableTerminals: 0 });
    expect(seen).toEqual([["/opt/herdr-app", ["ls"]]]);
    await expect(createHerdrAppCli("h", exec({ code: 1, stdout: "", stderr: "no window" })).layout()).rejects.toThrow(/not running/);
    await expect(createHerdrAppCli("h", exec({ code: null, stdout: "", stderr: "", missing: true })).layout()).rejects.toThrow(/not installed/);
    await expect(createHerdrAppCli("h", exec({ code: 0, stdout: "garbage", stderr: "" })).layout()).rejects.toBeInstanceOf(HerdrAppCommandError);
  });

  describe("the layout is the domain's, mapped from the tool's wire answer (the boundary contains the wire)", () => {
    interface WireTerminal { terminal?: string; pane?: string; pane_id?: string | undefined; cwd?: string }
    interface WireTab { id?: string; name: string; extra: number; terminals?: WireTerminal[]; views?: WireTerminal[] | undefined }
    interface WireSpace { id?: string; name: string; extra: string; tabs?: WireTab[]; panels?: WireTab[] | undefined }
    interface Wire { spaces?: WireSpace[]; workspaces?: WireSpace[] | undefined }
    const wireOf = (): Wire => ({ spaces: [{ id: "sp1", name: "rig:a", extra: "dropped", tabs: [{ id: "tb1", name: "lead", extra: 1, terminals: [{ terminal: "t1", pane: "pn1", cwd: "/x" }, { terminal: "t2", pane: "pn2" }] }] }] });
    const firstSpace = (w: Wire): WireSpace => must(must(w.spaces)[0]);
    const firstTab = (w: Wire): WireTab => must(must(firstSpace(w).tabs)[0]);
    const read = (w: Wire): Promise<unknown> => createHerdrAppCli("h", exec({ code: 0, stdout: JSON.stringify(w), stderr: "" })).layout();
    const mapped = (...terminals: { terminal: string; pane: string }[]) => ({ spaces: [{ id: "sp1", name: "rig:a", tabs: [{ id: "tb1", name: "lead", terminals }] }] });
    const both = [{ terminal: "t1", pane: "pn1" }, { terminal: "t2", pane: "pn2" }];

    it("keeps the space, tab and terminal ids and names and nothing else of the tool's answer", async () => {
      await expect(read(wireOf())).resolves.toStrictEqual({ ...mapped(...both), unreadableTerminals: 0 });
    });

    // The wire's values are what the tool answered, not what its interface promises: each row below feeds the boundary a value of the wrong kind (workspaces-egy6.4, verify-screen N1).
    const rawAnswer = (space: Record<string, unknown>, tab: Record<string, unknown> = {}, terminals: unknown[] = [{ terminal: "t1", pane: "pn1" }]): string =>
      JSON.stringify({ spaces: [{ id: "sp1", name: "S", ...space, tabs: [{ id: "tb1", name: "T", terminals, ...tab }] }] });
    const readRaw = (stdout: string): Promise<unknown> => createHerdrAppCli("h", exec({ code: 0, stdout, stderr: "" })).layout();
    const failsRead = (stdout: string): Promise<void> => expect(readRaw(stdout)).rejects.toThrow(/herdr-app ls answered something unreadable/);

    it.each([5, { x: 1 }, ["a"], true, null])("a space or tab name that is not a string (%j) reaches the domain as a string", async (bad) => {
      const got = (await readRaw(rawAnswer({ name: bad }, { name: bad }))) as { spaces: { name: unknown; tabs: { name: unknown }[] }[] };
      expect(must(got.spaces[0]).name).toBe("");
      expect(must(must(got.spaces[0]).tabs[0]).name).toBe("");
    });

    it("an empty-string space or tab id fails the read", async () => {
      await failsRead(rawAnswer({ id: "" }));
      await failsRead(rawAnswer({}, { id: "" }));
    });

    it.each([7, { id: "s" }, ["s"]])("a space or tab id that is not a string (%j) fails the read, with no coercion", async (bad) => {
      await failsRead(rawAnswer({ id: bad }));
      await failsRead(rawAnswer({}, { id: bad }));
    });

    it.each(["x", null, 3, ["s"]])("a space entry that is not an object (%j) fails the read", async (bad) => {
      await failsRead(JSON.stringify({ spaces: [bad] }));
    });

    it.each(["x", null, 3, ["s"]])("a tab entry that is not an object (%j) fails the read", async (bad) => {
      await failsRead(JSON.stringify({ spaces: [{ id: "sp1", name: "S", tabs: [bad] }] }));
    });

    it.each(["t", null, 1, []])("a terminal entry that is not an object (%j) fails the read", async (bad) => {
      await failsRead(rawAnswer({}, {}, [bad]));
    });

    it("a terminal whose ids are not strings is dropped, not coerced; its string-id neighbour stays", async () => {
      await expect(readRaw(rawAnswer({}, {}, [{ terminal: 1, pane: "p" }, { terminal: "t", pane: 2 }, { terminal: "t1", pane: "p1" }]))).resolves.toStrictEqual({
        spaces: [{ id: "sp1", name: "S", tabs: [{ id: "tb1", name: "T", terminals: [{ terminal: "t1", pane: "p1" }] }] }],
        unreadableTerminals: 2,
      });
    });

    it("a terminal listed without an id or a pane is not shown to the domain; its neighbours are", async () => {
      const w = wireOf();
      must(firstTab(w).terminals).push({ terminal: "t3" }, { pane: "pn4" }, {});
      await expect(read(w)).resolves.toStrictEqual({ ...mapped(...both), unreadableTerminals: 3 });
    });

    it("a terminal whose pane field is renamed on the wire is not shown, rather than reaching the domain under another name", async () => {
      const w = wireOf();
      const t = must(must(firstTab(w).terminals)[0]);
      t.pane_id = t.pane; delete t.pane;
      await expect(read(w)).resolves.toStrictEqual({ ...mapped({ terminal: "t2", pane: "pn2" }), unreadableTerminals: 1 });
    });

    it.each<[string, (w: Wire) => void]>([
      ["a renamed spaces list", (w) => { w.workspaces = w.spaces; delete w.spaces; }],
      ["a space without an id", (w) => { delete firstSpace(w).id; }],
      ["a space whose tabs are renamed", (w) => { const sp = firstSpace(w); sp.panels = sp.tabs; delete sp.tabs; }],
      ["a tab without an id", (w) => { delete firstTab(w).id; }],
      ["a tab whose terminals are renamed", (w) => { const tab = firstTab(w); tab.views = tab.terminals; delete tab.terminals; }],
    ])("%s fails the read with the adapter's own error, so a changed wire shape stops at the boundary", async (_name, change) => {
      const w = wireOf();
      change(w);
      await expect(read(w)).rejects.toBeInstanceOf(HerdrAppCommandError);
      await expect(read(w)).rejects.toThrow(/herdr-app ls answered something unreadable/);
    });

    it.each(["[]", "null", "\"a string\"", "7"])("an answer that is not an object (%s) fails the read with the adapter's own error", async (stdout) => {
      const layout = createHerdrAppCli("h", exec({ code: 0, stdout, stderr: "" })).layout();
      await expect(layout).rejects.toBeInstanceOf(HerdrAppCommandError);
      await expect(createHerdrAppCli("h", exec({ code: 0, stdout, stderr: "" })).layout()).rejects.toThrow(/herdr-app ls answered something unreadable/);
    });
  });

  it("the port's operations are `herdr-app do <verb> <json>` with the tool's own verb and argument names; an {error} answer or a non-zero exit is a command error", async () => {
    const seen: [string, string[]][] = [];
    const split = { direction: "right" as const, pane: "p1", argv: ["sh", "-c", "x"] };
    await expect(createHerdrAppCli("h", exec({ code: 0, stdout: '{"pane":"p2"}', stderr: "" }, seen)).splitPane(split)).resolves.toEqual({ pane: "p2" });
    expect(seen).toEqual([["h", ["do", "pane.split", '{"direction":"right","pane":"p1","argv":["sh","-c","x"]}']]]);
    await expect(createHerdrAppCli("h", exec({ code: 1, stdout: '{"error":"unknown pane"}', stderr: "" })).splitPane(split)).rejects.toThrow(/pane\.split failed: unknown pane/);
    await expect(createHerdrAppCli("h", exec({ code: 0, stdout: '{"error":"x"}', stderr: "" })).openTab({ space: "s", name: "n", argv: [] })).rejects.toBeInstanceOf(HerdrAppCommandError);
    await expect(createHerdrAppCli("h", exec({ code: 1, stdout: "", stderr: "boom" })).openTab({ space: "s", name: "n", argv: [] })).rejects.toThrow(/boom/);
  });

  it("every operation maps to its verb and wire arguments, pinned one by one", async () => {
    const seen: [string, string[]][] = [];
    const app = createHerdrAppCli("h", replying("{}", seen));
    await app.openSpace({ name: "view:d", firstTabName: "view", argv: ["a"] });
    await app.openTab({ space: "sp1", name: "view 2", argv: ["b"] });
    await app.splitPane({ pane: "pn1", direction: "down", argv: ["c"] });
    await app.selectTab("tb1");
    await app.renameSpace("sp1", "rig:r");
    await app.renameTab("tb1", "cos");
    await app.parkTerminal("t1");
    expect(seen.map(([, args]) => args)).toEqual([
      ["do", "space.new", '{"name":"view:d","tab":"view","argv":["a"]}'],
      ["do", "tab.new", '{"name":"view 2","space":"sp1","argv":["b"]}'],
      ["do", "pane.split", '{"direction":"down","pane":"pn1","argv":["c"]}'],
      ["do", "tab.select", '{"id":"tb1"}'],
      ["do", "space.rename", '{"id":"sp1","name":"rig:r"}'],
      ["do", "tab.rename", '{"id":"tb1","name":"cos"}'],
      ["do", "terminal.park", '{"terminal":"t1"}'],
    ]);
  });

  it("the answers are typed: an id the app left out, or sent empty or as a number, is null", async () => {
    const answer = (stdout: string) => createHerdrAppCli("h", replying(stdout));
    await expect(answer('{"space":"sp1","tab":"tb1","terminal":"t1"}').openSpace({ name: "n", firstTabName: "t", argv: [] })).resolves.toEqual({ space: "sp1", tab: "tb1", terminal: "t1" });
    await expect(answer('{"space":"","tab":7}').openTab({ space: "sp1", name: "n", argv: [] })).resolves.toEqual({ space: null, tab: null, terminal: null });
    await expect(answer("{}").splitPane({ pane: "p", direction: "right", argv: [] })).resolves.toEqual({ pane: null });
  });
});

describe("each cause of an unavailable app names its own fix (QA G14: the wording was pinned only by an integration test on the built CLI)", () => {
  const exec = (answer: Awaited<ReturnType<HerdrAppExec>>): HerdrAppExec => () => Promise.resolve(answer);

  it("no window: the error says the app is not running, and the fix is to open it on the desktop or attach with hc", async () => {
    const err = await createHerdrAppCli("h", exec({ code: 1, stdout: "", stderr: "" })).layout().then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(HerdrAppUnavailableError);
    expect((err as HerdrAppUnavailableError).message).toContain("not running");
    expect((err as HerdrAppUnavailableError).fix).toContain("Open the Herdr app");
    expect((err as HerdrAppUnavailableError).fix).toContain("`hc attach`");
    expect((err as HerdrAppUnavailableError).fix).not.toContain("Install");
  });
  it("not installed: the fix is to install it, or attach by hand, and it is not the no-window fix", async () => {
    const err = await createHerdrAppCli("h", exec({ code: null, stdout: "", stderr: "", missing: true })).layout().then(() => null, (e: unknown) => e);
    expect((err as HerdrAppUnavailableError).message).toContain("not installed");
    expect((err as HerdrAppUnavailableError).fix).toContain("Install the Herdr app");
    expect((err as HerdrAppUnavailableError).fix).toContain("`hc attach`");
    expect((err as HerdrAppUnavailableError).fix).not.toContain("Open the Herdr app");
  });
  it.each([
    ["no window", { code: 1, stdout: "", stderr: "" } as const, "Open the Herdr app"],
    ["not installed", { code: null, stdout: "", stderr: "", missing: true } as const, "Install the Herdr app"],
  ])("openView refusing for %s puts that fix in the result's error, with nothing opened", async (_name, answer, fix) => {
    const result = await new HerdrAppProvider(createHerdrAppCli("h", exec(answer)), hcViewPaneCommands).openView(view([[pane("a@r")]]));
    expect(result).toMatchObject({ ok: false, opened: [], code: "herdr_unavailable" });
    expect(result.error).toContain("nothing was opened");
    expect(result.error).toContain(fix);
    expect(result.error).not.toContain("Start the Herdr app, then run this again");
  });
  it("an unavailable error that carries no fix falls back to the generic one", async () => {
    const app: AppPort = { ...fakeApp().app, layout: () => Promise.reject(new HerdrAppUnavailableError("custom")) };
    const result = await new HerdrAppProvider(app, hcViewPaneCommands).openView(view([[pane("a@r")]]));
    expect(result.error).toContain("Start the Herdr app, then run this again.");
  });
});

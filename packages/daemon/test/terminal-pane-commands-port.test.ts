// workspaces-19wdz (43k2 G20, F506 + F521): the domain asks the terminal for what only the terminal can say.
//
// F521: the composer, the page grid and the app provider wrote the terminal backend's own command lines (`hc attach`,
// `sh -c`, `env HERDR_AGENT=`). They now take a ViewPaneCommands port and pass it the decided facts (which machine, which
// session, read-only or not, which pane); the adapter writes the line. Each row injects a fake port whose answer no backend
// would write, so a site that still writes its own line shows up as the backend's line instead of the fake's.
//
// F506: the in-place cutover held the pane through the port method named for a tmux option (`setRemainOnExit(pane, true)`).
// It now asks the port to hold the pane, and its failure text names a pane hold, not a tmux option.
import { describe, expect, it } from "vitest";
import { composeView, type ViewMemberInput } from "../src/domain/terminal/view-composer.js";
import { buildGridRoot, type HerdrLayoutNode, type HerdrPaneNode } from "../src/domain/terminal/terminal-grid.js";
import { HerdrAppProvider } from "../src/domain/terminal/herdr-app-provider.js";
import { terminatePaneInPlace } from "../src/domain/terminal/pane-cutover.js";
import type { ViewPaneCommands, ViewPaneTarget } from "../src/domain/terminal/view-pane-commands.js";
import type { AppPort } from "../src/domain/terminal/herdr-app-port.js";
import type { ComposedPane } from "../src/domain/terminal/terminal-provider.js";
import { seatWireResult } from "../src/routes/seat-wire-code.js";

/** A port that answers in words no terminal backend writes, and records what it was asked. */
function fakeCommands() {
  const asked: { attach: { target: ViewPaneTarget; program: string | undefined }[]; run: { seat: string; agentHint: boolean }[] } = { attach: [], run: [] };
  const commands: ViewPaneCommands = {
    attach(target, program) {
      asked.attach.push({ target, program });
      return `SHOW machine=${target.machine ?? "-"} session=${target.session} ro=${String(target.readOnly)} via=${program ?? "-"}`;
    },
    run(pane, opts) {
      asked.run.push({ seat: pane.seat, agentHint: opts?.agentHint === true });
      return ["RUN", pane.seat, opts?.agentHint === true ? "hinted" : "plain"];
    },
    blank: () => ["BLANK"],
  };
  return { commands, asked };
}

const member = (over: Partial<ViewMemberInput>): ViewMemberInput => ({
  seat: "a@r", label: "a", tmuxSession: "a@r", host: null, readOnly: false, alive: true, ...over,
});

describe("F521 composer: the attach line comes from the port", () => {
  it("local, read-only and remote members each get the port's line, given the decided machine, session and mode", () => {
    const { commands, asked } = fakeCommands();
    const view = composeView("v", [
      member({ seat: "a@r", tmuxSession: "a@r" }),
      member({ seat: "b@r", tmuxSession: "b@r", readOnly: true }),
      member({ seat: "c@r", tmuxSession: "c@r", host: "edge" }),
    ], { resolveHost: () => ({ id: "edge", transport: "ssh", target: "fixture" }), localHc: "/opt/x/hc", paneCommands: commands });
    expect(view.opened.map((p) => p.paneCommand)).toEqual([
      "SHOW machine=- session=a@r ro=false via=/opt/x/hc",
      "SHOW machine=- session=b@r ro=true via=/opt/x/hc",
      "SHOW machine=edge session=c@r ro=false via=/opt/x/hc",
    ]);
    expect(asked.attach.map((a) => a.target)).toEqual([
      { machine: null, session: "a@r", readOnly: false },
      { machine: null, session: "b@r", readOnly: true },
      { machine: "edge", session: "c@r", readOnly: false },
    ]);
  });

  it("an absent or degraded member asks the port for nothing", () => {
    const { commands, asked } = fakeCommands();
    const view = composeView("v", [member({ alive: false }), member({ seat: "h@r", host: "web" }), member({ seat: "n@r", tmuxSession: null })],
      { resolveHost: () => ({ id: "web", transport: "http", url: "http://x" }), paneCommands: commands });
    expect(view.opened).toEqual([]);
    expect(asked.attach).toEqual([]);
  });
});

const pane = (seat: string, runtime?: string): ComposedPane => ({ seat, label: seat, paneCommand: `cmd-${seat}`, readOnly: false, ...(runtime ? { runtime } : {}) });
function leaves(node: HerdrLayoutNode, out: HerdrPaneNode[] = []): HerdrPaneNode[] {
  if (node.type === "pane") out.push(node);
  else { leaves(node.first, out); leaves(node.second, out); }
  return out;
}

describe("F521 grid: each leaf's argv comes from the port", () => {
  it("a real leaf runs the port's hinted argv and a blank runs the port's blank argv", () => {
    const { commands, asked } = fakeCommands();
    const grid = buildGridRoot([pane("a@r", "claude-code"), pane("b@r")], 3, commands);
    expect(grid.blanks).toBe(0);
    expect(leaves(grid.root).map((l) => l.command)).toEqual([["RUN", "a@r", "hinted"], ["RUN", "b@r", "hinted"]]);
    const padded = buildGridRoot([pane("a@r"), pane("b@r"), pane("c@r")], undefined, commands);
    expect(padded.blanks).toBe(1);
    expect(leaves(padded.root).map((l) => l.command).at(-1)).toEqual(["BLANK"]);
    expect(asked.run.every((r) => r.agentHint)).toBe(true);
  });
});

describe("F521 app provider: the argv a viewer runs comes from the port", () => {
  it("every space, tab and split the provider asks for runs the port's plain argv", async () => {
    const { commands } = fakeCommands();
    const argvs: string[][] = [];
    let n = 0;
    const app: AppPort = {
      layout: () => Promise.resolve({ spaces: [{ id: "sp1", name: "view:v", tabs: [{ id: "tb1", name: "view", terminals: [{ terminal: "t1", pane: "pn1" }] }] }] }),
      openSpace: (spec) => { argvs.push(spec.argv); return Promise.resolve({ space: "sp1", tab: "tb1", terminal: "t1" }); },
      openTab: (spec) => { argvs.push(spec.argv); return Promise.resolve({ space: spec.space, tab: "tb2", terminal: "t2" }); },
      splitPane: (spec) => { argvs.push(spec.argv); n++; return Promise.resolve({ pane: `pn-s${String(n)}` }); },
      selectTab: () => Promise.resolve(),
      renameSpace: () => Promise.reject(new Error("unused")),
      renameTab: () => Promise.reject(new Error("unused")),
      parkTerminal: () => Promise.reject(new Error("unused")),
    };
    const page = [pane("a@r"), pane("b@r")];
    await new HerdrAppProvider(app, commands).openView({ id: "v", opened: page, absent: [], degraded: [], pages: [page] });
    expect(argvs).toEqual([["RUN", "a@r", "plain"], ["RUN", "b@r", "plain"]]);
  });
});

describe("F506 cutover: the pane is held through the port's hold, named as a hold", () => {
  const timing = { pollMs: 1, timeoutMs: 1, sleep: () => Promise.resolve() };
  function tmuxFake(holdOk: boolean) {
    const calls: string[] = [];
    let dead = false;
    const fake = {
      holdPane: (pane: string) => { calls.push(`hold ${pane}`); return Promise.resolve(holdOk ? { ok: true as const } : { ok: false as const, code: "refused", message: "refused" }); },
      setRemainOnExit: (pane: string, on: boolean) => { calls.push(`option ${pane} ${String(on)}`); return Promise.resolve(holdOk ? { ok: true as const } : { ok: false as const, code: "refused", message: "refused" }); },
      signalPaneProcess: (pane: string, signal: "TERM" | "KILL") => { calls.push(`${signal} ${pane}`); dead = signal === "TERM"; return Promise.resolve({ ok: true as const }); },
      isPaneDead: () => Promise.resolve(dead),
    };
    return { fake, calls };
  }

  it("holds the pane, then signals; the tmux option method is never called", async () => {
    const { fake, calls } = tmuxFake(true);
    expect(await terminatePaneInPlace(fake, "%1", timing)).toEqual({ ok: true, path: "graceful" });
    expect(calls).toEqual(["hold %1", "TERM %1"]);
  });

  it("a hold that fails is reported as a pane hold", async () => {
    const { fake } = tmuxFake(false);
    fake.isPaneDead = () => Promise.resolve(false);
    const result = await terminatePaneInPlace(fake, "%1", timing);
    expect(result.ok).toBe(false);
    const message = result.ok ? "" : result.message;
    expect(message).toContain("pane hold: refused");
    expect(message).not.toMatch(/remain-on-exit|tmux/i);
  });
});

describe("F506 route: the domain's terminal probe code goes out as the unchanged wire code", () => {
  it("terminal_probe_failed becomes tmux_probe_failed with the rest of the result kept; any other code passes through as it is", () => {
    expect(seatWireResult({ ok: false, code: "terminal_probe_failed", message: "m", extra: 1 })).toEqual({ ok: false, code: "tmux_probe_failed", message: "m", extra: 1 });
    const other = { ok: false, code: "seat_not_found", message: "m" };
    expect(seatWireResult(other)).toBe(other);
    const success = { ok: true, result: { a: 1 } };
    expect(seatWireResult(success)).toBe(success);
  });
});

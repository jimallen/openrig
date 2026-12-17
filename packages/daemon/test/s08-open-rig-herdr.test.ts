// OPR.0.6.0.8 — open the whole rig in Herdr: 16 cells per tab. Rewritten for the app provider (hc cutover W40): the old
// adapter's workspace.create / layout.apply / starting-tab rules went with the old multiplexer. A real TerminalService and a
// real HerdrAppProvider over an AppPort fake that records the app commands.
import { hcViewPaneCommands } from "../src/adapters/hc-view-pane-commands.js";
import { describe, expect, it } from "vitest";
import type { AppLayout, AppPort } from "../src/adapters/hc-placement.js";
import { HERDR_APP_PANES_PER_PAGE, HerdrAppProvider } from "../src/domain/terminal/herdr-app-provider.js";
import { TerminalService } from "../src/domain/terminal/terminal-service.js";
import type { ComposedView } from "../src/domain/terminal/terminal-provider.js";
import { PANES_PER_PAGE } from "../src/domain/terminal/view-composer.js";
import { sessionName } from "../src/domain/session-name.js";
import { logicalId } from "../src/domain/logical-id.js";
import { must } from "./helpers/must.js";

const RIG = "big";
const rows = Array.from({ length: 17 }, (_, i) => {
  const s = `seat-${String(i + 1).padStart(2, "0")}@${RIG}`;
  return { canonicalSessionName: sessionName(s), attachmentType: "hc" as const, tmuxSession: sessionName(s), rigName: RIG, logicalId: logicalId(`pod.s${String(i + 1)}`) };
});

function appFake(): { app: AppPort; commands: { command: string; args: Record<string, unknown> }[] } {
  const commands: { command: string; args: Record<string, unknown> }[] = [];
  const spaces: AppLayout["spaces"] = [];
  let seq = 0;
  const addTab = (command: string, args: Record<string, unknown>, spaceId: string | undefined, spaceName: string, tabName: string) => {
    commands.push({ command, args });
    const id = ++seq;
    let space = spaces.find((s) => s.id === spaceId);
    if (!space) { space = { id: `sp${String(id)}`, name: spaceName, tabs: [] }; spaces.push(space); }
    space.tabs.push({ id: `tb${String(id)}`, name: tabName, terminals: [{ terminal: `t${String(id)}`, pane: `pn${String(id)}` }] });
    return { space: space.id, tab: `tb${String(id)}`, terminal: `t${String(id)}` };
  };
  return {
    commands,
    app: {
      layout: () => Promise.resolve({ spaces: structuredClone(spaces) }),
      openSpace: (spec) => Promise.resolve(addTab("openSpace", { ...spec }, undefined, spec.name, spec.firstTabName)),
      openTab: (spec) => Promise.resolve(addTab("openTab", { ...spec }, spec.space, "", spec.name)),
      splitPane: (spec) => { commands.push({ command: "splitPane", args: { ...spec } }); return Promise.resolve({ pane: `pn${String(++seq)}` }); },
      selectTab: (tab) => { commands.push({ command: "selectTab", args: { tab } }); return Promise.resolve(); },
      renameSpace: () => Promise.reject(new Error("not used")),
      renameTab: () => Promise.reject(new Error("not used")),
      parkTerminal: () => Promise.reject(new Error("not used")),
    },
  };
}

function service(provider: HerdrAppProvider, seats = rows): TerminalService {
  return new TerminalService({
    resolveProvider: (n) => (n === "herdr" ? provider : null),
    paneCommands: hcViewPaneCommands,
    viewsStore: { get: () => null, list: () => [] },
    listRigSeats: (r) => (r === RIG ? seats : null),
    listPodSeats: () => null, listScopeSeats: () => null, listRigNames: () => [RIG],
    resolveHost: () => null, hasSession: () => true,
  });
}

describe("S08 — the rig opens as one Herdr space, 16 cells per tab", () => {
  it("17 live seats: one space, a tab of 16 then a tab of 1, every seat once, the first tab selected last", async () => {
    const f = appFake();
    const result = await service(new HerdrAppProvider(f.app, hcViewPaneCommands)).openView({ view: RIG });
    expect(result).toMatchObject({ ok: true, pages: 2, absent: [], degraded: [] });
    expect([...result.opened].sort()).toEqual(rows.map((r) => r.canonicalSessionName).sort());
    const count = (c: string) => f.commands.filter((x) => x.command === c).length;
    expect([count("openSpace"), count("openTab"), count("splitPane"), count("selectTab")]).toEqual([1, 1, 15, 1]);
    expect(must(f.commands.at(-1)).command).toBe("selectTab");
    const attached = f.commands.filter((c) => c.command !== "selectTab").map((c) => must(/'(s-[0-9a-f]{24})'$/.exec((must((c.args["argv"] as string[])[2]))))[1]);
    expect(new Set(attached).size).toBe(17);
  });

  it("re-opening makes a second space (not idempotent, as before)", async () => {
    const f = appFake();
    const svc = service(new HerdrAppProvider(f.app, hcViewPaneCommands), rows.slice(0, 2));
    await svc.openView({ view: RIG });
    await svc.openView({ view: RIG });
    expect(f.commands.filter((c) => c.command === "openSpace")).toHaveLength(2);
  });
});

describe("S08 correction — catalog pages match the Herdr open", () => {
  const ten = rows.slice(0, 10);
  const saved = { id: "ten", name: "Ten", members: ten.map((r) => ({ seat: r.canonicalSessionName, tmuxSession: r.tmuxSession })) };
  function catalogService(batch: boolean): TerminalService {
    return new TerminalService({
      resolveProvider: (n) => (n === "herdr" ? new HerdrAppProvider(appFake().app, hcViewPaneCommands) : null),
      paneCommands: hcViewPaneCommands,
      viewsStore: { get: (id) => (id === "ten" ? saved : null), list: () => [saved] },
      listRigSeats: (r) => (r === RIG ? ten : null),
      ...(batch ? { listRigSeatsBatch: (names: string[]) => new Map(names.map((n) => [n, n === RIG ? ten : []])) } : {}),
      listPodSeats: () => null, listScopeSeats: () => null, listRigNames: () => [RIG],
      resolveHost: () => null, hasSession: () => true,
    });
  }

  for (const batch of [false, true]) {
    it(`${batch ? "batch" : "fallback"} inventory: saved and derived entries show 1 page for 10 seats, like preview`, async () => {
      const svc = catalogService(batch);
      const views = await svc.listViews(true);
      const pages = Object.fromEntries((views.catalog ?? []).map((e) => [e.view, e.pages]));
      expect(pages).toEqual({ "saved:ten": 1, [`rig:${RIG}`]: 1 });
      const preview = await svc.previewView({ view: "saved:ten" }) as { composed: ComposedView };
      expect(preview.composed.pages).toHaveLength(1);
    });
  }
});

describe("S08 — the composer default page size", () => {
  it("stays 9 for a provider that declares none, while Herdr declares 16", () => {
    expect(PANES_PER_PAGE).toBe(9);
    expect(HERDR_APP_PANES_PER_PAGE).toBe(16);
    expect(new HerdrAppProvider(appFake().app, hcViewPaneCommands).panesPerPage).toBe(16);
  });
});

describe("desktop Herdr app", () => {
  it.each([false, true])("status reports available=%s from whether a window answers", async (windowOpen) => {
    const app: AppPort = { ...appFake().app, layout: () => (windowOpen ? Promise.resolve({ spaces: [] }) : Promise.reject(new Error("no window"))) };
    expect(await new HerdrAppProvider(app, hcViewPaneCommands).status()).toMatchObject({ provider: "herdr", available: windowOpen });
  });
});

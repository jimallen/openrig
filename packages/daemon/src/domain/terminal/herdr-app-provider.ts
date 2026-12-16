// hc cutover W37: the `herdr` terminal provider for `rig terminal open`, driving the Herdr desktop APP through `herdr-app`.
//
// What was broken (live-pi-hc-20261101.md 4b, read at hc-cutover 8f33ecf3): the daemon's only provider was HerdrAdapter, which
// speaks the control socket of the OLD herdr multiplexer (`<home>/.config/herdr/herdr.sock`). The new app does not listen
// there, so every `rig terminal open --provider herdr` answered `herdr_unavailable` ("herdr control socket is not answering
// ping") however many seats were live. The composer was already moved to `hc attach` panes; the provider under it was not.
//
// What it does now (decision row 20: `rig terminal open` opens SEPARATE VIEWERS, rig-here places seats). Each page of the
// composed view becomes one tab of a new space, its panes the composer's own `hc attach` commands. A viewer is a pane
// running `hc attach` (the argv it runs comes from the injected ViewPaneCommands port, workspaces-19wdz F521); closing it
// leaves the seat running (spike 1.4), so nothing here parks or kills a seat. The commands
// are the app's own (`herdr-app do space.new | tab.new | pane.split | tab.select`, `herdr-app ls`), the ones rig-here uses
// (measured there on herdr-app 0.1.10) and the app's embedded guide lists.
//
// Not rig-here's names: rig-here owns spaces named `rig:<rig>` and CLOSES a second space of that name. A view opens in a
// space named after the view (`view:<id>`), never `rig:`, so neither reconcile touches the other's tabs.
//
// Each open is fresh and not idempotent (decision row 20: "stays non-idempotent, as today").
//
// UNVERIFIED (needs a real app, which this piece never starts): that `herdr-app do tab.new` accepts `["sh","-c",<command>]`
// as `argv` and runs it as written. The old adapter passed the same shape to the old multiplexer; rig-here passes a plain
// argv. The proof here is a fake `herdr-app` that records the calls, and a private hc core that runs the recorded argv.

import type { AppOpenedTab, AppPort } from "./herdr-app-port.js";
import type { ViewPaneCommands } from "./view-pane-commands.js";
import type {
  AbsentSeat, ComposedPane, ComposedView, DegradedSeat, OpenViewResult, ProviderLiveness, ProviderStatus, TerminalProvider,
} from "./terminal-provider.js";

/** Herdr lays out 4x4 per tab (OPR.0.6.0.8); the same page size the composer used for the old provider. */
export const HERDR_APP_PANES_PER_PAGE = 16;

/** The sentinel host for a pane the app itself failed to make (the old adapter's name for it, kept for the CLI's wording). */
const SURFACE_HOST = "herdr";

/** rig-here `balanced_splits`: the splits that show `count` panes evenly, as (pane to split, direction, new pane), panes
 *  numbered by position. Each split halves its pane, so halving the seats in turn, right then down, keeps them even; one
 *  after the other leaves slivers (measured in rig-here: 32x7). Seven panes: two rows, the wide pane bottom left. */
export function balancedSplits(count: number): { pane: number; direction: "right" | "down"; new: number }[] {
  const plan: { pane: number; direction: "right" | "down"; new: number }[] = [];
  const place = (first: number, end: number, direction: "right" | "down"): void => {
    const size = end - first;
    if (size < 2) return;
    const half = direction === "right" ? Math.floor(size / 2) : Math.floor((size + 1) / 2);
    plan.push({ pane: first, direction, new: first + half });
    const turn = direction === "right" ? "down" : "right";
    place(first, first + half, turn);
    place(first + half, end, turn);
  };
  place(0, count, "right");
  return plan;
}

/** `herdr-app` did not answer: no window is open (it exits non-zero and starts nothing), or the program is absent. `fix` is
 *  what the operator can do about THIS cause, written for the host the daemon runs on: a machine without the app cannot
 *  "start" it, and one with no desktop session cannot show it. */
export class HerdrAppUnavailableError extends Error {
  readonly fix: string | undefined;
  constructor(message: string, fix?: string) {
    super(message);
    this.fix = fix;
  }
}

/** `herdr-app do <command>` answered an error, or something that is not JSON. */
export class HerdrAppCommandError extends Error {}

export class HerdrAppProvider implements TerminalProvider {
  private readonly app: AppPort;
  /** The argv a viewer pane runs for a composed pane's shell line: the terminal's grammar, not this provider's (workspaces-19wdz, F521). */
  private readonly paneCommands: Pick<ViewPaneCommands, "run">;
  readonly name = "herdr";
  readonly panesPerPage: typeof HERDR_APP_PANES_PER_PAGE = HERDR_APP_PANES_PER_PAGE;

  constructor(app: AppPort, paneCommands: Pick<ViewPaneCommands, "run">) {
    this.app = app;
    this.paneCommands = paneCommands;
  }

  async status(): Promise<ProviderStatus> {
    const live = await this.liveness();
    return { provider: this.name, available: live.alive, capabilities: { app: live.alive, openSpace: live.alive, splitPane: live.alive } };
  }

  /** Alive means a window answers `herdr-app ls`; the app is never started to find out. */
  async liveness(): Promise<ProviderLiveness> {
    try {
      await this.app.layout();
      return { alive: true };
    } catch (err) {
      return { alive: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  async openView(view: ComposedView): Promise<OpenViewResult> {
    const absent: AbsentSeat[] = [...view.absent];
    const degraded: DegradedSeat[] = [...view.degraded];
    const opened: string[] = [];
    try {
      await this.app.layout();
    } catch (err) {
      return {
        provider: this.name, ok: false, opened, absent, degraded, pages: 0, code: "herdr_unavailable",
        error: `${err instanceof Error ? err.message : String(err)}; nothing was opened. ${(err instanceof HerdrAppUnavailableError ? err.fix : undefined) ?? "Start the Herdr app, then run this again."}`,
      };
    }
    if (view.pages.length === 0) return { provider: this.name, ok: view.opened.length === 0, opened, absent, degraded, pages: 0 };

    const notes: string[] = [];
    const base = view.spaceLabel ?? `view:${view.id}`;
    let space: string | null = null;
    const tabs: string[] = [];
    for (const [index, page] of view.pages.entries()) {
      // A named view (the default kernel view) names its tabs for what they show: "dashboard · operator". Others: "view", "view 2".
      const tabName = view.spaceLabel ? page.map((pane) => pane.label).join(" · ") : view.pages.length === 1 ? "view" : `view ${String(index + 1)}`;
      const made = await this.makeTab(page, space, base, tabName, degraded, opened);
      if (made) {
        space = made.space;
        tabs.push(made.tab);
      }
    }
    // A new tab takes the focus (rig-here, measured), so land on the first page's tab once all exist.
    const firstTab = tabs[0];
    if (space !== null && tabs.length > 1 && firstTab !== undefined) {
      try { await this.app.selectTab(firstTab); }
      catch (err) { notes.push(`the app did not focus the first tab: ${err instanceof Error ? err.message : String(err)}`); }
    }
    // Splits make panes out of reading order; the result lists seats in the composed view's order, as every provider did.
    const place = new Map(view.opened.map((pane, i) => [pane.seat, i]));
    opened.sort((a, b) => (place.get(a) ?? 0) - (place.get(b) ?? 0));
    return {
      provider: this.name, ok: opened.length > 0 || view.opened.length === 0, opened, absent, degraded, pages: tabs.length,
      ...(notes.length ? { notes } : {}),
    };
  }

  /** One page as one tab: the first pane starts it, the others are splits in `balancedSplits` order. A pane the app
   *  refuses degrades that seat alone and the page goes on. Returns null when the tab itself could not be made. */
  private async makeTab(
    page: ComposedPane[], space: string | null, spaceName: string, tabName: string,
    degraded: DegradedSeat[], opened: string[],
  ): Promise<{ space: string; tab: string } | null> {
    const fail = (pane: ComposedPane, err: unknown): void => {
      degraded.push({ seat: pane.seat, host: SURFACE_HOST, reason: `herdr-app could not open the pane: ${err instanceof Error ? err.message : String(err)}` });
    };
    const argvOf = (pane: ComposedPane): string[] => this.paneCommands.run(pane);
    const lead = page[0];
    if (!lead) return null;
    let made: AppOpenedTab;
    try {
      made = space === null
        ? await this.app.openSpace({ name: spaceName, firstTabName: tabName, argv: argvOf(lead) })
        : await this.app.openTab({ space, name: tabName, argv: argvOf(lead) });
    } catch (err) {
      for (const pane of page) fail(pane, err);
      return null;
    }
    const madeSpace = made.space ?? space;
    const tab = made.tab;
    const terminal = made.terminal;
    if (madeSpace === null || tab === null || terminal === null) {
      for (const pane of page) fail(pane, new Error("the app's answer named no space, tab and terminal"));
      return null;
    }
    opened.push(lead.seat);
    if (page.length > 1) {
      const panes: Map<number, string> = new Map();
      try {
        const found = (await this.app.layout()).spaces.flatMap((s) => s.tabs).flatMap((t) => t.terminals).find((t) => t.terminal === terminal);
        if (!found) throw new Error(`herdr-app ls does not show the new terminal ${terminal}`);
        panes.set(0, found.pane);
      } catch (err) {
        for (const pane of page.slice(1)) fail(pane, err);
        return { space: madeSpace, tab };
      }
      for (const split of balancedSplits(page.length)) {
        const target = page[split.new];
        if (!target) {
          throw new Error(`balancedSplits produced out-of-range pane index ${String(split.new)} for page of length ${String(page.length)}`);
        }
        const from = panes.get(split.pane);
        if (from === undefined) { fail(target, new Error("the pane to split was not made")); continue; }
        try {
          const pane = (await this.app.splitPane({ pane: from, direction: split.direction, argv: argvOf(target) })).pane;
          if (pane === null) throw new Error("the app's answer named no pane");
          panes.set(split.new, pane);
          opened.push(target.seat);
        } catch (err) {
          fail(target, err);
        }
      }
    }
    return { space: madeSpace, tab };
  }
}

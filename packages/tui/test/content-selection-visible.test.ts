import { describe, expect, it } from "vitest";
import { computeExplorerRows, createViewState } from "../src/state.js";
import { parseCommand } from "../src/grammar.js";
import { decodeInput, resolveKeyAction, sgrClick } from "../src/input.js";
import { renderScreen } from "../src/render.js";
import { demoSnapshot } from "../src/demo-data.js";
import type { Action, FleetSnapshot, Screen, ViewStateStore } from "../src/types.js";

// workspaces-i2k (verify-screen's eig TUI survey): in a content pane longer than the screen, Down ran the keyboard selection onto the
// scroll indicator line ("scroll ↑›↓"), then off screen, while each further Down scrolled the view from the top; Enter then acted on a row
// the operator could not see (the indicator's ↑ zone: the view jumped back to the top). The selection must stay on a shown row, the
// marker must never be drawn into the indicator, and Enter must act on the row shown as selected.

const COLS = 80, ROWS = 24; // the survey's size
const SEATS = Array.from({ length: 40 }, (_, i) => `w${String(i + 1).padStart(2, "0")}`);

function must<T>(v: T | null | undefined, label = "value"): T {
  if (v == null) throw new Error(`expected ${label}`);
  return v;
}

/** The demo fleet with its rig's pods replaced by one crowded pod: 40 stub seats (the survey's "crowd" fixture). */
function crowd(): FleetSnapshot {
  const snap = demoSnapshot();
  const rig = must(must(snap.hosts[0], "first host").rigs[0], "first rig");
  const template = must(must(rig.pods[0], "first pod").agents[0], "first agent");
  rig.pods = [{
    name: "crew",
    agents: SEATS.map((w) => ({ ...template, name: `crew.${w}`, runtime: "stub", session: `crew-${w}@${rig.name}`, attach: `tmux attach -t crew-${w}@${rig.name}` })),
  }];
  return snap;
}

function synced(store: ViewStateStore, snap: FleetSnapshot): Screen {
  let screen = renderScreen(store.get(), snap, { cols: COLS, rows: ROWS });
  store.dispatch({ type: "layout", contentMaxOffset: screen.contentMaxOffset, contentTargetCount: screen.contentTargets.length });
  screen = renderScreen(store.get(), snap, { cols: COLS, rows: ROWS });
  return screen;
}

/** The action a key resolves to on the screen as it stands (not dispatched). */
function resolve(store: ViewStateStore, snap: FleetSnapshot, bytes: string): Action | null {
  const screen = synced(store, snap);
  const event = decodeInput(bytes)[0];
  if (!event || event.type !== "key") throw new Error("expected a key event");
  return resolveKeyAction(event, store.get(), screen, computeExplorerRows(store.get(), snap).length);
}

function press(store: ViewStateStore, snap: FleetSnapshot, bytes: string): void {
  const action = resolve(store, snap, bytes);
  if (action) store.dispatch(action);
}

const DOWN = "\x1b[B", RIGHT = "\x1b[C", ENTER = "\r";

/** The content pane's part of a rendered line: everything after the pane divider, at the explorer's width (the explorer's own tree
 *  drawing uses the same "┃" glyph, so the first "┃" is not the divider). */
const contentPart = (screen: Screen, line: string) => line.slice(screen.explorerWidth + 1);
/** The rendered body lines (between the top rule and the bottom rule) that carry a content-pane marker, with their 1-based row. */
function markedRows(screen: Screen): { y: number; text: string }[] {
  const top = screen.lines.findIndex((l) => l.includes("╋"));
  const bottom = screen.lines.findIndex((l, i) => i > top && l.includes("╋"));
  return screen.lines.slice(top + 1, bottom).map((l, i) => ({ y: top + 2 + i, text: contentPart(screen, l) })).filter((r) => r.text.includes("›"));
}

function openCrowd(): { store: ViewStateStore; snap: FleetSnapshot } {
  const snap = crowd();
  const store = createViewState({ instanceId: "i2k", getSnapshot: () => snap });
  const rigName = must(must(snap.hosts[0], "first host").rigs[0], "first rig").name;
  store.dispatch(parseCommand(`rig ${rigName}`));
  press(store, snap, RIGHT); // focus the content pane
  expect(store.get().focusedPane).toBe("content");
  return { store, snap };
}

describe("a long content list keeps the keyboard selection on a shown row (workspaces-i2k)", () => {
  it("every Down keeps exactly one marker, on a shown row, never in the scroll indicator, and the selected target is that row", () => {
    const { store, snap } = openCrowd();
    const scrolled = renderScreen(store.get(), snap, { cols: COLS, rows: ROWS }).lines.some((l) => /scroll ↑.↓/.test(l));
    expect(scrolled, "the fixture overflows the screen (the indicator is shown)").toBe(true);
    for (let n = 1; n <= 60; n++) {
      press(store, snap, DOWN);
      const screen = synced(store, snap);
      const marked = markedRows(screen);
      expect(marked.length, `Down #${String(n)}: exactly one content marker\n${screen.lines.join("\n")}`).toBe(1);
      const firstMarked = must(marked[0], "marked row");
      expect(firstMarked.text, `Down #${String(n)}: the marker is never in the scroll indicator`).not.toMatch(/scroll ↑/);
      const selected = screen.contentTargets[store.get().contentSelection];
      expect(selected?.y, `Down #${String(n)}: the selected target is the marked row`).toBe(firstMarked.y);
    }
  });

  it("Enter after Down x42 opens the seat shown as selected", () => {
    const { store, snap } = openCrowd();
    for (let n = 0; n < 42; n++) press(store, snap, DOWN);
    const screen = synced(store, snap);
    const marked = markedRows(screen)[0]?.text;
    const seat = SEATS.find((w) => marked && new RegExp(`\\b${w}\\b`).test(marked));
    expect(seat, `a seat row carries the marker:\n${screen.lines.join("\n")}`).toBeDefined();
    const action = resolve(store, snap, ENTER);
    expect(action?.type).not.toBe("content-scroll");
    expect(JSON.stringify(action)).toContain(`crew.${must(seat, "seat")}`);
  });

  it("control: the scroll indicator still scrolls by mouse (its zones stay in the hit map)", () => {
    const { store, snap } = openCrowd();
    for (let n = 0; n < 30; n++) press(store, snap, DOWN);
    const screen = synced(store, snap);
    const y = screen.lines.findIndex((l) => /scroll ↑.?↓/.test(l)) + 1;
    expect(y).toBeGreaterThan(0);
    const x = must(screen.lines[y - 1], "scroll indicator line").indexOf("↑") + 1;
    const click = decodeInput(sgrClick(x, y)).find((e) => e.type === "mouse");
    if (click?.type !== "mouse") throw new Error("no mouse event decoded");
    const hit = screen.hitMap.find((h) => h.y === click.y && click.x >= h.x1 && click.x <= h.x2);
    expect(hit?.action).toEqual({ type: "content-scroll", delta: -10 });
  });
});

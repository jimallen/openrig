import { describe, expect, it } from "vitest";
import { computeExplorerRows, createViewState } from "../src/state.js";
import { parseCommand } from "../src/grammar.js";
import { decodeInput, resolveKeyAction } from "../src/input.js";
import { renderScreen } from "../src/render.js";
import { demoSnapshot } from "../src/demo-data.js";
import type { FleetSnapshot, Screen, ViewStateStore } from "../src/types.js";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value == null) throw new Error(`Expected ${label} to be defined`);
  return value;
}

// workspaces-6ge (verify-screen, the sample review of workspaces-i2k): past the fold, Down at the last shown target scrolled the view by
// one line and kept the selection's index among the shown targets, so what it then selected depended on what scrolled in and out: at 80x24
// some presses only scrolled (2 presses a row), at 120x40 every row took 3 presses (term ▸, row, scroll only), and once a row's term ▸ was
// skipped. Each Down now moves the selection to the next target, scrolling just enough to show it; Up mirrors it.
//
// The truth is the same view rendered tall enough to show every row: its targets, in order, are the list Down must walk, one per press.
// The rows drive renderScreen and the real key path (resolveKeyAction), as content-selection-visible.test.ts does.

const SEATS = Array.from({ length: 40 }, (_, i) => `w${String(i + 1).padStart(2, "0")}`);
const DOWN = "\x1b[B", UP = "\x1b[A", RIGHT = "\x1b[C";

function crowd(): FleetSnapshot {
  const snap = demoSnapshot();
  const rig = must(must(snap.hosts[0], "host").rigs[0], "rig");
  const template = must(must(rig.pods[0], "pod").agents[0], "agent");
  rig.pods = [{
    name: "crew",
    agents: SEATS.map((w) => ({ ...template, name: `crew.${w}`, runtime: "stub", session: `crew-${w}@${rig.name}`, attach: `tmux attach -t crew-${w}@${rig.name}` })),
  }];
  return snap;
}

function synced(store: ViewStateStore, snap: FleetSnapshot, cols: number, rows: number): Screen {
  let screen = renderScreen(store.get(), snap, { cols, rows });
  store.dispatch({ type: "layout", contentMaxOffset: screen.contentMaxOffset, contentTargetCount: screen.contentTargets.length });
  screen = renderScreen(store.get(), snap, { cols, rows });
  return screen;
}

function press(store: ViewStateStore, snap: FleetSnapshot, bytes: string, cols: number, rows: number): void {
  const screen = synced(store, snap, cols, rows);
  const event = decodeInput(bytes)[0];
  if (!event || event.type !== "key") throw new Error("expected a key event");
  const action = resolveKeyAction(event, store.get(), screen, computeExplorerRows(store.get(), snap).length);
  if (action) store.dispatch(action);
}

/** A target's identity independent of scrolling: its line's text and its column. The text comes from the same view rendered with the
 *  Explorer focused, which draws no content marker (a marker overwrites the character before a zone, so it cannot be blanked out). */
function identity(store: ViewStateStore, snap: FleetSnapshot, cols: number, rows: number): string {
  const screen = synced(store, snap, cols, rows);
  const target = screen.contentTargets[store.get().contentSelection];
  if (!target) return "(none)";
  const plain = renderScreen({ ...store.get(), focusedPane: "explorer" }, snap, { cols, rows });
  return `${must(plain.lines[target.y - 1], "plain line").slice(screen.explorerWidth + 1).trimEnd()} @${String(target.x1)}`;
}

function openCrowd(cols: number, rows: number) {
  const snap = crowd();
  const store = createViewState({ instanceId: "6ge", getSnapshot: () => snap });
  store.dispatch(parseCommand(`rig ${must(must(snap.hosts[0], "host").rigs[0], "rig").name}`));
  press(store, snap, RIGHT, cols, rows);
  expect(store.get().focusedPane).toBe("content");
  return { store, snap };
}

/** Every target of the view, in order: the same view rendered tall enough that nothing scrolls. */
function allTargets(cols: number): string[] {
  const { store, snap } = openCrowd(cols, 400);
  const screen = synced(store, snap, cols, 400);
  expect(screen.contentMaxOffset, "the tall render shows every row").toBe(0);
  const plain = renderScreen({ ...store.get(), focusedPane: "explorer" }, snap, { cols, rows: 400 });
  return screen.contentTargets.map((target) => `${must(plain.lines[target.y - 1], "plain line").slice(screen.explorerWidth + 1).trimEnd()} @${String(target.x1)}`);
}

describe("workspaces-6ge: each Down moves the selection to the next target", () => {
  for (const [cols, rows] of [[80, 24], [120, 40]] as const) {
    it(`RED: ${String(cols)}x${String(rows)}: Down walks every target in order, one per press, none skipped, none repeated`, () => {
      const truth = allTargets(cols);
      const { store, snap } = openCrowd(cols, rows);
      const scrolls = synced(store, snap, cols, rows).contentMaxOffset > 0;
      expect(scrolls, "the fixture overflows the screen").toBe(true);
      const walked = [identity(store, snap, cols, rows)];
      for (let n = 1; n < truth.length; n++) {
        press(store, snap, DOWN, cols, rows);
        walked.push(identity(store, snap, cols, rows));
      }
      expect(walked).toEqual(truth);
    });

    it(`RED: ${String(cols)}x${String(rows)}: Up from the last target walks them all back, one per press`, () => {
      const truth = allTargets(cols);
      const { store, snap } = openCrowd(cols, rows);
      for (let n = 1; n < truth.length * 3; n++) press(store, snap, DOWN, cols, rows);
      const walked = [identity(store, snap, cols, rows)];
      expect(walked[0], "Down reached the last target").toBe(truth.at(-1));
      for (let n = 1; n < truth.length; n++) {
        press(store, snap, UP, cols, rows);
        walked.push(identity(store, snap, cols, rows));
      }
      expect(walked).toEqual([...truth].reverse());
    });
  }

  it("control: at the last target, Down scrolls any trailing non-target lines into view and then stays", () => {
    const { store, snap } = openCrowd(80, 24);
    for (let n = 0; n < 400; n++) press(store, snap, DOWN, 80, 24);
    const screen = synced(store, snap, 80, 24);
    expect(store.get().contentOffset, "scrolled to the end").toBe(screen.contentMaxOffset);
  });
});

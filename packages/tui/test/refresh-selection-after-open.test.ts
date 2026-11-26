import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { computeExplorerRows, createViewState, emptySnapshot, locationKey, refreshedSelection } from "../src/state.js";
import type { FleetSnapshot, ViewStateStore } from "../src/types.js";

// workspaces-hljs: a page's first settled read re-seats the explorer cursor on the page's own row. A key the person pressed
// while that read was still in flight (a cursor they moved off the opened row) must not be undone by it. Like
// refresh-selection-notice, this runs the production background re-anchor block from draw, not a copy of it.
const source = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const tree = ts.createSourceFile("main.ts", source, ts.ScriptTarget.Latest, true);
let refresh: ts.IfStatement | undefined;
function visit(node: ts.Node): void {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "draw") {
    refresh = node.body?.statements.find((statement): statement is ts.IfStatement =>
      ts.isIfStatement(statement) && statement.expression.getText(tree) === "live");
  }
  ts.forEachChild(node, visit);
}
visit(tree);
if (!refresh) throw new Error("The production background selection refresh was not found");
const native = ts.transpileModule(refresh.getText(tree), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

interface Draw { drawnScope: string; scope: string; drawnSettled: boolean; openedSelection: number }

/** One draw with a settled read that brings `after`; `before` is what the screen last drew. */
function redraw(view: ViewStateStore, before: FleetSnapshot, after: FleetSnapshot, draw: Draw): void {
  vm.runInNewContext(native, {
    view, snapshot: before, drawnSnapshot: before, drawnScope: draw.drawnScope, drawnSettled: draw.drawnSettled,
    openedSelection: draw.openedSelection,
    live: { snapshot: () => after, load: () => ({ settled: true }) },
    pageReadKey: () => draw.scope, computeExplorerRows, refreshedSelection, locationKey,
  });
}

function snapshot(rigs: string[]): FleetSnapshot {
  return { ...emptySnapshot(), hosts: [{ name: "fixture", reachable: true, rigs: rigs.map(name => ({ name, pods: [] })) }] };
}

/** A view drilled into rig `open`: the cursor sits on the opened rig, the page's own row. */
function opened(before: FleetSnapshot, open: string): ViewStateStore {
  const view = createViewState({ instanceId: "test", getSnapshot: () => before });
  view.dispatch({ type: "drill", resource: "rig", name: open, target: { host: "fixture" } });
  return view;
}
function keyOf(view: ViewStateStore, snap: FleetSnapshot): string | undefined {
  return computeExplorerRows(view.get(), snap)[view.get().selection]?.key;
}
function moveTo(view: ViewStateStore, snap: FleetSnapshot, key: string): void {
  const rows = computeExplorerRows(view.get(), snap);
  const index = rows.findIndex(row => row.key === key);
  expect(index).toBeGreaterThanOrEqual(0);
  view.dispatch({ type: "select", index, rowCount: rows.length });
}

describe("the first settled read of an opened page and a cursor the person moved meanwhile", () => {
  const before = snapshot(["alpha", "beta"]), after = snapshot(["alpha", "beta"]);
  const fresh = { drawnScope: "rig:beta", scope: "rig:beta", drawnSettled: false };

  it("control: an untouched cursor lands on the opened page's own row", () => {
    const view = opened(before, "beta");
    const openedSelection = view.get().selection;
    moveTo(view, before, "rig:fixture/alpha");
    view.dispatch({ type: "select", index: openedSelection, rowCount: computeExplorerRows(view.get(), before).length });
    redraw(view, before, { ...after }, { ...fresh, openedSelection });
    expect(keyOf(view, after)).toBe("rig:fixture/beta");
  });

  it("a cursor moved off the opened row while the page was still reading stays where the person put it", () => {
    const view = opened(before, "beta");
    const openedSelection = view.get().selection;
    moveTo(view, before, "rig:fixture/alpha");
    redraw(view, before, { ...after }, { ...fresh, openedSelection });
    expect(keyOf(view, after)).toBe("rig:fixture/alpha");
  });

  // verify-screen F1: a page change keeps the old rule: the cursor goes to the page's own row, even when the new page is cached and settled.
  it("a settled draw that changes the page after a cursor move lands on the new page's own row", () => {
    const view = opened(before, "beta");
    const openedSelection = view.get().selection;
    moveTo(view, before, "rig:fixture/alpha");
    redraw(view, before, { ...after }, { drawnScope: "rig:other", scope: "rig:beta", drawnSettled: true, openedSelection });
    expect(keyOf(view, after)).toBe("rig:fixture/beta");
  });

  it("a cursor moved on a page whose read had already settled keeps following its row through a refresh", () => {
    const view = opened(before, "beta");
    const openedSelection = view.get().selection;
    moveTo(view, before, "rig:fixture/alpha");
    const grown = snapshot(["new", "alpha", "beta"]);
    redraw(view, before, grown, { drawnScope: "rig:beta", scope: "rig:beta", drawnSettled: true, openedSelection });
    expect(keyOf(view, grown)).toBe("rig:fixture/alpha");
  });
  it("the opened cursor is recorded by the draw that sees the page change, so the later draw can tell the person moved it", () => {
    const view = opened(before, "beta");
    // One context across both draws, as in main.ts where these are closure variables; openedSelection starts at a stale value.
    const context: Record<string, unknown> = {
      view, snapshot: before, drawnSnapshot: before, drawnScope: "rig:previous", drawnSettled: false, openedSelection: -1,
      live: { snapshot: () => after, load: () => ({ settled: false }) },
      pageReadKey: () => "rig:beta", computeExplorerRows, refreshedSelection, locationKey,
    };
    vm.runInNewContext(native, context);
    expect(context["openedSelection"]).toBe(view.get().selection);
    moveTo(view, before, "rig:fixture/alpha");
    context["live"] = { snapshot: () => snapshot(["alpha", "beta"]), load: () => ({ settled: true }) };
    vm.runInNewContext(native, context);
    expect(keyOf(view, after)).toBe("rig:fixture/alpha");
  });
});

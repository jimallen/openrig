import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as input from "../src/input.js";
import { parseCommand } from "../src/grammar.js";
import { createViewState } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import { demoSnapshot } from "../src/demo-data.js";

// workspaces-bw8 (verify-screen's eig TUI survey): Ctrl-C did nothing: stdin is raw, so it arrives as byte 0x03, and the decoder dropped
// every character below " "; SIGINT is reached only while a launch runs in cooked mode. The only way out is q, and at 80 columns the hint
// bar was cut off before "F footer · q quit". Now Ctrl-C quits as q does, and q is shown at 80 columns.
//
// Runs the production decoder and handleInput from main.ts (as empty-line-verbs.test.ts does), and the production renderer.
const source = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const tree = ts.createSourceFile("main.ts", source, ts.ScriptTarget.Latest, true);
let executor: ts.FunctionDeclaration | undefined;
function visit(node: ts.Node): void {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "handleInput") executor = node;
  ts.forEachChild(node, visit);
}
visit(tree);
if (!executor) throw new Error("The production input executor was not found");
const native = ts.transpileModule(executor.getText(tree), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function harness(inputLine = "", palette: unknown = null) {
  const shutdown = vi.fn(() => Promise.resolve());
  const perform = vi.fn();
  const state = { palette, focusedPane: "explorer", selection: 0, section: "topology", drill: [], history: [], filter: "" };
  const context: Record<string, unknown> & { recoveryRefused?: unknown } = {
    nativeAttached: false, recoveryRefused: false, inputRevision: 0, inputLine, completion: null,
    startup: { state: { open: false }, interacted: vi.fn(), key: vi.fn() },
    lastScreen: { explorerWidth: 20, contentTargets: [], contentMaxOffset: 0, hitMap: [] },
    view: { get: () => state, dispatch: vi.fn() }, socket: { path: "owned.sock" },
    crashCartOpts: {}, pendingRestoreConfirm: false, snapshot: {}, computeExplorerRows: () => [{}, {}, {}],
    perform, draw: vi.fn(), shutdown, ...input, parseCommand, commandContext: () => ({ state, snapshot: {} }),
  };
  const handle = vm.runInNewContext(native + "\nhandleInput", context) as (events: ReturnType<typeof input.decodeInput>) => void;
  return { handle, shutdown, perform, context };
}

describe("workspaces-bw8: Ctrl-C quits", () => {
  it("RED: the decoder reads byte 0x03 as the Ctrl-C key (it was dropped)", () => {
    expect(input.decodeInput("\x03")).toEqual([{ type: "key", key: "ctrl-c" }]);
  });

  for (const [where, line] of [["on an empty command line", ""], ["with a command half typed", "rig al"]] as const) {
    it(`RED: Ctrl-C ${where} shuts the TUI down, as q does`, () => {
      const h = harness(line);
      h.handle(input.decodeInput("\x03"));
      expect(h.shutdown).toHaveBeenCalledTimes(1);
    });
  }

  it("a guided recovery refusal ignores retry but still lets q quit", () => {
    const h = harness();
    h.context.recoveryRefused = true;
    h.handle(input.decodeInput("r"));
    expect(h.perform).not.toHaveBeenCalled();
    expect(h.shutdown).not.toHaveBeenCalled();
    h.handle(input.decodeInput("q"));
    expect(h.shutdown).toHaveBeenCalledTimes(1);
  });

  it("control: q on an empty line still quits, and other control bytes still do nothing", () => {
    const q = harness();
    q.handle(input.decodeInput("q"));
    expect(q.shutdown).toHaveBeenCalledTimes(1);
    expect(input.decodeInput("\x01\x02")).toEqual([]);
  });
});

describe("workspaces-bw8: q is shown in the hint bar at every width the views survey covers", () => {
  for (const [cols, rows] of [[80, 24], [100, 30], [120, 40]] as const) {
    it(`${cols === 80 ? "RED: " : ""}${String(cols)}x${String(rows)}: the hint bar ends in "q quit", in full`, () => {
      const snap = demoSnapshot();
      const view = createViewState({ instanceId: "tui-bw8", getSnapshot: () => snap });
      const screen = renderScreen(view.get(), snap, { cols, rows });
      const hints = screen.lines.find((line) => line.includes("↑↓"));
      expect(hints, "the hint bar").toBeDefined();
      if (hints === undefined) throw new Error("Expected hint bar");
      expect(hints.trimEnd().endsWith("q quit"), hints).toBe(true);
      expect(hints.length).toBeLessThanOrEqual(cols);
    });
  }

  it("RED: the Pulse view's hint bar at 80x24 ends in \"q quit\" too (its own renderer)", () => {
    const snap = demoSnapshot();
    const view = createViewState({ instanceId: "tui-bw8", getSnapshot: () => snap });
    view.dispatch({ type: "tab", tab: "pulse" });
    expect(view.get().viewTab, "Pulse is open").toBe("pulse");
    const hints = renderScreen(view.get(), snap, { cols: 80, rows: 24 }).lines.find((line) => line.includes("↑↓"));
    expect(hints, "the hint bar").toBeDefined();
    if (hints === undefined) throw new Error("Expected hint bar");
    expect(hints.trimEnd().endsWith("q quit"), hints).toBe(true);
  });

  it("control: at 160 columns every hint is shown, as before", () => {
    const snap = demoSnapshot();
    const view = createViewState({ instanceId: "tui-bw8", getSnapshot: () => snap });
    const hints = renderScreen(view.get(), snap, { cols: 160, rows: 40 }).lines.find((line) => line.includes("↑↓"));
    if (hints === undefined) throw new Error("Expected hint bar");
    expect(hints).toContain("S startup · v select/copy · F footer · q quit");
  });
});

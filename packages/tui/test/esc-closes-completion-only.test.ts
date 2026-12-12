import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as input from "../src/input.js";
import { parseCommand } from "../src/grammar.js";

// workspaces-94o (verify-screen's eig TUI survey): on an empty command line, Tab opens the completion list; Esc to close it ALSO went back
// one view (rig alpha -> its host), because main.ts cleared the completion on any non-Tab key before Esc asked whether the command bar was
// being edited, and an empty line read as "not editing". Esc while a completion list is open closes the list only.
//
// Runs the production handleInput from main.ts, as empty-line-verbs.test.ts and jk-navigation.test.ts do. Both of input.ts's Esc
// resolvers are offered, so the row runs against whichever one main.ts calls.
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

const ESC = [{ type: "key" as const, key: "escape" as const }];

/** The TUI on rig alpha (one step of history behind it), with or without a Tab completion list open, and an empty command line. */
function harness(completionOpen: boolean, inputLine = "") {
  const perform = vi.fn();
  const dispatch = vi.fn();
  const state = { palette: null, focusedPane: "explorer", selection: 0, section: "topology", drill: [{ kind: "host", name: "h" }, { kind: "rig", name: "alpha" }], history: [{ section: "topology", drill: [{ kind: "host", name: "h" }] }], filter: "" };
  const context: Record<string, unknown> & { completion?: unknown; inputLine?: unknown } = {
    nativeAttached: false, recoveryRefused: false,
    inputRevision: 0,
    inputLine,
    completion: completionOpen ? { message: "50 matches · keep typing, then Tab", candidates: ["/", ":"] } : null,
    startup: { state: { open: false }, interacted: vi.fn(), key: vi.fn() },
    lastScreen: { explorerWidth: 20, contentTargets: [], contentMaxOffset: 0, hitMap: [] },
    view: { get: () => state, dispatch },
    socket: { path: "owned.sock" },
    crashCartOpts: {},
    pendingRestoreConfirm: false,
    snapshot: {},
    computeExplorerRows: () => [{}, {}, {}],
    perform,
    draw: vi.fn(),
    ...input,
    parseCommand,
    commandContext: () => ({ state, snapshot: {} }),
  };
  const handle = vm.runInNewContext(native + "\nhandleInput", context) as (events: typeof ESC) => void;
  return { handle, perform, context };
}

describe("workspaces-94o: Esc while a Tab completion list is open", () => {
  it("RED: closes the list only; the view does not go back", () => {
    const h = harness(true);
    h.handle(ESC);
    expect(h.context.completion, "the list is closed").toBeNull();
    expect(h.perform, "no navigation").not.toHaveBeenCalled();
  });

  it("control: with no list open, Esc on an empty line goes back as before", () => {
    const h = harness(false);
    h.handle(ESC);
    expect(h.perform).toHaveBeenCalledExactlyOnceWith({ type: "back" });
  });

  it("control: with text typed, Esc clears the line and does not go back, as before", () => {
    const h = harness(false, "rig al");
    h.handle(ESC);
    expect(h.context.inputLine).toBe("");
    expect(h.perform).not.toHaveBeenCalled();
  });

  it("a second Esc, once the list is closed, goes back", () => {
    const h = harness(true);
    h.handle(ESC);
    h.handle(ESC);
    expect(h.perform).toHaveBeenCalledExactlyOnceWith({ type: "back" });
  });
});

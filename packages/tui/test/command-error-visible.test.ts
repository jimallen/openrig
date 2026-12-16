import { assert, describe, expect, it } from "vitest";
import { createViewState } from "../src/state.js";
import { parseCommand } from "../src/grammar.js";
import { renderScreen } from "../src/render.js";
import { demoSnapshot } from "../src/demo-data.js";
import { demoCrashCartModel } from "../src/crash-cart/crash-cart-model.js";
import type { FleetSnapshot, Screen, ViewStateStore } from "../src/types.js";

// workspaces-eay (verify-screen's eig TUI survey): a command error showed only at the END of the bottom status line, after the
// breadcrumb, so a long rig name cut it off at 120 columns, an 80-column screen did not show it at all, and a second TUI's status line
// starts with its control-socket path, which pushed even a short error out. The command bar showed nothing: the operator typed a
// command, pressed Enter, and nothing visible happened. The error now sits under the command bar, in full at every width.

const LONG_RIG = "stub-rig-with-a-really-long-name-for-truncation-and-wrapping-checks"; // the survey's fixture name

function fleet(): FleetSnapshot {
  const snap = demoSnapshot();
  const rig = snap.hosts[0]?.rigs[0];
  if (!rig) throw new Error("Expected first rig in demoSnapshot");
  rig.name = LONG_RIG;
  return snap;
}

function erred(command: string): { store: ViewStateStore; snap: FleetSnapshot } {
  const snap = fleet();
  const store = createViewState({ instanceId: "tui-1", getSnapshot: () => snap });
  store.dispatch(parseCommand(`rig ${LONG_RIG}`));
  expect(store.get().lastError, "the rig opened").toBeNull();
  store.dispatch(parseCommand(command));
  // workspaces-6v0: a name the held list lacks waits for a fresh read; the TUI resolves it when that read lands (main.ts). These rows
  // run no read, so resolve as the TUI does once it has: the error then stands where the command was typed.
  if (store.get().pendingDrill) store.dispatch({ type: "resolve-pending" });
  expect(store.get().lastError, "the command failed").not.toBeNull();
  return { store, snap };
}

/** What the screen shows between the command bar and the pane's top rule, joined back into one line (wrapped lines continue
 *  under a two-space indent). */
function underCommandBar(screen: Screen): string {
  const rule = screen.lines.findIndex((l, i) => i > 0 && l.includes("━"));
  return screen.lines.slice(1, rule).map((l, i) => (i === 0 ? l : l.replace(/^ {2}/, "")).trimEnd()).join("");
}

describe("a command error is shown where the operator is looking, in full, at every width (workspaces-eay)", () => {
  for (const [cols, rows] of [[80, 24], [120, 40]] as const) {
    it(`${String(cols)}x${String(rows)}: after a long breadcrumb, the error stands in full under the command bar`, () => {
      const { store, snap } = erred("agent nosuch");
      const screen = renderScreen(store.get(), snap, { cols, rows });
      const { lastError } = store.get();
      assert(lastError, "positive control: the command was refused");
      expect(underCommandBar(screen)).toBe(`✗ ${lastError}`);
      expect(store.get().lastError).toBe('no such agent "nosuch"');
    });
  }

  it("a second instance (its status line starts with the control socket): the error is still shown in full", () => {
    const { store, snap } = erred("agent nosuch");
    const screen = renderScreen(store.get(), snap, { cols: 120, rows: 40, controlSocketPath: "/tmp/vse-RDxr/home/.openrig/run/tui-tui-1-3389511-e62cedac.sock" });
    expect(underCommandBar(screen)).toBe('✗ no such agent "nosuch"');
  });

  it("an error longer than the screen wraps onto further lines and is never cut", () => {
    const name = "pod-with-a-long-identifier-too.member-with-an-even-longer-name-that-will-not-fit-on-one-line";
    const { store, snap } = erred(`agent ${name}`);
    const screen = renderScreen(store.get(), snap, { cols: 80, rows: 24 });
    expect(underCommandBar(screen)).toBe(`✗ no such agent "${name}"`);
    for (const line of screen.lines) expect(line.length).toBeLessThanOrEqual(80);
  });

  it("the crash-cart screen shows the error under its command bar too", () => {
    const { store, snap } = erred("agent nosuch");
    const screen = renderScreen(store.get(), snap, { cols: 80, rows: 24, daemonState: "down", crashCart: demoCrashCartModel() });
    expect(underCommandBar(screen)).toBe('✗ no such agent "nosuch"');
  });

  it("the Pulse view shows the error under its command bar too", () => {
    const { store, snap } = erred("agent nosuch");
    store.dispatch({ type: "tab", tab: "pulse" });
    expect(store.get().viewTab, "Pulse is open").toBe("pulse");
    store.dispatch(parseCommand("agent nosuch")); // the error from the command just run, with Pulse showing
    if (store.get().pendingDrill) store.dispatch({ type: "resolve-pending" }); // workspaces-6v0, as in erred()
    const screen = renderScreen(store.get(), snap, { cols: 80, rows: 24 });
    expect(screen.lines.some((l) => l.includes("PULSE")), "the Pulse screen rendered").toBe(true);
    expect(underCommandBar(screen)).toBe('✗ no such agent "nosuch"');
  });

  it("the crash-cart screen keeps its whole bottom chrome when an error takes a line under the command bar", () => {
    const { store, snap } = erred("agent nosuch");
    const options = { cols: 80, rows: 24, daemonState: "down" as const, crashCart: demoCrashCartModel() };
    const withError = renderScreen(store.get(), snap, options);
    const clean = createViewState({ instanceId: "tui-1", getSnapshot: () => snap });
    clean.dispatch(parseCommand(`rig ${LONG_RIG}`));
    const without = renderScreen(clean.get(), snap, options);
    expect(withError.lines).toHaveLength(24);
    expect(withError.lines.slice(-3)).toEqual(without.lines.slice(-3));
  });

  it("an error carrying terminal control characters is shown with spaces in their place, never sent to the terminal", () => {
    const { store, snap } = erred("agent x\u001b[2Jy");
    const screen = renderScreen(store.get(), snap, { cols: 80, rows: 24 });
    expect(underCommandBar(screen)).toBe('✗ no such agent "x [2Jy"');
    expect(screen.lines.slice(0, 3).join("")).not.toContain("\u001b");
  });

  it("control: with no error, nothing stands between the command bar and the pane", () => {
    const snap = fleet();
    const store = createViewState({ instanceId: "tui-1", getSnapshot: () => snap });
    store.dispatch(parseCommand(`rig ${LONG_RIG}`));
    const screen = renderScreen(store.get(), snap, { cols: 80, rows: 24 });
    expect(underCommandBar(screen)).toBe("");
  });
});

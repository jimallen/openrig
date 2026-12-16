import { describe, expect, it } from "vitest";
import { createViewState, emptySnapshot } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import type { FleetSnapshot } from "../src/types.js";

// workspaces-r1r (build-ux's zc4 survey): at 80 columns the Explorer cut every rig's state, the decision-relevant part of the row:
// "rig-alpha (sto…". Jim, 2026-11-21 (through the CoS, option (a)): when a rig row does not fit, the NAME is shortened with a middle
// ellipsis (as the rig table does) and the state is kept in full; the full name stays in the header, breadcrumb and detail. This is an
// exception, for rig rows only, to the S19 rule that an Explorer identity never ellipsises (agent rows keep that rule).

function fleet(rigs: { name: string; state?: string }[]): FleetSnapshot {
  return {
    ...emptySnapshot(),
    hydratedAt: "2031-01-01T00:00:00.000Z",
    hosts: [{ name: "host-c2763bae", reachable: true, rigs: rigs.map((r) => ({ name: r.name, id: `id-${r.name}`, lifecycleState: r.state ?? "running", pods: [] })) }],
  };
}

/** The Explorer pane's row text for a rig, at a size (the left pane, up to its divider). `head` is the start of the rig's name; the row's
 *  presence glyph is ▦ or ? (a rig with no pods read is ?). */
function rigRow(snap: FleetSnapshot, cols: number, rows: number, head: string): string {
  const view = createViewState({ instanceId: "r1r", getSnapshot: () => snap });
  const screen = renderScreen(view.get(), snap, { cols, rows });
  const row = screen.lines.map((line) => line.slice(0, screen.explorerWidth)).find((line) => new RegExp(`[▦?] ${head}`).test(line));
  expect(row, `the ${head} row:\n${screen.lines.join("\n")}`).toBeDefined();
  if (row === undefined) throw new Error(`missing ${head} row`);
  return row.trimEnd();
}

describe("workspaces-r1r: a rig row keeps its state in full when it does not fit", () => {
  it("RED: 80x24: rig-alpha (stopped) shows its state in full and middle-ellipsises the name", () => {
    const row = rigRow(fleet([{ name: "rig-alpha", state: "stopped" }]), 80, 24, "ri");
    expect(row).toMatch(/\(stopped\)$/);
    expect(row).toMatch(/[▦?] ri\S*…\S*a \(stopped\)$/);
  });

  it("RED: 80x24: a long name with a short state keeps the state and both ends of the name", () => {
    const row = rigRow(fleet([{ name: "customer-onboarding-pipeline", state: "held" }]), 80, 24, "cu");
    expect(row).toMatch(/[▦?] cu\S*…\S*ne \(held\)$/);
  });

  it("control: a rig row that fits is shown whole, as before", () => {
    expect(rigRow(fleet([{ name: "rig-beta" }]), 80, 24, "rig-beta")).toMatch(/[▦?] rig-beta$/);
    expect(rigRow(fleet([{ name: "rig-alpha", state: "stopped" }]), 120, 40, "rig-alpha")).toMatch(/[▦?] rig-alpha \(stopped\)$/);
  });

  it("control: a running rig (no state shown) with a long name is clipped at the pane edge as before (no state to keep)", () => {
    const row = rigRow(fleet([{ name: "customer-onboarding-pipeline" }]), 80, 24, "cu");
    expect(row).toMatch(/[▦?] customer-\S*…$/);
  });
});

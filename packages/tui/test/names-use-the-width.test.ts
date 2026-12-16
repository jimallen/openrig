import { describe, expect, it } from "vitest";
import { computeExplorerRows, createViewState } from "../src/state.js";
import { parseCommand } from "../src/grammar.js";
import { renderScreen } from "../src/render.js";
import { demoSnapshot } from "../src/demo-data.js";
import type { FleetSnapshot, Screen } from "../src/types.js";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value == null) throw new Error(`Expected ${label} to be defined`);
  return value;
}

// workspaces-tnr (build-ux's zc4 survey): the rig table cut seat and pod names to about 10 characters at 80, 120 AND 200 columns,
// leaving about 50 columns of a 200-column row unused, and two seats sharing a 10-character prefix (release-coordinator-primary /
// -secondary) read the same; the Explorer stayed about 30 columns wide at every width, so a long rig name was cut everywhere.

const RIG = "customer-onboarding-integration-verification";
const POD = "integration-and-verification";
const SEATS = ["release-coordinator-primary", "release-coordinator-secondary", "documentation-reviewer-secondary"];

/** The demo fleet with its rig renamed and its pods replaced by the survey's long-named pod. */
function longNames(rigName: string): FleetSnapshot {
  const snap = demoSnapshot();
  const rig = must(must(snap.hosts[0], "host").rigs[0], "rig");
  const template = must(must(rig.pods[0], "pod").agents[0], "agent");
  rig.name = rigName;
  rig.pods = [{ name: POD, agents: SEATS.map((s) => ({ ...template, name: `${POD}.${s}`, session: `${POD}-${s}@${rigName}`, attach: `tmux attach -t ${POD}-${s}@${rigName}` })) }];
  return snap;
}

function rigTable(cols: number, rows: number, rigName = RIG): Screen {
  const snap = longNames(rigName);
  const store = createViewState({ instanceId: "tnr", getSnapshot: () => snap });
  store.dispatch(parseCommand(`rig ${rigName}`));
  return renderScreen(store.get(), snap, { cols, rows });
}

/** The Explorer pane's part of each line. */
const explorerOf = (screen: Screen) => screen.lines.map((l) => l.slice(0, screen.explorerWidth));

/** The content pane's part of each line (right of the pane divider). */
const contentOf = (screen: Screen) => screen.lines.map((l) => l.slice(screen.explorerWidth + 1));

describe("names in the rig table and the Explorer use the width available (workspaces-tnr)", () => {
  it("200 columns: every seat and pod name stands in full in the rig table", () => {
    const content = contentOf(rigTable(200, 50)).join("\n");
    for (const seat of SEATS) expect(content, `${seat} in full`).toContain(seat);
    expect(content).toContain(POD);
  });

  it("120 columns (no spare width in that layout): two seats sharing a long prefix still read differently", () => {
    const content = contentOf(rigTable(120, 40));
    const cells = SEATS.slice(0, 2).map((seat) => content.find((l) => l.includes(seat.slice(-5))));
    expect(cells[0], "release-coordinator-primary's row shows its distinguishing end").toBeDefined();
    expect(cells[1], "release-coordinator-secondary's row shows its distinguishing end").toBeDefined();
    expect(cells[0]).not.toBe(cells[1]);
  });

  it("200 columns: the Explorer widens past 32 so a long rig name stands in full, and only as far as it needs", () => {
    const rigName = "customer-onboarding-verification-eu1"; // 36: fits within a quarter of 200 at the rig row's depth
    const screen = rigTable(200, 50, rigName);
    expect(explorerOf(screen).some((l) => l.includes(rigName)), explorerOf(screen).join("\n")).toBe(true);
    expect(screen.explorerWidth).toBeGreaterThan(32);
    expect(screen.explorerWidth, "grows to the label, not to the quarter").toBeLessThan(50);
  });

  it("200 columns: a name longer than a quarter of the screen grows the Explorer to the quarter and no further (the founder's bound)", () => {
    expect(rigTable(200, 50).explorerWidth).toBe(50);
  });

  it("instance table, 200 columns: seat and pod names stand in full, taken from the unused NOW width", () => {
    const snap = longNames(RIG);
    const store = createViewState({ instanceId: "tnr", getSnapshot: () => snap });
    const host = must(computeExplorerRows(store.get(), snap).find((row) => row.key === `host:${must(snap.hosts[0], "host").name}`), "host row");
    store.dispatch(host.action);
    const content = contentOf(renderScreen(store.get(), snap, { cols: 200, rows: 60 }));
    expect(content.some((l) => /RIG\s+POD\s+SEAT/.test(l)), content.join("\n")).toBe(true);
    for (const seat of SEATS) expect(content.some((l) => l.includes(seat)), `${seat} in full`).toBe(true);
    expect(content.some((l) => l.includes(POD))).toBe(true);
  });

  it("control: at 80 columns the Explorer keeps its usual width, and short names keep the usual table", () => {
    expect(rigTable(80, 24).explorerWidth).toBe(24);
    const snap = demoSnapshot();
    const store = createViewState({ instanceId: "tnr", getSnapshot: () => snap });
    store.dispatch(parseCommand(`rig ${must(must(snap.hosts[0], "host").rigs[0], "rig").name}`));
    const screen = renderScreen(store.get(), snap, { cols: 200, rows: 50 });
    expect(screen.explorerWidth).toBe(32);
    const header = must(contentOf(screen).find((l) => /POD\s+SEAT/.test(l)), "table header");
    expect(header.indexOf("RT") - header.indexOf("SEAT"), "SEAT keeps its 15 columns when names fit").toBe(16);
  });
});

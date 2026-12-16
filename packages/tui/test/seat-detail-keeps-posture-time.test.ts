import { describe, expect, it } from "vitest";
import { createViewState } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import { demoSnapshot } from "../src/demo-data.js";
import type { FleetSnapshot } from "../src/types.js";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value == null) throw new Error(`Expected ${label} to be defined`);
  return value;
}

// workspaces-r1r (build-ux's zc4 survey): at 80x24 the seat detail's CURRENT ACTIVITY rows were clipped at the pane edge, so the
// posture line lost its since-time, the part that says how long the seat has waited: "posture: needs input: permission_prompt since 1…".
// That section's rows now wrap under their label, as the detail's other sections already do.

const POSTURE = "needs input: permission_prompt since 16:05Z";
const REASON = "the seat asked for a permission to run a tool and nobody has answered it yet in this pane";

function seat(): { snap: FleetSnapshot; name: string } {
  const snap = demoSnapshot();
  const agent = must(must(must(must(snap.hosts[0], "host").rigs[0], "rig").pods[0], "pod").agents[0], "agent");
  // The detail's "reason" row is the activity's needsInput.reason, else its signalReason (render.ts activityReason).
  Object.assign(agent, { postureLine: POSTURE, activity: { ...(agent.activity ?? { state: "running" }), signalReason: REASON } });
  return { snap, name: agent.name };
}

/** The content pane's text of a rendered screen: everything after the pane divider. */
function content(lines: string[], explorerWidth: number): string[] {
  return lines.map((line) => line.slice(explorerWidth + 1));
}

/** One labelled row of the detail, with its continuation lines, joined back into one value. */
function field(lines: string[], label: string): string {
  const start = lines.findIndex((line) => new RegExp(`^.?\\s{1,2}${label}:`).test(line));
  if (start < 0) return "";
  const startLine = must(lines[start], `line ${String(start)}`);
  const out = [startLine.replace(new RegExp(`^.?\\s{1,2}${label}:\\s*`), "")];
  const indent = startLine.search(new RegExp(`${label}:`));
  for (let i = start + 1; i < lines.length; i++) {
    const line = must(lines[i], `line ${String(i)}`);
    if (!/^\s+\S/.test(line) || /^\s*\S+:\s/.test(line.trimStart() + " ") && line.search(/\S/) <= indent + label.length + 1) break;
    out.push(line.trim());
  }
  return out.join(" ").replace(/\s+/g, " ").trim();
}

describe("workspaces-r1r: the seat detail keeps the posture's since-time at 80 columns", () => {
  for (const [cols, rows] of [[80, 60], [120, 60]] as const) {
    it(`${cols === 80 ? "RED: " : ""}${String(cols)} columns: the posture line is shown in full, since-time included, within the pane`, () => {
      const { snap, name } = seat();
      const view = createViewState({ instanceId: "r1r", getSnapshot: () => snap });
      view.dispatch({ type: "drill", resource: "agent", name });
      const screen = renderScreen(view.get(), snap, { cols, rows });
      const pane = content(screen.lines, screen.explorerWidth);
      expect(field(pane, "posture"), pane.join("\n")).toBe(POSTURE);
      for (const line of pane) expect(line.trimEnd().length, line).toBeLessThanOrEqual(cols - screen.explorerWidth - 1);
    });
  }

  it("RED: 80 columns: a long activity reason in the same section is shown in full too", () => {
    const { snap, name } = seat();
    const view = createViewState({ instanceId: "r1r", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "agent", name });
    const screen = renderScreen(view.get(), snap, { cols: 80, rows: 60 });
    const pane = content(screen.lines, screen.explorerWidth);
    expect(field(pane, "reason"), pane.join("\n")).toBe(REASON);
  });
});

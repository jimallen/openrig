// workspaces-2si: the Explorer cursor (▶) marks what is open, so Enter opens it. Found by the workspaces-eig TUI survey (verify-screen,
// release-7 58ab4538b): (a) applying a filter moved the cursor to the first row (TOPOLOGY) while the content still showed the rig, and
// Esc left it there; (b) when the open seat was removed, the next refresh put the cursor on the next row (another pod) while the content
// still named that seat. Case (c), after a daemon outage, is workspaces-2d1's (the Explorer keeps its tree).
//
// Expected: the cursor follows the open item by identity, or stays on its parent when that item disappears. Filtering never moves it.
import { describe, expect, it } from "vitest";
import { computeExplorerRows, createViewState, refreshedSelection } from "../src/state.js";
import { demoSnapshot } from "../src/demo-data.js";
import type { FleetSnapshot } from "../src/types.js";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value == null) throw new Error(`Expected ${label} to be defined`);
  return value;
}

const selectedKey = (state: ReturnType<ReturnType<typeof createViewState>["get"]>, snap: FleetSnapshot) =>
  computeExplorerRows(state, snap)[state.selection]?.key;

describe("workspaces-2si: the Explorer cursor follows the open item", () => {
  it("(a) RED: a filter, and clearing it, leave the cursor on the open rig", () => {
    const snap = demoSnapshot();
    const firstHost = must(snap.hosts[0], "host");
    const host = firstHost.name;
    const rig = must(firstHost.rigs[0], "rig").name;
    const view = createViewState({ instanceId: "tui-2si", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "rig", name: rig });
    expect(selectedKey(view.get(), snap), "opening the rig puts the cursor on it").toBe(`rig:${host}/${rig}`);
    view.dispatch({ type: "filter", text: "big" });
    expect(selectedKey(view.get(), snap), "the filter does not move it").toBe(`rig:${host}/${rig}`);
    view.dispatch({ type: "filter", text: "" });
    expect(selectedKey(view.get(), snap), "clearing the filter (Esc) does not move it").toBe(`rig:${host}/${rig}`);
  });

  /** The demo fleet with the open seat (and, with `podToo`, its whole pod) gone, as the next refresh would serve it. */
  function without(snap: FleetSnapshot, agent: string, podToo: boolean): FleetSnapshot {
    const next = structuredClone(snap);
    for (const host of next.hosts) for (const rig of host.rigs) {
      rig.pods = rig.pods
        .map((pod) => ({ ...pod, agents: pod.agents.filter((a) => a.name !== agent) }))
        .filter((pod) => !podToo || !snap.hosts.some((h) => h.rigs.some((r) => r.pods.some((p) => p.name === pod.name && p.agents.some((a) => a.name === agent)))));
    }
    return next;
  }

  for (const podToo of [false, true]) {
    it(`(b) RED: when the open seat${podToo ? " and its pod are" : " is"} removed, the refreshed cursor stays on its ${podToo ? "rig" : "pod"}`, () => {
      const snap = demoSnapshot();
      const view = createViewState({ instanceId: "tui-2si", getSnapshot: () => snap });
      view.dispatch({ type: "drill", resource: "agent", name: "dev50.driver" });
      const before = computeExplorerRows(view.get(), snap);
      const oldKey = before[view.get().selection]?.key;
      expect(oldKey, "the cursor is on the open seat").toMatch(/^agent:.*\/dev50\.driver$/);
      const [, host = "", rig = "", pod = ""] = must(/^agent:([^/]+)\/([^/]+)\/([^/]+)\//.exec(must(oldKey, "oldKey")), "agent key match");
      const after = computeExplorerRows(view.get(), without(snap, "dev50.driver", podToo));
      const index = refreshedSelection(after, oldKey, view.get().selection);
      expect(after[index]?.key).toBe(podToo ? `rig:${host}/${rig}` : `pod:${host}/${rig}/${pod}`);
    });
  }

  it("control: a refresh in which the selected row is still there keeps it, wherever it moved", () => {
    const snap = demoSnapshot();
    const view = createViewState({ instanceId: "tui-2si", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "agent", name: "dev50.driver" });
    const before = computeExplorerRows(view.get(), snap);
    const oldKey = must(before[view.get().selection], "selected row").key;
    const after = [{ label: "moved in front", action: { type: "noop" as const }, key: "section:extra" }, ...before];
    expect(after[refreshedSelection(after, oldKey, view.get().selection)]?.key).toBe(oldKey);
  });
});

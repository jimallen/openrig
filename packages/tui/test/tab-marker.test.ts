// workspaces-eo3 — the content selection marker overwrote the active tab's bracket: on the rig view's tab row, selecting the
// tab right after the active one read "[ TABLE ›  RECENT". The marker is spliced over the character before a zone, and the tab
// zones began at each label's first column, so that character was the previous label's last one. CoS ruling: the marker sits
// inside the zone, at the label's letter ("[›TABLE ]"), so nothing on the line moves or truncates.
import { describe, expect, it } from "vitest";
import { demoSnapshot } from "../src/demo-data.js";
import { renderScreen } from "../src/render.js";
import { createViewState } from "../src/state.js";
import type { ViewState } from "../src/types.js";

const TABS = ["table", "recent", "overview", "graph", "health"] as const;
type Tab = (typeof TABS)[number];
const LABEL: Record<Tab, string> = { table: "TABLE", recent: "RECENT", overview: "OVERVIEW", graph: "GRAPH", health: "HEALTH" };

function tabRow(active: Tab, selected: number | null, cols = 160): string {
  const snap = demoSnapshot();
  const view = createViewState({ instanceId: "eo3", getSnapshot: () => snap });
  view.dispatch({ type: "drill", resource: "rig", name: "openrig-build" });
  view.dispatch({ type: "tab", tab: active as ViewState["viewTab"] });
  const first = renderScreen(view.get(), snap, { cols, rows: 50 });
  view.dispatch({ type: "layout", contentMaxOffset: first.contentMaxOffset, contentTargetCount: first.contentTargets.length });
  if (selected !== null) {
    view.dispatch({ type: "focus", pane: "content" });
    view.dispatch({ type: "content-select", index: selected });
  }
  const lines = renderScreen(view.get(), snap, { cols, rows: 50 }).lines;
  const row = lines.find((l) => /TABLE.*RECENT.*OVERVIEW.*GRAPH.*HEALTH/.test(l));
  if (!row) throw new Error(`no tab row with ${active} active:\n${lines.join("\n")}`);
  return row.slice(row.indexOf("┃") + 1);
}

describe("the tab row's selection marker never overwrites tab text", () => {
  for (const active of TABS) {
    for (const [index, tab] of TABS.entries()) {
      it(`${active} active, ${tab} selected: the marker sits on the space before ${LABEL[tab]}, every label intact`, () => {
        const plain = tabRow(active, null);
        const marked = tabRow(active, index);
        const changed: number[] = [];
        let i = 0;
        for (const ch of marked) {
          if (ch !== plain[i]) changed.push(i);
          i++;
        }
        expect(changed, `${plain}\n${marked}`).toHaveLength(1); // one column changes: the marker's
        const at = changed[0];
        if (at === undefined) throw new Error("expected one changed column");
        expect(marked[at]).toBe("›");
        expect(plain[at], "the marker replaced a space, not tab text").toBe(" ");
        expect(marked.slice(at + 1).startsWith(LABEL[tab]), "the marker sits right before the selected label").toBe(true);
        expect(marked).toContain(index === TABS.indexOf(active) ? `[›${LABEL[active]} ]` : `[ ${LABEL[active]} ]`);
      });
    }
  }
});

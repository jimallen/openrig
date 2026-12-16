import { describe, expect, it } from "vitest";
import { demoSnapshot } from "../src/demo-data.js";
import { createInputDecoder, resolveEscapeAction } from "../src/input.js";
import { createViewState, defaultSections } from "../src/state.js";
import { scopesExplorerRows } from "../src/scopes/scopes-model.js";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value == null) throw new Error(`Expected ${label} to be defined`);
  return value;
}

describe("founder-corrected Slice 4 entry point", () => {
  it("has no standalone execution section and opens execution from a SCOPES mission row", () => {
    expect(defaultSections().map((section) => section.name)).not.toContain("execution");
    const mission = must(must(demoSnapshot().scopes, "scopes")[0], "scope").mission;
    const row = must(scopesExplorerRows(demoSnapshot().scopes, new Set(), "").find((item) => item.key === `scopes-mission:${mission}`), "mission row");
    expect(row.action).toEqual({ type: "scopes-mission-open", mission });
  });

  it("returns from rich slice detail to the selected mission overview on bare Escape", () => {
    const snap = demoSnapshot();
    const firstScope = must(must(snap.scopes, "scopes")[0], "scope");
    const mission = firstScope.mission;
    const slice = must(firstScope.slices[0], "slice").dirName;
    const view = createViewState({ instanceId: "s04-escape", getSnapshot: () => snap });
    view.dispatch({ type: "scopes-mission-open", mission });
    view.dispatch({ type: "scopes-open", mission, slice });

    const decoder = createInputDecoder();
    expect(decoder.write("\x1b")).toEqual([]);
    const [escape] = decoder.flush();
    expect(escape).toEqual({ type: "key", key: "escape" });

    if (escape?.type !== "key") throw new Error("expected a key event from the decoder flush");
    const action = must(resolveEscapeAction(escape, view.get()), "escape action");
    expect(action).toEqual({ type: "back" });
    view.dispatch(action);
    expect(view.get().scopesSelected).toBeNull();
    expect(view.get().scopesMission).toBe(mission);
  });
});

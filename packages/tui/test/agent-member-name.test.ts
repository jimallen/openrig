// workspaces-c5y: the seat table shows each seat by its member name ("dev50 · guard"), so `agent guard` opens that seat when the
// shown name names exactly one seat. When it names several, the error lists the qualified forms that do work. Exact logical ids and
// session names keep working, and completion offers every name the command accepts.
import { describe, expect, it } from "vitest";
import { completeCommand } from "../src/commands/completion.js";
import { demoSnapshot } from "../src/demo-data.js";
import { createViewState } from "../src/state.js";
import type { FleetSnapshot } from "../src/types.js";

function must<T>(value: T | null | undefined, label: string): T {
  if (value == null) throw new Error(`Expected ${label}`);
  return value;
}

/** The demo fleet (pod dev50: driver, guard, qa; pod orch: lead), plus orch.qa, so the member name "qa" names two seats. */
function snapshot(): FleetSnapshot {
  const snap = demoSnapshot();
  const orch = must(must(must(snap.hosts[0], "host").rigs[0], "rig").pods.find((pod) => pod.name === "orch"), "orch pod");
  const lead = must(orch.agents.find((agent) => agent.name === "orch.lead"), "orch.lead agent");
  orch.agents.push({ ...lead, name: "orch.qa", session: "orch-qa@openrig-build", spec: "qa-agent" });
  // A logical id joined to its pod with "-" shows as the member too (orch-sec in pod orch → sec).
  orch.agents.push({ ...lead, name: "orch-sec", session: "orch-sec@openrig-build", spec: "lead-agent" });
  return snap;
}

function drill(name: string) {
  const snap = snapshot();
  const view = createViewState({ instanceId: "c5y", getSnapshot: () => snap });
  view.dispatch({ type: "drill", resource: "agent", name });
  // A name the held list lacks waits for the next read before it is called absent (workspaces-6v0); answer from that read.
  if (view.get().pendingDrill) view.dispatch({ type: "resolve-pending" });
  return view.get();
}

describe("workspaces-c5y: agent <member name>", () => {
  it("opens the seat when the shown member name names exactly one seat", () => {
    const state = drill("guard");
    expect(state.lastError ?? null).toBeNull();
    expect(state.drill.at(-1)).toEqual({ kind: "agent", name: "dev50.guard" });
  });

  it("names the qualified forms when the member name names several seats", () => {
    const state = drill("qa");
    expect(state.lastError).toBe('ambiguous agent "qa" — use one of: dev50.qa, orch.qa');
    expect(state.drill.at(-1)?.kind).not.toBe("agent");
  });

  it("keeps the exact logical id, the session name and the full path working", () => {
    expect(drill("dev50.qa").drill.at(-1)).toEqual({ kind: "agent", name: "dev50.qa" });
    expect(drill("orch-qa@openrig-build").drill.at(-1)).toEqual({ kind: "agent", name: "orch.qa" });
    expect(drill("vm-host/openrig-build/orch/orch.lead").drill.at(-1)).toEqual({ kind: "agent", name: "orch.lead" });
  });

  it("accepts the member name of a seat whose id joins its pod with a hyphen", () => {
    expect(drill("sec").drill.at(-1)).toEqual({ kind: "agent", name: "orch-sec" });
  });

  it("still says no such agent for a name no seat carries", () => {
    expect(drill("nobody").lastError).toBe('no such agent "nobody"');
  });

  it("spec-of accepts the member name the same way", () => {
    const snap = snapshot();
    const view = createViewState({ instanceId: "c5y-spec", getSnapshot: () => snap });
    view.dispatch({ type: "cross", kind: "spec-of", name: "guard" });
    expect(view.get().lastError ?? null).toBeNull();
    expect(view.get().drill.at(-1)).toEqual({ kind: "spec", name: "guard-agent", specKind: "agent" });
  });

  it("completion offers the member names that name one seat, beside the logical ids", () => {
    const snap = snapshot();
    const view = createViewState({ instanceId: "c5y-complete", getSnapshot: () => snap });
    const candidates = completeCommand("agent ", { state: view.get(), snapshot: snap }).candidates;
    expect(candidates).toEqual(expect.arrayContaining(["guard", "driver", "lead", "dev50.guard", "dev50.qa", "orch.qa"]));
    expect(candidates).not.toContain("qa");
  });
});

// workspaces-neg — a seat waiting on a permission prompt reads "needs you" in the rig table; the seat detail's NEEDS YOU
// and the Feed must say the same thing about it. The rig table's word comes from the agent status (the served display
// needs-input, or the seat's own runtime hook saying needs_input); the detail used to read only the arbitrated count,
// which stays 0 for a seat whose hook rung is not authoritative (Codex at trial, Pi, stub), and said "none".
import { describe, expect, it } from "vitest";
import { demoSnapshot } from "../src/demo-data.js";
import { renderScreen } from "../src/render.js";
import { createViewState, emptySnapshot } from "../src/state.js";
import { attentionLines } from "../src/attention/attention-model.js";
import type { AttentionRead } from "@openrig/daemon/attention";
import type { AgentRow, FleetSnapshot } from "../src/types.js";

function agentDetail(edit: (agent: AgentRow) => void): string {
  const snap = demoSnapshot();
  const agent = snap.hosts.flatMap((h) => h.rigs).flatMap((r) => r.pods).flatMap((p) => p.agents).find((a) => a.name === "dev50.driver");
  if (!agent) throw new Error("expected dev50.driver in demoSnapshot");
  edit(agent);
  const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
  view.dispatch({ type: "drill", resource: "agent", name: "dev50.driver", target: { host: "vm-host", rig: "openrig-build", pod: "dev50" } });
  return renderScreen(view.get(), snap, { cols: 160, rows: 120 }).lines.join("\n");
}

const needsYouSection = (screen: string) => {
  const lines = screen.split("\n");
  const at = lines.findIndex((l) => l.includes('── NEEDS YOU · '));
  return at < 0 ? "" : lines.slice(at, at + 3).join("\n");
};

describe("seat detail NEEDS YOU agrees with the seat's needs-you status", () => {
  it("a seat whose runtime hook says it waits on a permission prompt shows NEEDS YOU · 1 and the reason, not 'none'", () => {
    const out = needsYouSection(agentDetail((a) => {
      a.status = "needs_input";
      a.activity = { activity: "unknown", needsInput: { count: 0, reason: null }, decidedBy: null, signalReason: "permission_prompt", signalSource: "runtime_hook", eventAt: "2026-11-20T14:11:31.000Z" };
    }));
    expect(out).toMatch(/NEEDS YOU · 1/);
    expect(out).toMatch(/reason:\s+permission prompt/);
    expect(out).not.toContain("none on the served projections");
  });

  it("verify-screen nit: a launch held short of ready (listed in the Feed as blocked) shows NEEDS YOU · 1 with the daemon's error", () => {
    const out = needsYouSection(agentDetail((a) => {
      a.status = "launch_blocked";
      a.latestError = "the runner never reported ready. Fix: rig seat launch dev50-driver@openrig-build --fresh";
      a.activity = { activity: "unknown", needsInput: { count: 0, reason: null }, decidedBy: null, signalReason: null, signalSource: null, eventAt: null };
    }));
    expect(out).toMatch(/NEEDS YOU · 1/);
    expect(out).toMatch(/reason:\s+the runner never reported ready/);
  });

  it("a seat stopped on purpose shows NEEDS YOU · 0, whatever its last needs-input count", () => {
    const out = needsYouSection(agentDetail((a) => {
      a.status = "stopped";
      a.activity = { activity: "unknown", needsInput: { count: 1, reason: "permission_prompt" }, decidedBy: null, signalReason: "permission_prompt", signalSource: "runtime_hook", eventAt: null };
    }));
    expect(out).toMatch(/NEEDS YOU · 0/);
  });

  it.each([
    ["detached", 0],
    ["failed", 1],
    ["attention_required", 1],
  ] as const)("verify-screen N3: a seat whose table state is %s shows NEEDS YOU · %i, as the Feed lists it", (status, count) => {
    const out = needsYouSection(agentDetail((a) => {
      a.status = status;
      a.latestError = status === "detached" ? null : "launch exited 1";
      a.activity = { activity: "unknown", needsInput: { count: 1, reason: "permission_prompt" }, decidedBy: null, signalReason: "permission_prompt", signalSource: "runtime_hook", eventAt: null };
    }));
    expect(out).toMatch(new RegExp(`NEEDS YOU · ${String(count)}`));
    if (count === 1) expect(out).toMatch(/reason:\s+launch exited 1/);
  });

  it("a seat that is not waiting keeps NEEDS YOU · 0 and 'none on the served projections'", () => {
    const out = needsYouSection(agentDetail((a) => {
      a.status = "idle";
      a.activity = { activity: "idle-at-prompt", needsInput: { count: 0, reason: null }, decidedBy: "lifecycle-hooks", signalReason: "Stop", signalSource: "runtime_hook", eventAt: "2026-11-20T14:11:31.000Z" };
    }));
    expect(out).toMatch(/NEEDS YOU · 0/);
    expect(out).toContain("none on the served projections");
  });
});

describe("Feed: the seats source is an action source", () => {
  const feed = (sources: AttentionRead["sources"]): string => {
    const snap: FleetSnapshot = { ...emptySnapshot(), attentionRead: { scope: "instance", readAt: "2026-11-20T15:00:00Z", items: [], sources, detail: null, detailError: null } };
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    return attentionLines(view.get(), snap, 160).map((l) => l.text).join("\n");
  };
  const section = (text: string, title: string) => text.split("\n").slice(text.split("\n").indexOf(title) + 1).find((l) => l.trim() !== "") ?? "";

  it("an unavailable seats source makes Human requests unknown, not an all-clear, and leaves Updates alone", () => {
    const text = feed([{ source: "queue", state: "available", detail: "q" }, { source: "seats", state: "unavailable", detail: "Seat activity sources unavailable" }]);
    expect(section(text, "Human requests")).toContain("Unknown: a required source is unavailable or partial.");
    expect(section(text, "Updates")).toContain("No current items in the available source window.");
  });

  it("with every source available an empty Feed says so for both kinds", () => {
    const text = feed([{ source: "queue", state: "available", detail: "q" }, { source: "seats", state: "available", detail: "s" }]);
    expect(section(text, "Human requests")).toContain("No current items in the available source window.");
    expect(section(text, "Updates")).toContain("No current items in the available source window.");
  });
});

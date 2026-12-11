// workspaces-rxk — a rig whose members are all `runtime: terminal` (agent_ref builtin:terminal) read "0 seats" with an empty table
// while both shells ran: the daemon serves them as nodeKind "infrastructure", and the TUI dropped every non-agent node with no line
// saying so. The node records below are the daemon's own, measured on a private instance (rig ops-shells, release-7 cfef51198).
// They go through the TUI's real hydrate path (a fake daemon on the node route) and are rendered the way the TUI does.
import { describe, expect, it } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { hydrateSnapshot } from "../src/hydrate.js";
import { createViewState } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import { stripAnsi } from "../src/theme.js";
import type { ViewState } from "../src/types.js";
import { servedNodes } from "./helpers/served-seat-status.js";

const RIG = "ops-shells";
const shell = (id: string, sessionStatus: string, hash: string) => ({
  logicalId: `ops.${id}`, podNamespace: "ops", nodeKind: "infrastructure", runtime: "terminal", sessionStatus, lifecycleState: sessionStatus === "running" ? "running" : "detached",
  startupStatus: "ready", canonicalSessionName: `ops-${id}@${RIG}`, tmuxAttachCommand: `hc attach -- s-${hash}`, resolvedSpecName: null,
  agentActivity: { state: "unknown", reason: "no_runtime_hook", evidenceSource: "session_registry", sampledAt: "2031-03-04T16:05:41.008Z", evidence: null, fallback: true },
  activityState: { activity: "unknown", display: "unknown", needsInput: { count: 0, reason: null }, decidedBy: null, seq: 0, lastSwap: null },
  terminalActive: null,
});
const agent = {
  logicalId: "ops.lead", podNamespace: "ops", nodeKind: "agent", runtime: "claude-code", sessionStatus: "running", lifecycleState: "running", startupStatus: "ready",
  canonicalSessionName: `ops-lead@${RIG}`, resolvedSpecName: null,
  activityState: { activity: "working", display: "working", needsInput: { count: 0, reason: null }, decidedBy: "activity oracle" },
};

async function rigPage(nodes: unknown[], cols: number, pod = false, where: "rig" | "host" | "overview" = "rig"): Promise<string[]> {
  const route = (u: URL): Response => {
    if (u.pathname === "/healthz") return Response.json({ selfHostId: "fixture" });
    if (u.pathname === "/api/rigs/summary") return Response.json([{ id: `${RIG}-id`, name: RIG, lifecycleState: "running" }]);
    if (u.pathname === `/api/rigs/${RIG}-id/nodes`) return Response.json(servedNodes(nodes));
    if (u.pathname === "/api/ps") return Response.json([{ rigId: `${RIG}-id`, name: RIG, attentionCount: 0 }]); // workspaces-egy6.6: the daemon's count; none of these seats needs a person
    if (u.pathname === "/api/queue/list" || u.pathname === "/api/queue/recent-transitions" || u.pathname === "/api/specs/library") return Response.json([]);
    if (u.pathname === "/api/queue/human-updates") return Response.json({ items: [], limit: 20, truncated: false });
    if (u.pathname === "/api/health") return Response.json({ schema: "openrig.health-list/v0alpha1", total: 0, limit: 200, records: [], truncated: false, evaluatedAt: null });
    throw Error(`Unexpected fixture route ${u.pathname}`);
  };
  const fetchImpl: typeof fetch = (input) => {
    try { return Promise.resolve(route(new URL(input instanceof Request ? input.url : input.toString()))); } catch (err) { return Promise.reject(err instanceof Error ? err : new Error(String(err))); }
  };
  const client = new DaemonClient({ baseUrl: "http://fixture", fetchImpl });
  const context = { section: "topology", viewTab: where === "overview" ? "overview" : "table",
    drill: [{ kind: "host", name: "fixture" }, ...(where === "host" ? [] : [{ kind: "rig", name: RIG }]), ...(pod ? [{ kind: "pod", name: "ops" }] : [])] } as ViewState;
  const snap = await hydrateSnapshot(client, undefined, null, null, RIG, context);
  const state = { ...createViewState({ instanceId: "fixture", getSnapshot: () => snap }).get(), ...context };
  return renderScreen(state, snap, { cols, rows: 100, nowMs: Date.parse("2031-03-04T16:06:00Z") }).lines.map(stripAnsi);
}

describe("a rig's terminal seats are shown on its page, not dropped (workspaces-rxk)", () => {
  it("a rig of two running terminal seats says so, and names each with its state and how to attach", async () => {
    const lines = await rigPage([shell("shell1", "running", "05e363bd4b7f2436f3815d20"), shell("shell2", "running", "19fc094c69e23e11daac66ee")], 160);
    const text = lines.join("\n");
    expect(text).toMatch(/0 seats · 2 terminal seats · 0 working · 0 need attention/);
    expect(text).toMatch(/TERMINAL SEATS · 2/);
    const at = (name: string) => lines.findIndex((l) => new RegExp(`┃\\s+${name}\\s+running\\s+terminal\\s*$`).test(l));
    expect(at("shell1")).toBeGreaterThan(0);
    expect(lines[at("shell1") + 1]).toMatch(/attach:\s+hc attach -- s-05e363bd4b7f2436f3815d20/);
    expect(at("shell2")).toBeGreaterThan(0);
    expect(lines[at("shell2") + 1]).toMatch(/attach:\s+hc attach -- s-19fc094c69e23e11daac66ee/);
  });

  it("beside agent seats, a terminal seat is counted apart and never read as an agent (no activity is claimed for it)", async () => {
    const lines = await rigPage([agent, shell("shell1", "exited", "05e363bd4b7f2436f3815d20")], 160);
    const text = lines.join("\n");
    expect(text).toMatch(/1 seat · 1 terminal seat · 1 working · 0 need attention/);
    const at = lines.findIndex((l) => /┃\s+shell1\s+exited\s+terminal\s*$/.test(l));
    expect(at).toBeGreaterThan(0);
    expect(lines[at + 1]).toMatch(/attach:\s+hc attach -- s-05e363bd4b7f2436f3815d20/);
    expect(lines.some((l) => l.includes('shell1') && /working|idle|unknown/.test(l))).toBe(false);
  });

  it("on the pod page too, and every line fits an 80-column screen", async () => {
    const lines = await rigPage([shell("shell1", "running", "05e363bd4b7f2436f3815d20")], 80, true);
    expect(lines.join("\n")).toMatch(/TERMINAL SEATS · 1/);
    expect(lines.join("\n")).toContain("hc attach -- s-05e363bd4b7f2436f3815d20");
    expect(lines.every((line) => Array.from(line).length <= 80)).toBe(true);
  });

  it("the host page counts them and its seat table says the rig holds terminal seats, not that it has none", async () => {
    const lines = await rigPage([shell("shell1", "running", "05e363bd4b7f2436f3815d20"), shell("shell2", "running", "19fc094c69e23e11daac66ee")], 160, false, "host");
    const text = lines.join("\n");
    expect(text).toMatch(/1 rig · 0 seats · 2 terminal seats · 0 working/);
    expect(lines.some((l) => /ops-shells\s+—\s+\(2 terminals\)\s+running/.test(l))).toBe(true);
    expect(text).not.toContain("(no seats)");
  });

  it("the rig overview's shape counts them", async () => {
    const text = (await rigPage([agent, shell("shell1", "running", "05e363bd4b7f2436f3815d20")], 160, false, "overview")).join("\n");
    expect(text).toMatch(/shape:\s+1 pod · 1 seat · 1 terminal seat/);
  });

  it("a rig with no terminal seat shows no terminal section and the summary it had", async () => {
    const text = (await rigPage([agent], 160)).join("\n");
    expect(text).not.toMatch(/TERMINAL SEATS|terminal seat/);
    expect(text).toMatch(/1 seat · 1 working · 0 need attention/);
  });
});

describe("the summaries keep the terminal-seat count and the unknown count side by side (workspaces-fr2 rebased on rxk)", () => {
  const unread = { ...agent, logicalId: "ops.quiet", canonicalSessionName: `ops-quiet@${RIG}`,
    activityState: { activity: "unknown", display: "unknown", needsInput: { count: 0, reason: null }, decidedBy: null }, terminalActive: null, agentActivity: { state: "unknown" } };
  const nodes = [shell("shell1", "running", "05e363bd4b7f2436f3815d20"), agent, unread];
  it("the rig page and the host page each say 1 terminal seat and 1 unknown, and the unknown seat is not counted as needing attention", async () => {
    const summary = (lines: string[]) => lines.find((l) => /\d+ seats/.test(l)) ?? "";
    const rig = summary(await rigPage(nodes, 160));
    const host = summary(await rigPage(nodes, 160, false, "host"));
    expect(rig).toMatch(/2 seats · 1 terminal seat · 1 working · 0 need attention · 1 unknown · 0 open rows/);
    expect(host).toMatch(/1 rig · 2 seats · 1 terminal seat · 1 working · 0 need attention · 1 unknown · 0 open rows/);
  });
});

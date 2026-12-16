// workspaces-yqr2 (build-impl3, real TUI at 120x40, release-7 6ec248e16): a rig whose seats were blocked launches read
// "(needs you)" in the Explorer while every seat of it read ✕ blocked. The daemon serves a rig attention_required when any of its
// nodes is (ps-projection.ts deriveRigLifecycleState); m4z gave that one word, "needs you". A node in that state reaches the TUI
// as a seat that reads ✕ blocked (a launch that did not complete: startupStatus attention_required), ✕ failed (startupStatus
// failed) or ◐ needs you (an identity down-rank or a restore prompt), so the rig's word now follows its seats. The node records are
// shaped as measured on a private daemon (fmfe probes, release-7 6ec248e16) and go through the TUI's real hydrate path.
import { describe, expect, it } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { hydrateSnapshot } from "../src/hydrate.js";
import { createViewState } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import { stripAnsi } from "../src/theme.js";
import { connectionsLines } from "../src/connections/connections-model.js";
import { rigStateWord, seatsOf } from "../src/words.js";
import type { FleetSnapshot, ViewState } from "../src/types.js";
import { servedNodes } from "./helpers/served-seat-status.js";

const REFUSED = "Harness launch requires attention: stub launch failed: the runner exited (code 1)";
const seat = (rig: string, logicalId: string, served: Record<string, unknown>) => ({
  logicalId, podNamespace: logicalId.split(".")[0], nodeKind: "agent", runtime: "stub", canonicalSessionName: `${logicalId.replace(".", "-")}@${rig}`,
  resolvedSpecName: null, terminalActive: null, intentionallyStopped: false, identityVerdict: null, latestError: null, ...served,
});
// a launch whose runner exited before ready, and one held short of ready: both blocked (startupStatus attention_required)
const refused = (rig: string, id: string) => seat(rig, id, { sessionStatus: "detached", lifecycleState: "attention_required", startupStatus: "attention_required", latestError: REFUSED });
const held = (rig: string, id: string) => seat(rig, id, { sessionStatus: "running", lifecycleState: "attention_required", startupStatus: "attention_required", latestError: "Harness launch requires attention: timed out waiting for the runner to report ready" });
const fine = (rig: string, id: string) => seat(rig, id, { sessionStatus: "running", lifecycleState: "running", startupStatus: "ready",
  activityState: { activity: "working", display: "working", needsInput: { count: 0, reason: null }, decidedBy: "window-sampling" } });
// a seat at a restore prompt (lifecycleState attention_required, its launch ready): ◐ needs you
const prompted = (rig: string, id: string) => seat(rig, id, { sessionStatus: "running", lifecycleState: "attention_required", startupStatus: "ready", restoreOutcome: "attention_required" });
const crashed = (rig: string, id: string) => seat(rig, id, { sessionStatus: "running", lifecycleState: "attention_required", startupStatus: "failed" });

const RIGS: Record<string, unknown[]> = {
  "blocked-rig": [refused("blocked-rig", "dev.refused"), held("blocked-rig", "dev.held"), fine("blocked-rig", "dev.fine")],
  "mixed-rig": [refused("mixed-rig", "ops.refused"), prompted("mixed-rig", "ops.asks")],
  "failed-rig": [crashed("failed-rig", "qa.crash")],
};

// the connections reading in the snapshot's own form (as slack-print-link.test.ts builds it); inbound names the rig whose seats a
// connections-scoped hydrate reads (hydrate.ts readInventory)
const connectionsReading = (inbound: string | null): NonNullable<FleetSnapshot["connections"]> => ({
  observedAt: "2031-03-04T16:00:00Z", home: "/fixture-home", pid: 1, settingsSource: null, settings: [],
  configSource: { state: "default", path: null },
  configuration: { enabled: false, channel: null, inboundDestination: inbound, outboundDestinations: [], postLevel: "NOTICE", interruptLevel: "ALERT", botToken: "missing", appToken: "missing" },
  running: { state: "active", activatedAt: null, outboundReady: false, inboundReady: false, inboundState: "idle", applied: "matching" },
  state: "disabled", nextAction: "rig slack manifest --url",
  verification: { state: "none", at: null, actor: null }, registry: { state: "available", path: null }, humans: [],
});

interface Where { drill: ViewState["drill"]; viewTab?: ViewState["viewTab"]; section?: string; inbound?: string | null }
function fixtureClient(where: Where): DaemonClient {
  const route = (u: URL): Response => {
    if (u.pathname === "/healthz") return Response.json({ selfHostId: "fixture" });
    if (u.pathname === "/api/gateway/connections") return Response.json(connectionsReading(where.inbound ?? null));
    if (u.pathname === "/api/gateway/slack/manifest") return Response.json({});
    // every rig is authored from one spec, so a spec page lists all three as its consumers
    if (/^\/api\/rigs\/.+-id\/spec\.json$/.test(u.pathname)) return Response.json({ version: "0.2", name: "shared-spec", pods: [], edges: [] });
    if (u.pathname === "/api/specs/library") return Response.json([
      { id: "s1", kind: "rig", name: "shared-spec", version: "0.2", sourceType: "user_file", sourcePath: "/s/rig.yaml", relativePath: "rig.yaml", updatedAt: "2031-03-01T00:00:00.000Z" },
    ]);
    if (u.pathname === "/api/specs/library/s1/review") return Response.json({ sourceState: "library_item", kind: "rig", name: "shared-spec", version: "0.2", format: "pod_aware", pods: [], edges: [], graph: { nodes: [], edges: [] }, raw: "name: shared-spec", libraryEntryId: "s1", sourcePath: "/s/rig.yaml" });
    if (u.pathname === "/api/rigs/summary") return Response.json(Object.keys(RIGS).map((name) => ({ id: `${name}-id`, name, lifecycleState: "attention_required" })));
    const nodes = /^\/api\/rigs\/(.+)-id\/nodes$/.exec(u.pathname);
    if (nodes?.[1] !== undefined) return Response.json(servedNodes(RIGS[nodes[1]] ?? []));
    if (/^\/api\/rigs\/.+-id\/graph$/.test(u.pathname)) return Response.json({ nodes: [], edges: [] });
    if (/^\/api\/rigs\/.+-id\/status$/.test(u.pathname)) return Response.json({});
    if (u.pathname === "/api/queue/list" || u.pathname === "/api/queue/recent-transitions" ) return Response.json([]);
    if (u.pathname === "/api/queue/human-updates") return Response.json({ items: [], limit: 20, truncated: false });
    if (u.pathname === "/api/health") return Response.json({ schema: "openrig.health-list/v0alpha1", total: 0, limit: 200, records: [], truncated: false, evaluatedAt: null });
    throw Error(`Unexpected fixture route ${u.pathname}`);
  };
  const fetchImpl: typeof fetch = (input) => {
    try { return Promise.resolve(route(new URL(input instanceof Request ? input.url : input.toString()))); } catch (err) { return Promise.reject(err instanceof Error ? err : new Error(String(err))); }
  };
  return new DaemonClient({ baseUrl: "http://fixture", fetchImpl });
}
async function hydrated(where: Where) {
  const context = { section: "topology", viewTab: where.viewTab ?? "table", drill: where.drill } as ViewState;
  return { context, snap: await hydrateSnapshot(fixtureClient(where), undefined, null, null, "blocked-rig", context) };
}
/** Hydrate as main.ts does for a real view: the whole view state, and the rig named by its drill (selectedRigName), not a rig the
 * test chose. The TOPOLOGY home, a sibling rig's view and Connections then load only the seats that view loads. */
async function asViewed(where: Where) {
  const view: ViewState = { ...createViewState({ instanceId: "fixture" }).get(), section: where.section ?? "topology", viewTab: where.viewTab ?? "table", drill: where.drill };
  const rigName = view.drill.find((part) => part.kind === "rig")?.name ?? null;
  const snap = await hydrateSnapshot(fixtureClient(where), undefined, null, null, rigName, view);
  const lines = renderScreen({ ...createViewState({ instanceId: "fixture", getSnapshot: () => snap }).get(), ...view }, snap, { cols: 160, rows: 80, nowMs: Date.parse("2031-03-04T16:06:00Z") }).lines.map(stripAnsi);
  const loaded = (name: string) => { const rig = snap.hosts.flatMap((h) => h.rigs).find((r) => r.name === name); return rig ? !rig.inventoryNotLoaded && !rig.inventoryUnavailable : undefined; };
  return { snap, lines, loaded };
}
async function screen(where: Where, cols = 160): Promise<string[]> {
  const { context, snap } = await hydrated(where);
  const state = { ...createViewState({ instanceId: "fixture", getSnapshot: () => snap }).get(), ...context };
  return renderScreen(state, snap, { cols, rows: 80, nowMs: Date.parse("2031-03-04T16:06:00Z") }).lines.map(stripAnsi);
}
const host = { kind: "host", name: "fixture" } as const;
const pane = (l: string) => l.split("┃").at(-1) ?? "";

describe("a rig's word follows its seats (workspaces-yqr2)", () => {
  it("unit: blocked launches read blocked; a seat that needs you wins; failed seats read failed; otherwise 'attention'", () => {
    const st = (...statuses: string[]) => statuses.map((status) => ({ status }));
    expect(rigStateWord("attention_required", st("launch_blocked", "launch_blocked", "active"))).toBe("blocked");
    expect(rigStateWord("attention_required", st("launch_blocked", "attention_required"))).toBe("needs you");
    expect(rigStateWord("attention_required", st("launch_blocked", "needs_input"))).toBe("needs you");
    expect(rigStateWord("attention_required", st("failed", "idle"))).toBe("failed");
    expect(rigStateWord("attention_required", st("launch_blocked", "failed"))).toBe("blocked");
    // CoS ruling 2026-11-21: no loaded seat says a person is needed, so the word claims none (seats not loaded, or none explains it)
    expect(rigStateWord("attention_required", [])).toBe("attention");
    expect(rigStateWord("attention_required")).toBe("attention");
    expect(rigStateWord("attention_required", st("idle", "detached", "active"))).toBe("attention");
    // workspaces-0yz3: a seat looping on model errors explains a rig that needs attention: "errors", below the words that need a person or a fix
    expect(rigStateWord("attention_required", st("idle", "model_error"))).toBe("errors");
    expect(rigStateWord("attention_required", st("model_error", "failed"))).toBe("failed");
    expect(rigStateWord("attention_required", st("model_error", "needs_input"))).toBe("needs you");
    // every pod's seats count, not only the first pod's
    expect(rigStateWord("attention_required", seatsOf({ pods: [{ agents: st("idle") }, { agents: st("active") }, { agents: st("launch_blocked") }] }))).toBe("blocked");
    // every other rig state keeps its m4z word, whatever its seats say
    expect(rigStateWord("degraded", st("launch_blocked"))).toBe("degraded");
    expect(rigStateWord("stopped", st("failed"))).toBe("stopped");
  });

  it("the seats read as the fixture intends: ✕ blocked, ◐ needs you, ✕ failed (positive control for the rig rows)", async () => {
    const table = await screen({ drill: [host] });
    const mark = (name: string) => table.map(pane).find((l) => new RegExp(`[✕◐●⠋?○·] ${name}\\b`).test(l))?.match(new RegExp(`([✕◐●⠋?○·]) ${name}\\b`))?.[1];
    expect([mark("refused"), mark("held"), mark("asks"), mark("crash")], table.join("\n")).toEqual(["✕", "✕", "◐", "✕"]);
  });

  it("the Explorer names each rig by what its seats say: blocked, needs you, failed", async () => {
    const lines = await screen({ drill: [host] });
    expect(lines.some((l) => l.includes("blocked-rig (blocked)")), lines.join("\n")).toBe(true);
    expect(lines.some((l) => l.includes("mixed-rig (needs you)")), lines.join("\n")).toBe(true);
    expect(lines.some((l) => l.includes("failed-rig (failed)")), lines.join("\n")).toBe(true);
  });

  it("the rig OVERVIEW says blocked, and the seat table beside it says ✕ blocked for the blocked seats", async () => {
    const overview = await screen({ drill: [host, { kind: "rig", name: "blocked-rig" }], viewTab: "overview" });
    expect(overview.join("\n")).toMatch(/state:?\s+blocked\b/);
    const table = await screen({ drill: [host, { kind: "rig", name: "blocked-rig" }] });
    expect(table.filter((l) => /✕ (refused|held)\b/.test(pane(l))).length, table.join("\n")).toBe(2);
  });

  it("the host OVERVIEW and GRAPH name the rig's state the same way", async () => {
    const overview = await screen({ drill: [host], viewTab: "overview" });
    expect(overview.some((l) => pane(l).includes("blocked-rig") && /\bblocked\b/.test(pane(l)) && !pane(l).includes('needs you')), overview.join("\n")).toBe(true);
    // the rig's name holds the word "failed" itself, so the state is read with the name taken out
    expect(overview.some((l) => pane(l).includes("failed-rig") && /\bfailed\b/.test(pane(l).replaceAll("failed-rig", "")) && !pane(l).includes('needs you')), overview.join("\n")).toBe(true);
    const graph = await screen({ drill: [host], viewTab: "graph" });
    expect(graph.some((l) => l.includes("rig blocked-rig · blocked")), graph.join("\n")).toBe(true);
  });

  it("Connections names it the same way", async () => {
    const { snap } = await hydrated({ drill: [host] });
    const text = connectionsLines({ ...snap, connections: connectionsReading(null) }, 160).map((l) => l.text).join("\n");
    expect(text).toMatch(/blocked-rig · observed blocked · 3 seats/);
    expect(text).toMatch(/mixed-rig · observed needs you · 2 seats/);
  });
});

// verify-screen (live, 120x40): on the TOPOLOGY home the Explorer read "(needs you)" for a rig whose seats were all blocked launches,
// and Connections read "needs you" for every rig, because those views load no seats (hydrate.ts readInventory). The rows below
// hydrate as each real view does (asViewed), with a control that the seats really are not loaded there.
describe("a rig whose seats a view does not load reads 'attention' (workspaces-yqr2, CoS ruling)", () => {
  const explorerWord = (lines: string[], name: string) => lines.map((l) => new RegExp(`\\b${name} \\(([a-z ]+)\\)`).exec(l)?.[1]).find(Boolean);

  it("the TOPOLOGY home: no rig's seats are loaded, and no rig claims a person is needed", async () => {
    const { lines, loaded } = await asViewed({ drill: [] });
    expect(Object.keys(RIGS).map(loaded), "control: the home loads no rig's seats").toEqual([false, false, false]);
    expect(Object.keys(RIGS).map((name) => explorerWord(lines, name)), lines.join("\n")).toEqual(["attention", "attention", "attention"]);
    expect(lines.filter((l) => /\((needs you|blocked|failed)\)/.test(l)), lines.join("\n")).toEqual([]);
  });

  it("a sibling rig open: the open rig reads what its seats say, the others the neutral word", async () => {
    const { lines, loaded } = await asViewed({ drill: [host, { kind: "rig", name: "mixed-rig" }] });
    expect(Object.keys(RIGS).map(loaded), "control: only the open rig's seats are loaded").toEqual([false, true, false]);
    expect(Object.keys(RIGS).map((name) => explorerWord(lines, name)), lines.join("\n")).toEqual(["attention", "needs you", "attention"]);
  });

  it("the host view still loads every rig's seats, so each reads what its seats say", async () => {
    const { lines, loaded } = await asViewed({ drill: [host] });
    expect(Object.keys(RIGS).map(loaded)).toEqual([true, true, true]);
    expect(Object.keys(RIGS).map((name) => explorerWord(lines, name)), lines.join("\n")).toEqual(["blocked", "needs you", "failed"]);
  });

  it("Connections, hydrated as Connections: only the inbound rig's seats are loaded; it reads its seats, the rest 'attention'", async () => {
    for (const [inbound, expected] of [
      [null, ["attention", "attention", "attention"]],
      ["dev-refused@blocked-rig", ["blocked", "attention", "attention"]],
    ] as const) {
      const { snap, loaded } = await asViewed({ section: "connections", drill: [], inbound });
      expect(Object.keys(RIGS).map(loaded), `control, inbound ${String(inbound)}`).toEqual(Object.keys(RIGS).map((name) => inbound?.endsWith(`@${name}`) ?? false));
      expect(snap.connections?.configuration?.inboundDestination ?? null, "control: the reading is the one served").toBe(inbound);
      const text = connectionsLines(snap, 160).map((l) => l.text).join("\n");
      expect(Object.keys(RIGS).map((name) => new RegExp(`${name} · observed ([a-z ]+) ·`).exec(text)?.[1]), text).toEqual([...expected]);
    }
  });

  // verify-screen N2: a spec's consumer rigs. A Connections read lists them (the specs section reads none, hydrate readingOnly) and
  // loads only the inbound rig's seats, so the spec page drawn from it shows one rig with its seats' word and the rest neutral.
  it("a spec's consumer rigs: the one whose seats are loaded reads its seats' word, the others 'attention'", async () => {
    const { snap, loaded } = await asViewed({ section: "connections", drill: [], inbound: "dev-refused@blocked-rig" });
    expect(Object.keys(RIGS).map(loaded), "control: only blocked-rig's seats are loaded").toEqual([true, false, false]);
    const view: ViewState = { ...createViewState({ instanceId: "fixture", getSnapshot: () => snap }).get(), section: "specs", drill: [{ kind: "spec", name: "shared-spec" }] };
    const lines = renderScreen(view, snap, { cols: 160, rows: 80, nowMs: Date.parse("2031-03-04T16:06:00Z") }).lines.map(stripAnsi);
    const consumer = (name: string) => lines.map((l) => new RegExp(`\\b${name} · ([a-z]+(?: [a-z]+)*)`).exec(l.split("┃").at(-1) ?? "")?.[1]).find(Boolean);
    expect(Object.keys(RIGS).map(consumer), lines.join("\n")).toEqual(["blocked", "attention", "attention"]);
  });
});

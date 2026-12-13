// workspaces-m4z: the TUI showed the operator the daemon's tokens where it means words. The Explorer said "held-rig
// (attention_required)" where the rig table says "needs you"; a seat detail header said "agent verify.qa · needs_input"; the
// signal line said "tmux_session · session_missing"; counts said "1 seats", "1 agents" and "1 need attention". The node records
// below are shaped as the daemon serves them (zc4 survey, release-7 58ab4538b) and go through the TUI's real hydrate path (a fake
// daemon on the routes) and are rendered the way the TUI does.
import { describe, expect, it } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { hydrateSnapshot } from "../src/hydrate.js";
import { createViewState } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import { stripAnsi } from "../src/theme.js";
import { connectionsLines } from "../src/connections/connections-model.js";
import { count, decidedByWord, evidenceSourceWord, noun, plainWords, rigStateWord } from "../src/words.js";
import type { FleetSnapshot, ViewState } from "../src/types.js";
import { servedNodes } from "./helpers/served-seat-status.js";

const HELD = "held-rig";
const BARE = "bare-rig";
const seat = (logicalId: string, extra: Record<string, unknown>) => ({
  logicalId, podNamespace: logicalId.split(".")[0], nodeKind: "agent", runtime: "claude-code", sessionStatus: "running", lifecycleState: "running",
  startupStatus: "ready", canonicalSessionName: `${logicalId.replace(".", "-")}@${HELD}`, resolvedSpecName: null, terminalActive: null, ...extra,
});
const NODES = [
  seat("dev.ask", { resolvedSpecName: "asker",
    agentActivity: { state: "needs_input", reason: "permission_prompt", evidenceSource: "runtime_hook", sampledAt: "2031-03-04T16:05:41.008Z", evidence: null, fallback: false },
    activityState: { activity: "needs_input", display: "needs-input", needsInput: { count: 1, reason: "permission_prompt" }, decidedBy: "lifecycle-hooks", seq: 3, lastSwap: null },
  }),
  seat("dev.gone", {
    agentActivity: { state: "unknown", reason: "session_missing", evidenceSource: "tmux_session", sampledAt: "2031-03-04T16:05:41.008Z", evidence: null, fallback: true },
    activityState: { activity: "unknown", display: "unknown", needsInput: { count: 0, reason: null }, decidedBy: null, seq: 0, lastSwap: null },
  }),
  seat("ops.lead", { activityState: { activity: "working", display: "working", needsInput: { count: 0, reason: null }, decidedBy: "window-sampling" } }),
];
const SNAKE = /\b[a-z]+(?:_[a-z]+)+\b/;

// hydrateAs: the section the snapshot is read for. The specs section reads no consumers (hydrate readingOnly); Connections
// reads them, so a spec page with its consumers is the specs page drawn from that snapshot.
interface Where { drill: ViewState["drill"]; viewTab?: string; section?: string; runningOf?: string; hydrateAs?: string }
async function hydrated(where: Where, rigs: string[]) {
  const route = (u: URL): Response => {
    if (u.pathname === "/healthz") return Response.json({ selfHostId: "fixture" });
    if (u.pathname === "/api/rigs/summary") return Response.json(rigs.map((name) => ({ id: `${name}-id`, name, lifecycleState: "attention_required" })));
    if (u.pathname === `/api/rigs/${HELD}-id/nodes`) return Response.json(servedNodes(NODES));
    if (u.pathname === `/api/rigs/${BARE}-id/nodes`) return Response.json([]);
    if (u.pathname === "/api/ps") return Response.json(rigs.map((name) => ({ rigId: `${name}-id`, name, attentionCount: name === HELD ? 1 : 0 })));
    if (u.pathname.startsWith("/api/rigs/") && u.pathname.endsWith("/status")) return Response.json({});
    if (u.pathname === `/api/rigs/${HELD}-id/spec.json`) return Response.json({ version: "0.2", name: "held-spec", pods: [], edges: [] });
    if (u.pathname === "/api/specs/library") return Response.json([
      { id: "s1", kind: "rig", name: "held-spec", version: "0.2", sourceType: "user_file", sourcePath: "/s/rig.yaml", relativePath: "rig.yaml", updatedAt: "2031-03-01T00:00:00.000Z" },
      { id: "s2", kind: "agent", name: "asker", version: "0.1.0", sourceType: "user_file", sourcePath: "/s/asker.yaml", relativePath: "agents/asker.yaml", updatedAt: "2031-03-01T00:00:00.000Z" },
    ]);
    if (u.pathname === "/api/specs/library/s1/review") return Response.json({ sourceState: "library_item", kind: "rig", name: "held-spec", version: "0.2", format: "pod_aware", pods: [], edges: [], graph: { nodes: [], edges: [] }, raw: "name: held-spec", libraryEntryId: "s1", sourcePath: "/s/rig.yaml" });
    if (u.pathname === "/api/specs/library/s2/review") return Response.json({ sourceState: "library_item", kind: "agent", name: "asker", version: "0.1.0", profiles: [{ name: "default" }], resources: { skills: [] }, startup: { files: [], actions: [] }, raw: "name: asker" });
    if (u.pathname === "/api/queue/list" || u.pathname === "/api/queue/recent-transitions") return Response.json([]);
    if (u.pathname === "/api/queue/human-updates") return Response.json({ items: [], limit: 20, truncated: false });
    if (u.pathname === "/api/health") return Response.json({ schema: "openrig.health-list/v0alpha1", total: 0, limit: 200, records: [], truncated: false, evaluatedAt: null });
    throw Error(`Unexpected fixture route ${u.pathname}`);
  };
  const fetchImpl: typeof fetch = (input) => {
    try { return Promise.resolve(route(new URL(input instanceof Request ? input.url : input.toString()))); } catch (err) { return Promise.reject(err instanceof Error ? err : new Error(String(err))); }
  };
  const client = new DaemonClient({ baseUrl: "http://fixture", fetchImpl });
  const context = { section: where.section ?? "topology", viewTab: where.viewTab ?? "table", drill: where.drill } as ViewState;
  const readFor = where.hydrateAs ? { ...context, section: where.hydrateAs, drill: [] } as ViewState : context;
  return { context, snap: await hydrateSnapshot(client, undefined, null, null, HELD, readFor) };
}
async function screen(where: Where, cols = 160, rigs: string[] = [HELD, BARE]): Promise<string[]> {
  const { context, snap } = await hydrated(where, rigs);
  const state = { ...createViewState({ instanceId: "fixture", getSnapshot: () => snap }).get(), ...context, ...(where.runningOf ? { runningOf: where.runningOf } : {}) };
  return renderScreen(state, snap, { cols, rows: 100, nowMs: Date.parse("2031-03-04T16:06:00Z") }).lines.map(stripAnsi);
}
const host = { kind: "host", name: "fixture" } as const;
const rig = { kind: "rig", name: HELD } as const;
const agent = (name: string) => ({ kind: "agent", name }) as const;

describe("words for the daemon's tokens (workspaces-m4z)", () => {
  it("counts agree with their number", () => {
    expect([count(0, "seat"), count(1, "seat"), count(2, "seat"), count(1, "entry", "entries"), noun(1, "row"), noun(3, "row")])
      .toEqual(["0 seats", "1 seat", "2 seats", "1 entry", "row", "rows"]);
  });

  // yqr2 (CoS ruling 2026-11-21): with no seat that says a person is needed, an attention rig reads the neutral "attention"
  it("a rig in attention with no seats to say why reads 'attention'; every other state reads in plain words", () => {
    expect(["running", "recoverable", "stopped", "degraded", "attention_required"].map((state) => rigStateWord(state)))  // yqr2: rigStateWord takes the rig's seats second; a bare .map would pass the index there
      .toEqual(["running", "recoverable", "stopped", "degraded", "attention"]);
  });

  it("each evidence source has a name, and a token the daemon adds later still reads in words", () => {
    expect(["runtime_hook", "pane_heuristic", "terminal_activity", "tmux_session", "external_cli", "session_registry", "runner_sidecar", "some_new_source"].map(evidenceSourceWord))
      .toEqual(["runtime hook", "pane text", "terminal activity", "terminal session", "external CLI", "session registry", "runner sidecar", "some new source"]);
    expect(plainWords("no_runtime_hook")).toBe("no runtime hook");
  });

  it("each rung that decides a seat's activity has a name, the same as its evidence source where they are one signal", () => {
    expect(["self-report", "lifecycle-hooks", "window-sampling", "needs-input-chrome", "background-job", "some-new-rung"].map(decidedByWord))
      .toEqual(["the runtime's self-report", "runtime hooks", "terminal activity", "an input prompt on screen", "a background job", "some new rung"]);
  });
});

describe("the operator sees words, never the daemon's tokens (workspaces-m4z)", () => {
  it("the Explorer names a rig that needs a person as the rig table does", async () => {
    const lines = await screen({ drill: [host] });
    expect(lines.some((l) => l.includes(`${HELD} (needs you)`))).toBe(true);
    expect(lines.filter((l) => SNAKE.test(l))).toEqual([]);
  });

  it("a seat that needs input: the header, activity, reason and signal lines say it in words", async () => {
    const lines = await screen({ drill: [host, rig, agent("dev.ask")] });
    const text = lines.join("\n");
    expect(text).toMatch(/agent dev\.ask · ◐ needs you/);
    expect(text).toMatch(/activity:?\s+needs you/);
    expect(text).toMatch(/reason:?\s+permission prompt/);
    expect(text).toMatch(/signal:?\s+runtime hook · permission prompt/);
    expect(text).toMatch(/decided by:?\s+runtime hooks\s*$/m);
    expect(lines.filter((l) => SNAKE.test(l))).toEqual([]);
  });

  it("a seat whose session is gone: the signal line names its source and reason in words", async () => {
    const text = (await screen({ drill: [host, rig, agent("dev.gone")] })).join("\n");
    expect(text).toMatch(/signal:?\s+terminal session · session missing/);
  });

  it("the rig table's summary agrees with its numbers", async () => {
    const text = (await screen({ drill: [host, rig] })).join("\n");
    expect(text).toMatch(/3 seats · 1 working · 1 needs attention · 1 unknown · 0 open rows/);
  });

  it("the rig OVERVIEW: its state, its shape, and each pod's seats and states in words", async () => {
    const lines = await screen({ drill: [host, rig], viewTab: "overview" });
    const text = lines.join("\n");
    expect(text).toMatch(/state:?\s+needs you/);
    expect(text).toMatch(/2 pods · 3 seats/);
    expect(lines.some((l) => /\bops\s+1 seat\s+working\b/.test(l))).toBe(true);
    expect(lines.some((l) => /\bdev\s+2 seats\s+needs you · unknown\b/.test(l))).toBe(true);
    expect(lines.filter((l) => SNAKE.test(l))).toEqual([]);
  });

  it("the host table: a rig with no agent seats reads its state in words, and the summary agrees with its numbers", async () => {
    const lines = await screen({ drill: [host] }, 160, [HELD, BARE]);
    // the content pane only: the Explorer's bare-rig row shares a screen line with another seat's table row
    // yqr2: the neutral word, which fits the table's 10-cell STATE column
    expect(lines.some((l) => { const pane = l.split("┃").at(-1) ?? ""; return pane.includes(BARE) && /\battention\b/.test(pane) && !/needs attention|…/.test(pane) && !pane.includes('needs you'); }), lines.join("\n")).toBe(true);
    expect((await screen({ drill: [host] }, 160, [HELD])).join("\n")).toMatch(/1 rig · 3 seats · 1 working · 1 needs attention/);
  });

  it("the host OVERVIEW and GRAPH name each rig's state in words", async () => {
    const overview = await screen({ drill: [host], viewTab: "overview" }, 160, [HELD]);
    expect(overview.join("\n")).toMatch(/1 rig · 3 seats/);
    expect(overview.some((l) => l.includes(HELD) && /\bneeds you\b/.test(l) && l.includes('2 pods · 3 seats'))).toBe(true);
    expect(overview.filter((l) => SNAKE.test(l))).toEqual([]);
    const graph = await screen({ drill: [host], viewTab: "graph" }, 160, [HELD]);
    expect(graph.some((l) => l.includes(`rig ${HELD} · needs you`))).toBe(true);
  });

  it("a spec's observed consumer rigs and the seats running a spec name each state in words", async () => {
    const rigSpec = await screen({ section: "specs", drill: [{ kind: "spec", name: "held-spec" }], hydrateAs: "connections" });
    // a connections-scoped read loads no seats for held-rig, so its consumer row reads the neutral word (yqr2)
    expect(rigSpec.some((l) => /\bheld-rig · attention\b/.test(l))).toBe(true);
    const running = await screen({ drill: [], runningOf: "asker" });
    expect(running.some((l) => /dev\.ask\s+·\s+held-rig \/ dev\s+·\s+needs you/.test(l))).toBe(true);
  });

  it("Connections names each rig's observed state in words", async () => {
    // the rig rows come from a hydrate that reads the seats (topology; the connections-scoped read loads none), and the
    // connections reading is in the snapshot's own form, as slack-print-link.test.ts builds it
    const { snap } = await hydrated({ drill: [host] }, [HELD, BARE]);
    const connections: FleetSnapshot["connections"] = {
      observedAt: "2031-03-04T16:00:00Z", home: "/fixture-home", pid: 1, settingsSource: null, settings: [],
      configSource: { state: "default", path: null },
      configuration: { enabled: false, channel: null, inboundDestination: null, outboundDestinations: [], postLevel: "NOTICE", interruptLevel: "ALERT", botToken: "missing", appToken: "missing" },
      running: { state: "active", activatedAt: null, outboundReady: false, inboundReady: false, inboundState: "idle", applied: "matching" },
      state: "disabled", nextAction: "rig slack manifest --url",
      verification: { state: "none", at: null, actor: null }, registry: { state: "available", path: null }, humans: [],
    };
    const text = connectionsLines({ ...snap, connections }, 160).map((l) => l.text).join("\n");
    expect(text).toMatch(/held-rig · observed needs you · 3 seats/);
    expect(text).toMatch(/bare-rig · observed attention · 0 seats/);
  });
});

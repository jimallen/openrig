// workspaces-fmfe (verify-screen, m4z review): the GRAPH tab drew a seat whose session is gone as ✕ while the rig table read
// it ○ detached. Measured on a private daemon (release-7 6ec248e16, a stub seat that came up ready and whose runner was then
// killed): the node route (the table's read) serves sessionStatus/lifecycleState detached, startupStatus ready and an identity
// verdict of session_missing; the graph route served the raw session row status "running" and startupStatus attention_required
// (its own copy of the identity down-rank), which the graph reads as a blocked launch (✕). The fix is in the daemon: the graph
// route serves the node route's state (graph-projection.ts). These rows pin the TUI end: given the two routes' state for one
// seat, the graph card and the table row agree. The values are the probes' (node route) and the graph route's after the fix
// (measured again on a private daemon at the fmfe tip), through the TUI's real hydrate path (a fake daemon on the routes).
import { describe, expect, it } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { hydrateSnapshot } from "../src/hydrate.js";
import { createViewState } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import { stripAnsi } from "../src/theme.js";
import type { ViewState } from "../src/types.js";
import { served as served_, servedNodes } from "./helpers/served-seat-status.js";

const RIG = "rig-beta";
const VERDICT = { nodeId: "01M7XZFYRV5GMY83X06C33HNZS", verdict: "pane_missing", evidenceSource: "tmux_session", reason: "session_missing",
  evidence: { registeredPane: "t1", observedPid: null, observedCommand: null, matchedLayer: null }, sessionName: "work-worker@rig-beta", observedAt: "2026-11-21T02:38:29.376Z" };
const node = (served: { lifecycleState: string; startupStatus: string; storedStartupStatus?: string | null; sessionStatus?: string; heldReason?: string | null; identityVerdict?: unknown; terminalActive?: boolean | null }) => ({
  logicalId: "work.worker", podNamespace: "work", nodeKind: "agent", runtime: "stub", canonicalSessionName: "work-worker@rig-beta",
  sessionStatus: "detached", intentionallyStopped: false, identityVerdict: VERDICT, terminalActive: false, resolvedSpecName: null, ...served,
});
// the graph route serves the node route's sessionStatus as status and its startupStatus as given
const nodeStatus = (served: Omit<Parameters<typeof node>[0], "lifecycleState">) => served_(node({ lifecycleState: "running", ...served })).seatStatus;
const graphOf = (served: { sessionStatus: string; startupStatus: string; storedStartupStatus?: string | null; heldReason?: string | null; identityVerdict?: unknown; terminalActive?: boolean | null }) => ({
  nodes: [
    { id: "pod-work", type: "podGroup", data: { logicalId: "work", podNamespace: "work", runtime: null, model: null, status: null, nodeKind: "agent", startupStatus: null, contextUsedPercentage: null } },
    { id: "n-worker", type: "rigNode", parentId: "pod-work", data: { logicalId: "work.worker", podNamespace: "work", runtime: "stub", model: null, status: served.sessionStatus,
      nodeKind: "agent", startupStatus: served.startupStatus, ...(served.storedStartupStatus !== undefined ? { storedStartupStatus: served.storedStartupStatus } : {}),
      contextUsedPercentage: null, agentActivity: null, terminalActive: served.terminalActive ?? false,
      identityVerdict: served.identityVerdict === undefined ? VERDICT : served.identityVerdict, heldReason: served.heldReason ?? null, canonicalSessionName: "work-worker@rig-beta",
      // workspaces-wu6q: the graph route serves the status the node route decided for this seat
      seatStatus: nodeStatus(served) } },
  ],
  edges: [],
});

interface Served { sessionStatus: string; startupStatus: string; storedStartupStatus?: string | null; heldReason?: string | null; identityVerdict?: unknown; terminalActive?: boolean | null }
async function screen(nodes: Served[], viewTab: "graph" | "table" | "detail"): Promise<string[]> {
  const route = (u: URL): Response => {
    if (u.pathname === "/healthz") return Response.json({ selfHostId: "fixture" });
    if (u.pathname === "/api/rigs/summary") return Response.json([{ id: `${RIG}-id`, name: RIG, lifecycleState: "running" }]);
    if (u.pathname === `/api/rigs/${RIG}-id/nodes`) return Response.json(servedNodes(nodes));
    if (u.pathname === `/api/rigs/${RIG}-id/graph`) {
      const first = nodes[0];
      if (!first) throw new Error("expected at least one served node");
      return Response.json(graphOf(first));
    }
    if (u.pathname === "/api/queue/list" || u.pathname === "/api/queue/recent-transitions" || u.pathname === "/api/specs/library") return Response.json([]);
    if (u.pathname === "/api/queue/human-updates") return Response.json({ items: [], limit: 20, truncated: false });
    if (u.pathname === "/api/health") return Response.json({ schema: "openrig.health-list/v0alpha1", total: 0, limit: 200, records: [], truncated: false, evaluatedAt: null });
    throw Error(`Unexpected fixture route ${u.pathname}`);
  };
  const fetchImpl: typeof fetch = (input) => {
    try { return Promise.resolve(route(new URL(input instanceof Request ? input.url : input.toString()))); } catch (err) { return Promise.reject(err instanceof Error ? err : new Error(String(err))); }
  };
  const client = new DaemonClient({ baseUrl: "http://fixture", fetchImpl });
  const drill: ViewState["drill"] = [{ kind: "host", name: "fixture" }, { kind: "rig", name: RIG },
    ...(viewTab === "detail" ? [{ kind: "pod", name: "work" }, { kind: "agent", name: "work.worker" }] as const : [])];
  const context = { section: "topology", viewTab: viewTab === "detail" ? "table" : viewTab, drill } as ViewState;
  const snap = await hydrateSnapshot(client, undefined, null, null, RIG, context);
  const state = { ...createViewState({ instanceId: "fixture", getSnapshot: () => snap }).get(), ...context };
  return renderScreen(state, snap, { cols: 140, rows: 60, nowMs: Date.parse("2026-11-21T02:39:00Z") }).lines.map(stripAnsi);
}
const card = (lines: string[]) => lines.find((l) => /[│┃] [●·◐○✕] worker\b/.test(l))?.match(/([●·◐○✕]) worker\b/)?.[1] ?? null;
const tableMark = (lines: string[]) => lines.find((l) => /\bwork\b.*[●·◐○✕?⚑⠋] worker\b/.test(l.split("┃").at(-1) ?? ""))?.split("┃").at(-1)?.match(/([●·◐○✕?⚑]) worker\b/)?.[1] ?? null;

describe("the graph marks a seat whose session is gone as the table does (workspaces-fmfe)", () => {
  it("a seat that was ready and lost its session: the graph card reads ○, as the table's ○ detached", async () => {
    const seat = node({ lifecycleState: "detached", startupStatus: "ready" });
    const graph = await screen([seat], "graph");
    const table = await screen([seat], "table");
    expect(tableMark(table), table.join("\n")).toBe("○");
    expect(card(graph), graph.join("\n")).toBe("○");
  });

  it("control: a launch that never completed keeps ✕ in the graph, as the table's ✕ blocked", async () => {
    const seat = node({ lifecycleState: "attention_required", startupStatus: "attention_required" });
    const graph = await screen([seat], "graph");
    const table = await screen([seat], "table");
    expect(tableMark(table), table.join("\n")).toBe("✕");
    expect(card(graph), graph.join("\n")).toBe("✕");
  });

  // verify-qa (fmfe review): the graph route dropped the node route's heldReason, so a held seat drew ○. The values are what
  // both routes serve for a held seat (an in-memory app at the fmfe tip: exited, startup ready, a node.held event, no verdict).
  // workspaces-0xml: the table now reads heldReason too, so the seat reads ◐ held on both views.
  it("a held seat: the graph card and the table both read ◐ from the served reason; without it the graph reads ○", async () => {
    const held = node({ sessionStatus: "exited", lifecycleState: "detached", startupStatus: "ready", heldReason: "waiting for operator", identityVerdict: null });
    expect(card(await screen([held], "graph"))).toBe("◐");
    expect(tableMark(await screen([held], "table")), "workspaces-0xml: the table agrees").toBe("◐");
    expect(card(await screen([{ ...held, heldReason: null }], "graph")), "control: the reason is what draws ◐").toBe("○");
  });

  // workspaces-m1gh (CoS ruling): the graph drew a stopped session ✕ while the table read ○ stopped. A stopped session is not a
  // failure: both read ○. A failed session keeps ✕ on both. workspaces-6lsc (CoS ruling 2026-11-26): neither word is a session value, so
  // the held rule compares none, and a held seat reads ◐ on both whatever its session word.
  it("a stopped session reads ○ on the graph and the table, a held one ◐; a failed session keeps ✕ on both", async () => {
    const stopped = node({ sessionStatus: "stopped", lifecycleState: "detached", startupStatus: "ready", identityVerdict: null });
    const marks = async (seat: ReturnType<typeof node>) => [card(await screen([seat], "graph")), tableMark(await screen([seat], "table"))];
    expect(await marks(stopped)).toEqual(["○", "○"]);
    expect(await marks({ ...stopped, heldReason: "waiting for operator" })).toEqual(["◐", "◐"]);
    expect(await marks({ ...stopped, sessionStatus: "failed" }), "control: a failed session").toEqual(["✕", "✕"]);
  });
});

// workspaces-k3qe: a running seat whose pane does not match its identity (verdict mismatch) read "✕ blocked" with a LAUNCH section,
// as if its launch had not completed. The daemon serves such a seat startupStatus attention_required (the identity down-rank,
// node-inventory.ts) and its stored startup status beside it; a launch that did not complete is the STORED attention_required.
// The values are what both routes serve for this seat (rigs-routes.test.ts, the k3qe row).
const MISMATCH = { nodeId: "01M7XZFYRV5GMY83X06C33HNZS", verdict: "mismatch", evidenceSource: "pane_process", reason: "process_identity_mismatch",
  evidence: { registeredPane: "t1", observedPid: 4242, observedCommand: "bash", matchedLayer: null }, sessionName: "work-worker@rig-beta", observedAt: "2026-11-21T02:38:29.376Z" };
describe("a running seat with a mismatched pane reads ◐ needs you, not a blocked launch (workspaces-k3qe)", () => {
  const running = (stored: string) => node({ sessionStatus: "running", lifecycleState: "attention_required", startupStatus: "attention_required",
    storedStartupStatus: stored, identityVerdict: MISMATCH, terminalActive: true });

  it("its launch completed (stored ready): the table and the graph read ◐, and the detail says needs you with no LAUNCH section", async () => {
    const seat = running("ready");
    const table = await screen([seat], "table");
    expect(tableMark(table), table.join("\n")).toBe("◐");
    expect(table.find((l) => /\bworker\b/.test(l.split("┃").at(-1) ?? "")) ?? "").toContain("needs you");
    const graph = await screen([seat], "graph");
    expect(card(graph), graph.join("\n")).toBe("◐");
    const detail = (await screen([seat], "detail")).join("\n");
    expect(detail).toContain("agent work.worker · ◐ needs you");
    expect(detail).not.toContain("LAUNCH");
    // the queue depth line counts blocked WORK ("0 blocked"), a queue word; no other line may call the seat blocked
    expect(detail.split("\n").filter((l) => /\bblocked\b/.test(l) && !/\bdepth:/.test(l))).toEqual([]);
  });

  it("a running seat whose pane is gone while its session is not confirmed missing (pane_pid_gone): ◐ in the table and the graph", async () => {
    const seat = node({ sessionStatus: "running", lifecycleState: "attention_required", startupStatus: "attention_required", storedStartupStatus: "ready",
      identityVerdict: { ...MISMATCH, verdict: "pane_missing", evidenceSource: "tmux_session", reason: "pane_pid_gone" }, terminalActive: true });
    expect(tableMark(await screen([seat], "table"))).toBe("◐");
    expect(card(await screen([seat], "graph"))).toBe("◐");
  });

  it("control: its launch did not complete (stored attention_required): ✕ blocked in the table, the graph and the detail", async () => {
    const seat = running("attention_required");
    const table = await screen([seat], "table");
    expect(tableMark(table), table.join("\n")).toBe("✕");
    expect(card(await screen([seat], "graph"))).toBe("✕");
    const detail = (await screen([seat], "detail")).join("\n");
    expect(detail).toContain("agent work.worker · ✕ blocked");
    expect(detail).toContain("LAUNCH · blocked");
  });
});

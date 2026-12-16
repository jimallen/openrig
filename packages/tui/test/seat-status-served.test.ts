// workspaces-0yz3 (b): the rig table renders the status the daemon SERVES (node.seatStatus, domain/seat-status.ts) and does not rebuild it. Each row
// here puts a node through the real hydrate path and the real renderer. The nodes carry raw fields that would give a different answer if the TUI
// still read them, so a row passes only when the served word wins. An absent status is a named state, "status_unread", never a guess.
import { describe, expect, it } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { hydrateSnapshot, STATUS_UNREAD } from "../src/hydrate.js";
import { createViewState } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import type { ViewState } from "../src/types.js";

const RIG = "served-rig";
const seat = (logicalId: string, over: Record<string, unknown>) => ({
  logicalId, podNamespace: logicalId.split(".")[0], nodeKind: "agent", runtime: "codex", canonicalSessionName: `${logicalId.replace(".", "-")}@${RIG}`,
  resolvedSpecName: null, terminalActive: null, intentionallyStopped: false, identityVerdict: null, latestError: null, heldReason: null,
  sessionStatus: "running", lifecycleState: "running", startupStatus: "ready", ...over,
});
const served = (status: string) => ({ status, reason: `served ${status}`, decidedBy: "the daemon" });

function client(nodes: unknown[]): DaemonClient {
  const route = (u: URL): Response => {
    if (u.pathname === "/healthz") return Response.json({ selfHostId: "fixture" });
    if (u.pathname === "/api/rigs/summary") return Response.json([{ id: `${RIG}-id`, name: RIG, lifecycleState: "stopped" }]);
    if (u.pathname === `/api/rigs/${RIG}-id/nodes`) return Response.json(nodes);
    // workspaces-egy6.6: the count is the daemon's own; the fixture serves what the daemon's predicate gives these ten seats (held 4, failed 2, blocked 1)
    if (u.pathname === "/api/ps") return Response.json([{ rigId: `${RIG}-id`, name: RIG, attentionCount: 1 }]);
    if (u.pathname === `/api/rigs/${RIG}-id/graph`) return Response.json({ nodes: [], edges: [] });
    if (u.pathname === `/api/rigs/${RIG}-id/status`) return Response.json({});
    if (u.pathname === `/api/rigs/${RIG}-id/spec.json`) return Response.json({ version: "0.2", name: null, pods: [], edges: [] });
    if (u.pathname === "/api/queue/list" || u.pathname === "/api/queue/recent-transitions" || u.pathname === "/api/specs/library") return Response.json([]);
    if (u.pathname === "/api/queue/human-updates") return Response.json({ items: [], limit: 20, truncated: false });
    if (u.pathname === "/api/health") return Response.json({ schema: "openrig.health-list/v0alpha1", total: 0, limit: 200, records: [], truncated: false, evaluatedAt: null });
    throw Error(`Unexpected fixture route ${u.pathname}`);
  };
  const fetchImpl: typeof fetch = (input) => {
    try { return Promise.resolve(route(new URL(input instanceof Request ? input.url : input.toString()))); } catch (err) { return Promise.reject(err instanceof Error ? err : new Error(String(err))); }
  };
  return new DaemonClient({ baseUrl: "http://fixture", fetchImpl });
}

const host = { kind: "host", name: "fixture" } as const;
const rig = { kind: "rig", name: RIG } as const;
const pane = (l: string) => l.split("┃").at(-1) ?? "";

async function hydrated(nodes: unknown[], cols = 160) {
  const view: ViewState = { ...createViewState({ instanceId: "fixture" }).get(), section: "topology", viewTab: "table", drill: [host, rig], expanded: [] };
  const snap = await hydrateSnapshot(client(nodes), undefined, null, null, RIG, view);
  const lines = renderScreen({ ...createViewState({ instanceId: "fixture", getSnapshot: () => snap }).get(), ...view }, snap, { cols, rows: 80, nowMs: Date.parse("2031-03-04T16:06:00Z") }).lines;
  const agents = snap.hosts.flatMap((h) => h.rigs).flatMap((r) => r.pods.flatMap((p) => p.agents));
  return { agents, lines };
}

describe("the rig table renders the daemon's served status (workspaces-0yz3)", () => {
  // Every served name, each on a node whose RAW fields say something else (running, ready, idle): the served word must win.
  const NAMES = ["stopped", "held", "detached", "failed", "launch_blocked", "attention_required", "model_error", "needs_input", "active", "idle", "unknown"];
  it("each served status is the seat's status, whatever its raw fields say", async () => {
    const { agents } = await hydrated(NAMES.map((n) => seat(`dev.${n}`, { seatStatus: served(n), terminalActive: false })));
    expect(Object.fromEntries(agents.map((a) => [a.name.split(".")[1] ?? a.name, a.status]))).toEqual(Object.fromEntries(NAMES.map((n) => [n, n])));
  });

  it("not_running keeps the session's own word (the daemon says which)", async () => {
    const { agents } = await hydrated([seat("dev.gone", { seatStatus: served("not_running"), sessionStatus: "exited" }), seat("dev.nostat", { seatStatus: served("not_running"), sessionStatus: undefined })]);
    expect(Object.fromEntries(agents.map((a) => [a.name.split(".")[1] ?? a.name, a.status]))).toEqual({ gone: "exited", nostat: "unknown" });
  });

  it("no served status is the named state status_unread, never a status rebuilt from raw fields", async () => {
    // Raw fields that the old ladder read as failed, held and needs-input: none of them is consulted.
    const { agents } = await hydrated([
      seat("dev.nostatus", { startupStatus: "failed" }),
      seat("dev.heldraw", { heldReason: "waiting", sessionStatus: "exited" }),
      seat("dev.blank", { seatStatus: { status: "", reason: "", decidedBy: "x" } }),
      seat("dev.null", { seatStatus: null }),
      seat("dev.nonstring", { seatStatus: { status: 7 } }),
    ]);
    expect(agents.map((a) => a.status)).toEqual([STATUS_UNREAD, STATUS_UNREAD, STATUS_UNREAD, STATUS_UNREAD, STATUS_UNREAD]);
  });

  it("a launch the daemon says is blocked cannot be re-run from the table", async () => {
    const { agents } = await hydrated([seat("dev.lb", { seatStatus: served("launch_blocked"), lifecycleState: "detached", sessionStatus: "exited" }), seat("dev.ok", { seatStatus: served("idle"), lifecycleState: "detached", sessionStatus: "exited" })]);
    expect(agents.map((a) => [a.status, a.canRun])).toEqual([["launch_blocked", false], ["idle", true]]);
  });

  it("the table names a model-error seat and an unread status in words, with a mark", async () => {
    const { lines } = await hydrated([seat("dev.loop", { seatStatus: served("model_error") }), seat("dev.unread", {})]);
    const text = lines.map(pane).join("\n");
    expect(text).toMatch(/◐ loop\b.*\berrors\b/);
    expect(text).toMatch(/\? unread\b.*\bunread\b/);
    expect(text).not.toMatch(/status_unread|model_error/);
  });
});

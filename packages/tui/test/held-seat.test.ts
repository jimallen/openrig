// workspaces-0xml (found in workspaces-fmfe): a held seat (not running; the latest node.held event gives its reason, e.g.
// "waiting for operator") read "? unknown" in the rig table while the graph drew it ◐. The node route serves heldReason, but
// hydrate's toAgentRow never read it, and the seat's session status (exited) matched no branch. CoS ruling: the word is
// "held", with the graph's ◐. The node records are shaped as an in-memory daemon served them (fmfe held probe): session
// exited, lifecycle detached, startup ready, heldReason set; they go through the TUI's real hydrate path.
import { describe, expect, it } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { hydrateSnapshot } from "../src/hydrate.js";
import { createViewState } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import { stripAnsi } from "../src/theme.js";
import { statusGlyph } from "../src/topology/glyphs.js";
import type { GraphNodeData } from "../src/topology/graph-types.js";
import type { ViewState } from "../src/types.js";
import { served, servedNodes } from "./helpers/served-seat-status.js";

const RIG = "hold-rig";
const REASON = "waiting for operator";
const seat = (logicalId: string, served: Record<string, unknown>) => ({
  logicalId, podNamespace: logicalId.split(".")[0], nodeKind: "agent", runtime: "codex", canonicalSessionName: `${logicalId.replace(".", "-")}@${RIG}`,
  resolvedSpecName: null, terminalActive: null, intentionallyStopped: false, identityVerdict: null, latestError: null, heldReason: null,
  sessionStatus: "exited", lifecycleState: "detached", startupStatus: "ready", ...served,
});
const MISSING = { verdict: "pane_missing", reason: "session_missing" };
// name → served record, and the mark and word the rig table must show for it
const SEATS: [string, Record<string, unknown>, string, string][] = [
  ["dev.hold", { heldReason: REASON }, "◐", "held"],
  // held wins over a session the daemon found missing: held seats' sessions are usually gone
  ["dev.holdgone", { heldReason: REASON, sessionStatus: "detached", identityVerdict: MISSING }, "◐", "held"],
  // controls: the graph's ✕ wins over held (a launch that failed or did not complete), so the table's does too
  ["dev.holdfail", { heldReason: REASON, startupStatus: "failed" }, "✕", "failed"],
  // a launch that did not complete is the RECORDED attention_required (workspaces-k3qe, seat-launch.ts launchDidNotComplete)
  ["dev.holdblock", { heldReason: REASON, startupStatus: "attention_required", storedStartupStatus: "attention_required", lifecycleState: "attention_required" }, "✕", "blocked"],
  // served attention_required by the daemon's identity down-rank, recorded ready: not a blocked launch, so the hold shows (the
  // graph reads the same predicate)
  ["dev.holddown", { heldReason: REASON, startupStatus: "attention_required", storedStartupStatus: "ready", lifecycleState: "attention_required" }, "◐", "held"],
  // workspaces-6lsc (CoS ruling 2026-11-26): "failed" and "stopped" are not session values (daemon session-status.ts), so the exclusions
  // workspaces-m1gh pinned here never fired on a real seat; a held seat is held whatever its session word. A real failed launch and a real
  // stop on purpose keep theirs: dev.holdfail and dev.holdstop.
  ["dev.holdsfail", { heldReason: REASON, sessionStatus: "failed" }, "◐", "held"],
  ["dev.holdsstop", { heldReason: REASON, sessionStatus: "stopped" }, "◐", "held"],
  // a seat stopped on purpose stays stopped
  ["dev.holdstop", { heldReason: REASON, intentionallyStopped: true }, "○", "stopped"],
  // no reason: a missing session reads detached, as before
  ["dev.gone", { sessionStatus: "detached", identityVerdict: MISSING }, "○", "detached"],
  // a blank reason is still a hold, as the graph reads it (heldReason != null)
  ["dev.blank", { heldReason: "  " }, "◐", "held"],
];
const NODES = SEATS.map(([id, served]) => seat(id, served));

function client(): DaemonClient {
  const route = (u: URL): Response => {
    if (u.pathname === "/healthz") return Response.json({ selfHostId: "fixture" });
    if (u.pathname === "/api/rigs/summary") return Response.json([{ id: `${RIG}-id`, name: RIG, lifecycleState: "stopped" }]);
    if (u.pathname === `/api/rigs/${RIG}-id/nodes`) return Response.json(servedNodes(NODES));
    // workspaces-egy6.6: the count is the daemon's own; the fixture serves what the daemon's predicate gives these ten seats (held 4, failed 2, blocked 1)
    if (u.pathname === "/api/ps") return Response.json([{ rigId: `${RIG}-id`, name: RIG, attentionCount: 7 }]);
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
/** Hydrate and render as main.ts does for a view: the whole view state, the rig named by its drill. */
async function viewed(drill: ViewState["drill"], cols = 160, expanded: string[] = []) {
  const view: ViewState = { ...createViewState({ instanceId: "fixture" }).get(), section: "topology", viewTab: "table", drill, expanded };
  const snap = await hydrateSnapshot(client(), undefined, null, null, drill.find((p) => p.kind === "rig")?.name ?? null, view);
  const lines = renderScreen({ ...createViewState({ instanceId: "fixture", getSnapshot: () => snap }).get(), ...view }, snap, { cols, rows: 80, nowMs: Date.parse("2031-03-04T16:06:00Z") }).lines.map(stripAnsi);
  return { snap, lines };
}
const host = { kind: "host", name: "fixture" } as const;
const rig = { kind: "rig", name: RIG } as const;
const pane = (l: string) => l.split("┃").at(-1) ?? "";
const short = (id: string) => {
  const part = id.split(".")[1];
  if (part === undefined) throw new Error(`Expected dotted seat id: ${id}`);
  return part;
};

describe("a held seat reads held, with the graph's ◐ (workspaces-0xml)", () => {
  it("the rig table: a held seat reads ◐ held; a failed or blocked launch, a stop on purpose and a missing session keep theirs", async () => {
    const { lines } = await viewed([host, rig]);
    const cell = (name: string) => lines.map(pane).map((l) => new RegExp(`([✕◐○?·●⚑]) ${name}\\b.*?\\b(held|failed|blocked|stopped|detached|unknown|needs you)\\b`).exec(l)).find(Boolean);
    expect(SEATS.map(([id]) => { const m = cell(short(id)); return m?.slice(1, 3).join(" "); }), lines.join("\n"))
      .toEqual(SEATS.map(([, , mark, word]) => `${mark} ${word}`));
  });

  it("the table and the graph agree on each seat's mark (statusGlyph over the same served record)", async () => {
    const { snap } = await viewed([host, rig]);
    const rows = snap.hosts.flatMap((h) => h.rigs).flatMap((r) => r.pods.flatMap((p) => p.agents));
    expect(rows.length, "positive control: every seat hydrated").toBe(SEATS.length);
    // one seat is not in this agreement: a seat stopped on purpose (the graph has no intentionallyStopped and draws it ◐ from its
    // reason). A stopped session is in it since workspaces-m1gh: ○ on both.
    for (const node of NODES.filter((n) => n.intentionallyStopped !== true)) {
      const data: GraphNodeData = { logicalId: node.logicalId, runtime: node.runtime, model: null, status: node.sessionStatus, nodeKind: "agent",
        startupStatus: node.startupStatus as GraphNodeData["startupStatus"], contextUsedPercentage: null, heldReason: node.heldReason,
        ...("storedStartupStatus" in node ? { storedStartupStatus: node.storedStartupStatus as GraphNodeData["storedStartupStatus"] } : {}) };
      const graph = statusGlyph({ ...data, seatStatus: served(node).seatStatus as GraphNodeData["seatStatus"] }).glyph;
      const seat = SEATS.find(([id]) => id === node.logicalId);
      if (!seat) throw new Error(`Expected seat entry for ${node.logicalId}`);
      const table = seat[2];
      // the graph has no "?" (its honest-unknown is ○)
      expect(graph, node.logicalId).toBe(table === "?" ? "○" : table);
    }
  });

  it("the Explorer marks a held seat ◐", async () => {
    // the pod open in the Explorer (drilling a pod expands it: its key in state.expanded)
    const { lines } = await viewed([host, rig, { kind: "pod", name: "dev" }], 160, [`pod:fixture/${RIG}/dev`]);
    // the Explorer column only (left of the divider): the table beside it draws the same mark
    const explorer = lines.map((l) => l.split("┃")[0] ?? "");
    // a seat row (┣━/┗━), named within its pod (hold, not dev.hold); the rig row hold-rig must not match
    const mark = (name: string) => explorer.map((l) => new RegExp(`━ ([✕◐○●·?]) ${name}(?![\\w-])`).exec(l)?.[1]).find(Boolean);
    expect(["hold", "holdgone", "holdfail", "gone"].map(mark), explorer.join("\n")).toEqual(["◐", "◐", "✕", "○"]);
  });

  it("the seat detail: the header reads ◐ held, and NEEDS YOU names why the daemon holds it", async () => {
    const text = (await viewed([host, rig, { kind: "agent", name: "dev.hold" }])).lines.join("\n");
    expect(text).toMatch(/agent dev\.hold · ◐ held/);
    // verify-screen3: the section's count says there is one thing to answer, and the hold is that thing
    expect(text).toMatch(/NEEDS YOU · 1\b[^\n]*\n[^\n]*held:?\s+waiting for operator/);
    expect(text).not.toMatch(/NEEDS YOU · 0/);
    const control = (await viewed([host, rig, { kind: "agent", name: "dev.gone" }])).lines.join("\n");
    expect(control, "control: a seat with no reason names no hold").not.toMatch(/waiting for operator/);
  });

  it("the rig table reads the daemon's count of the seats that need attention, held among them", async () => {
    const { lines } = await viewed([host, rig]);
    // held 4, failed 2, blocked 1 need a person; stopped and detached do not (no seat is unknown, so no unknown count shows)
    expect(lines.join("\n")).toMatch(/10 seats · 0 working · 7 need attention · 0 open rows/);
    const hostLines = (await viewed([host])).lines.join("\n");
    expect(hostLines).toMatch(/10 seats · 0 working · 7 need attention · /);
  });
});

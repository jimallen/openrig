// workspaces-ztzw: every TUI listing of Mission Control actions and queue transitions renders relay:v1 as
// relayed and unverified while leaving local rows (transport:v1, seat-credential:v1, null, absent) unchanged.
import { describe, expect, it } from "vitest";
import { demoSnapshot } from "../src/demo-data.js";
import { parseCommand } from "../src/grammar.js";
import { renderScreen } from "../src/render.js";
import { createViewState } from "../src/state.js";
import type { FleetSnapshot, RecentTransitionSnap, SliceDetailSnap } from "../src/types.js";

function sliceSnapshot(detail: SliceDetailSnap): FleetSnapshot {
  const base = demoSnapshot();
  const scopeTemplate = base.scopes?.[0]?.slices[0];
  if (!scopeTemplate) throw new Error("Expected scope slice template");
  const slice = {
    ...scopeTemplate,
    id: "OPR.0.5.9.1",
    dirName: detail.name,
    displayName: "Provenance slice",
    status: "active",
    rawStatus: "building",
    proof: { paired: 1, total: 2 },
  };
  return {
    ...base,
    stream: [],
    scopes: [{ mission: "release-0.5.9", slices: [slice] }],
    executionMission: "release-0.5.9",
    execution: {
      view: "execution",
      mission: "release-0.5.9",
      derived_at: "2026-12-06T10:05:00.000Z",
      sources: {
        git: { basis: "no reachable repo context" },
        build_info: { commit: "6513ab70c" },
      },
      q1_lanes: [],
      q2_sequencing: [{
        slice_id: "OPR.0.5.9.1",
        dir: detail.name,
        depends_on: [],
        blocked_on_rows: [],
        next_up: false,
        source: { spec_path: `/work/${detail.name}/SPEC.md`, arrangement_path: "/work/mission.yaml" },
      }],
      q3_care: [{ slice_id: "OPR.0.5.9.1", build_wave: "production-system" }],
      q4_ladder: [{
        slice_id: "OPR.0.5.9.1",
        dir: detail.name,
        locked: { value: true, basis: "plan lock" },
        built: { candidate_sha: "INDETERMINATE", basis: "no candidate row" },
        reviewed: { value: "INDETERMINATE", basis: "no reachable repo context" },
        folded: { value: "INDETERMINATE", basis: "no reachable repo context" },
        adopted: { value: false, basis: "daemon differs" },
      }],
      q5_park: [],
    },
    sliceDetail: detail,
    sliceDetailName: detail.name,
    hydratedAt: "2026-12-06T10:05:01.000Z",
  };
}

function renderSlice(detail: SliceDetailSnap): string {
  const snap = sliceSnapshot(detail);
  const view = createViewState({ instanceId: "ztzw", getSnapshot: () => snap });
  view.dispatch({ type: "jump", section: "scopes" });
  view.dispatch({ type: "scopes-mission-open", mission: "release-0.5.9" });
  view.dispatch({ type: "scopes-open", mission: "release-0.5.9", slice: detail.name });
  const screen = renderScreen(view.get(), snap, { cols: 160, rows: 160 });
  return screen.lines.map((line) => line.slice(screen.explorerWidth + 1)).join("\n").replace(/\s+/g, " ");
}

function renderRecent(rows: RecentTransitionSnap[], openId?: number): string {
  const snap = demoSnapshot();
  snap.stream = [];
  snap.recentTransitionsScope = { kind: "instance" };
  snap.recentTransitions = rows;
  const view = createViewState({ instanceId: "ztzw", getSnapshot: () => snap });
  const host = snap.hosts[0];
  if (!host) throw new Error("Expected first host");
  view.dispatch({ type: "drill", resource: "host", name: host.name });
  view.dispatch(parseCommand("tab recent"));
  if (openId !== undefined) view.dispatch({ type: "recent-open", transitionId: openId });
  const screen = renderScreen(view.get(), snap, { cols: 160, rows: 80 });
  return screen.lines.map((line) => line.slice(screen.explorerWidth + 1)).join("\n").replace(/\s+/g, " ");
}

describe("workspaces-ztzw: TUI provenance rendering across Slice Detail and RECENT", () => {
  it("Slice Detail RULING card marks a relay:v1 decision as relayed and unverified, and leaves local decisions unchanged", () => {
    const baseDetail = (identityProvenance?: string | null): SliceDetailSnap => ({
      name: "01-ztzw",
      status: "active",
      rawStatus: "building",
      qitemIds: ["q-1"],
      commitRefs: [],
      lastActivityAt: null,
      story: { events: [] },
      decisions: {
        rows: [{
          actionId: "act-1",
          ts: "2026-12-06T10:00:00.000Z",
          actor: identityProvenance === "relay:v1" ? "peer-op@peer-rig@sparky" : "local-op@rig-a",
          verb: "approve",
          qitemId: "q-1",
          reason: "ship it",
          ...(identityProvenance !== undefined ? { identityProvenance } : {}),
        }],
      },
    });

    const relayed = renderSlice(baseDetail("relay:v1"));
    expect(relayed).toContain("peer-op@peer-rig@sparky (relayed, unverified)");
    expect(relayed).toContain("provenance: relayed — asserted one hop away, not verified here");

    const plain = renderSlice(baseDetail(undefined));
    for (const localProv of ["transport:v1", "seat-credential:v1", null] as const) {
      const rendered = renderSlice(baseDetail(localProv));
      expect(rendered).toBe(plain);
      expect(rendered).toContain("local-op@rig-a");
      expect(rendered).not.toContain("relayed");
      expect(rendered).not.toContain("unverified");
      expect(rendered).not.toContain("provenance:");
    }
  });

  it("Slice Detail TOUCHED card marks a relay:v1 actor (including timestamp tie with provenance-less queue.created) and leaves local actors unchanged", () => {
    const detail: SliceDetailSnap = {
      name: "01-ztzw",
      status: "active",
      rawStatus: "building",
      qitemIds: ["q-1"],
      commitRefs: [],
      lastActivityAt: null,
      story: {
        events: [
          { ts: "2026-12-06T10:00:00.000Z", phase: null, kind: "transition.in-progress", actorSession: "local-op@rig-a", qitemId: "q-1", summary: "claimed", identityProvenance: "transport:v1" },
          { ts: "2026-12-06T10:01:00.000Z", phase: null, kind: "transition.pending", actorSession: "peer-op@peer-rig@sparky", qitemId: "q-1", summary: "handoff", identityProvenance: "relay:v1" },
          // Same timestamp without provenance (as queue.created has): must not mask the relayed provenance.
          { ts: "2026-12-06T10:01:00.000Z", phase: null, kind: "queue.created", actorSession: "peer-op@peer-rig@sparky", qitemId: "q-1", summary: "created" },
        ],
      },
      decisions: { rows: [] },
    };

    const rendered = renderSlice(detail);
    expect(rendered).toContain("actor: peer-op@peer-rig@sparky (relayed, unverified)");
    expect(rendered).toContain("actor: local-op@rig-a");
    expect(rendered).not.toContain("local-op@rig-a (relayed");
  });

  it("RECENT list and Recent event detail mark relay:v1 as relayed and unverified, and leave local rows unchanged", () => {
    const relayedRow: RecentTransitionSnap = {
      transitionId: 901,
      qitemId: "q-relayed",
      ts: "2026-12-06T10:01:00.000Z",
      actorSession: "peer-op@peer-rig@sparky",
      change: "handed off to next@rig-a",
      summary: "Relayed handoff",
      rig: "rig-a",
      targetKind: "qitem",
      target: "q-relayed",
      identityProvenance: "relay:v1",
    };
    const localRow: RecentTransitionSnap = {
      transitionId: 902,
      qitemId: "q-local",
      ts: "2026-12-06T10:02:00.000Z",
      actorSession: "local-op@rig-a",
      change: "completed",
      summary: "Local completion",
      rig: "rig-a",
      targetKind: "qitem",
      target: "q-local",
      identityProvenance: "transport:v1",
    };
    const localRowAbsent: RecentTransitionSnap = {
      transitionId: 902,
      qitemId: "q-local",
      ts: "2026-12-06T10:02:00.000Z",
      actorSession: "local-op@rig-a",
      change: "completed",
      summary: "Local completion",
      rig: "rig-a",
      targetKind: "qitem",
      target: "q-local",
    };

    const list = renderRecent([relayedRow, localRow]);
    expect(list).toContain("peer-op@peer-rig@sparky (relayed, unverified) · handed off to next@rig-a");
    expect(list).toContain("local-op@rig-a · completed");
    expect(list).not.toContain("local-op@rig-a (relayed");

    const relayedDetail = renderRecent([relayedRow, localRow], 901);
    expect(relayedDetail).toContain("actor: peer-op@peer-rig@sparky (relayed, unverified)");
    expect(relayedDetail).toContain("provenance: relayed — asserted one hop away, not verified here");

    const localDetail = renderRecent([localRow], 902);
    const localAbsentDetail = renderRecent([localRowAbsent], 902);
    expect(localDetail).toBe(localAbsentDetail);
    expect(localDetail).not.toContain("relayed");
    expect(localDetail).not.toContain("unverified");
    expect(localDetail).not.toContain("provenance:");
  });
});

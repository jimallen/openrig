import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { hydrateSnapshot, readStreamTail } from "../src/hydrate.js";
import { renderScreen } from "../src/render.js";
import { createViewState } from "../src/state.js";
import { servedGraphData, servedNodes } from "./helpers/served-seat-status.js";

// Fixtures mirror the SERVED shapes traced firsthand at 5f3b5bd4 (Phase-2
// endpoint-shape survey): real field names, real enum values, real evidence
// strings — fixture realism is the point (a text-only stub would false-green).

const FIXTURES: Record<string, unknown> = {
  "/healthz": { ok: true, selfHostId: "mm2-openrig1" },
  "/api/health?limit=200": {
    schema: "openrig.health-list/v0alpha1",
    evaluatedAt: "2026-09-05T12:00:00.000Z",
    total: 1,
    limit: 200,
    truncated: false,
    records: [{
      schema: "openrig.health/v0alpha1",
      id: "health-context-dev-impl",
      detector: "context.pressure",
      category: "context",
      scope: { type: "seat", rigId: "01JRIG", seatId: "01JNODEIMPL" },
      severity: "warning",
      confidence: "high",
      status: "active",
      startedAt: "2026-09-05T11:50:00.000Z",
      lastObservedAt: "2026-09-05T11:59:00.000Z",
      window: { source: "context-usage", startedAt: "2026-09-04T12:00:00.000Z", endedAt: "2026-09-05T12:00:00.000Z", limit: 3, retentionSeconds: 86400 },
      freshness: { state: "fresh", evaluatedAt: "2026-09-05T12:00:00.000Z", newestSourceAt: "2026-09-05T11:59:00.000Z", maxAgeSeconds: 600, ageSeconds: 60 },
      summary: "Seat context utilization reached 96%.",
      evidence: [{ type: "context-usage", sourceOrder: 0, observedAt: "2026-09-05T11:59:00.000Z", nodeId: "01JNODEIMPL", sessionId: "session-1", usedPercentage: 96, available: true, fresh: true }],
      threshold: "fresh context utilization >= 95% (critical at >= 99%)",
      explanation: "The latest sample reports 96% utilization.",
      suggestedInspection: "Inspect the seat's context source, recency, and continuity state.",
      indeterminateReason: null,
    }],
  },
  "/api/rigs/summary": [
    { id: "01JRIG", name: "myrig", nodeCount: 4, hasServices: false, latestSnapshotAt: null, latestSnapshotId: null, archivedAt: null, lifecycleState: "running" },
    { id: "01JDOWN", name: "downrig", nodeCount: 2, hasServices: false, latestSnapshotAt: null, latestSnapshotId: null, archivedAt: null, lifecycleState: "recoverable" },
  ],
  "/api/rigs/01JDOWN/nodes": [],
  "/api/ps": [{ rigId: "01JRIG", name: "myrig", attentionCount: 0 }, { rigId: "01JDOWN", name: "downrig", attentionCount: 0 }],
  "/api/rigs/01JDOWN/spec.json": { schemaVersion: 1, name: "downrig", version: "0.1.0", nodes: [], edges: [] },
  "/api/rigs/01JDOWN/status": {
    rigId: "01JDOWN", rigName: "downrig", isKernel: false, status: "down", seatsTotal: 2, seatsRunning: 0,
    recoverable: true, perSeat: [], src: ["ps: 0/2 running · lifecycle=recoverable"],
  },
  "/api/specs/library/a1/review": {
    sourceState: "library_item", kind: "rig", name: "myrig", version: "0.2",
    format: "pod_aware",
    pods: [{
      id: "dev", label: "Development",
      members: [
        { id: "impl", agentRef: "local:../../../agents/development/implementer", runtime: "codex", profile: "default" },
        { id: "qa", agentRef: "qa-agent", runtime: "codex", profile: "default" },
      ],
      edges: [{ from: "impl", to: "qa", kind: "delegates_to" }],
    }],
    edges: [{ from: "dev.impl", to: "review.r1", kind: "collaborates_with" }],
    graph: { nodes: [], edges: [] }, raw: "name: myrig",
    libraryEntryId: "a1", sourcePath: "/s/rig.yaml",
  },
  "/api/specs/library/a2/review": {
    sourceState: "library_item", kind: "agent", name: "implementer", version: "0.1.0",
    description: "Implements locked slices",
    profiles: [{ name: "default" }],
    resources: { skills: [], guidance: ["guidance.md"], plugins: ["openrig-core"], subagents: ["reviewer"] },
    startup: { files: [{ path: "STARTUP.md", required: true }], actions: [] },
    raw: [
      "name: implementer",
      "defaults:",
      "  runtime: claude-code",
      "profiles:",
      "  default:",
      "    uses:",
      "      skills: [using-superpowers, tdd]",
    ].join("\n"),
  },
  // the daemon's parked diagnosis of the rig (workspaces-egy6.7): the impl seat is parked with one open obligation, the qa seat is indeterminate
  "/api/activity/parked?rig=myrig": {
    ok: true,
    rig: { parked: true, reason: "1 of 2 seats parked", scope: "rig", seats: [
      { seatNodeId: "01JNODEIMPL", sessionName: "dev-impl@myrig", parked: true, reason: "idle-at-prompt with 2 open obligation(s)", obligations: { openCount: 2, unhealthyHeldCount: 1 } },
      { seatNodeId: "01JNODEQA", sessionName: "dev-qa@myrig", parked: "indeterminate", reason: "activity unknown", obligations: { openCount: 0 } },
    ] },
  },
  "/api/activity/parked?rig=downrig": { ok: true, rig: { parked: false, reason: "no running seats", scope: "rig", seats: [] } },
  "/api/rigs/01JRIG/nodes": [
    {
      nodeId: "01JNODEIMPL", rigId: "01JRIG", rigName: "myrig", logicalId: "dev.impl", podId: "01JPOD", podNamespace: "dev",
      role: "implementer", canonicalSessionName: "dev-impl@myrig", nodeKind: "agent", runtime: "claude-code",
      sessionStatus: "running", startupStatus: "ready", restoreOutcome: "resumed", oriented: "verified",
      terminalActive: false, lastActivityAt: "2026-08-02T09:15:00.000Z",
      lifecycleState: "running", occupantLifecycle: "active", continuityOutcome: null, handoverResult: null,
      previousOccupant: null, handoverAt: null, tmuxAttachCommand: null, resumeCommand: null,
      recoveryGuidance: null, latestError: null, model: null, agentRef: "implementer", profile: "default",
      resolvedSpecName: "implementer", resolvedSpecVersion: "0.1.0", resolvedSpecHash: "ab12", cwd: "/repo",
      restorePolicy: "resume_if_possible", resumeType: "native", resumeToken: "sess-abc", startupCompletedAt: null,
      contextUsage: { availability: "known", reason: null, source: "claude_statusline_json", usedPercentage: 42.5, remainingPercentage: 57.5, contextWindowSize: 200000, totalInputTokens: 120345, totalOutputTokens: 8422, currentUsage: null, transcriptPath: null, sessionId: null, sessionName: null, sampledAt: null, fresh: true },
      hasAssignedWork: true, pendingWorkCount: 2,
    },
    {
      nodeId: "01JNODEQA", rigId: "01JRIG", rigName: "myrig", logicalId: "dev.qa", podId: "01JPOD", podNamespace: "dev",
      role: "qa", canonicalSessionName: "dev-qa@myrig", nodeKind: "agent", runtime: "codex",
      sessionStatus: null, startupStatus: null, restoreOutcome: "n-a", oriented: "n-a",
      terminalActive: null, lastActivityAt: null,
      lifecycleState: "detached", occupantLifecycle: "unknown", continuityOutcome: null, handoverResult: null,
      previousOccupant: null, handoverAt: null, tmuxAttachCommand: null, resumeCommand: null,
      recoveryGuidance: null, latestError: null, model: null, agentRef: "qa", profile: "default",
      resolvedSpecName: "qa-agent", resolvedSpecVersion: null, resolvedSpecHash: null, cwd: null,
      restorePolicy: null, resumeType: null, resumeToken: null, startupCompletedAt: null,
      contextUsage: { availability: "unknown", reason: "missing_sidecar", source: null, usedPercentage: null, remainingPercentage: null, contextWindowSize: null, totalInputTokens: null, totalOutputTokens: null, currentUsage: null, transcriptPath: null, sessionId: null, sessionName: null, sampledAt: null, fresh: false },
      hasAssignedWork: false, pendingWorkCount: 0,
    },
    { rigId: "01JRIG", rigName: "myrig", logicalId: "svc.db", podId: null, podNamespace: null, role: null, canonicalSessionName: null, nodeKind: "infrastructure", runtime: null, sessionStatus: null, startupStatus: null, restoreOutcome: "n-a", oriented: "n-a", lifecycleState: "running", occupantLifecycle: "unknown", continuityOutcome: null, handoverResult: null, previousOccupant: null, handoverAt: null, tmuxAttachCommand: null, resumeCommand: null, recoveryGuidance: null, latestError: null, model: null, agentRef: null, profile: null, resolvedSpecName: null, resolvedSpecVersion: null, resolvedSpecHash: null, cwd: null, restorePolicy: null, resumeType: null, resumeToken: null, startupCompletedAt: null },
  ],
  // slice-17: the topology view consumes the DECLARED graph read — the
  // closed route enumeration gains the row; assertions below are unchanged
  "/api/rigs/01JRIG/graph": { nodes: [], edges: [] },
  "/api/rigs/01JDOWN/graph": { nodes: [], edges: [] },
  "/api/rigs/01JRIG/spec.json": {
    version: "0.2", name: "myrig",
    pods: [{ id: "dev", label: "Development", members: [{ id: "impl", agentRef: "local:../../../agents/development/implementer", profile: "default", runtime: "claude-code", cwd: "/repo" }, { id: "qa", agentRef: "qa-agent", profile: "default", runtime: "codex", cwd: "/repo" }], edges: [] }],
    edges: [],
  },
  "/api/specs/library": [
    { id: "a1", kind: "rig", name: "myrig", version: "0.2", sourceType: "user_file", sourcePath: "/s/rig.yaml", relativePath: "rig.yaml", updatedAt: "2026-08-01T00:00:00.000Z" },
    { id: "a2", kind: "agent", name: "implementer", version: "0.1.0", sourceType: "builtin", sourcePath: "/s/implementer.yaml", relativePath: "agents/implementer.yaml", updatedAt: "2026-08-01T00:00:00.000Z" },
    { id: "a3", kind: "workflow", name: "conveyor", version: "0.3.0", sourceType: "user_file", sourcePath: "/s/conveyor.yaml", relativePath: "workflows/conveyor.yaml", updatedAt: "2026-08-01T00:00:00.000Z", isBuiltIn: false, rolesCount: 4, stepsCount: 9, status: "valid", errorMessage: null },
  ],
  "/api/review/fleet": {
    scope: "rig",
    needsYou: {
      items: [
        { source: "agent", identity: "qitem-2026080201", summary: "approve slice 11 proof", leg: "human-routed", where: "human@kernel", ageIso: "2026-08-02T08:40:00.000Z", priority: "high", tier: "human-gate", evidenceRef: "proof/qa.md", unblocks: null, qitemId: "qitem-2026080201", destinationSession: "human@kernel", derived: null, hostId: "local" },
        { source: "agent", identity: "qitem-remote", summary: "remote founder gate", leg: "human-routed", where: "human@kernel", ageIso: "2026-08-02T08:41:00.000Z", priority: "high", tier: "human-gate", evidenceRef: null, unblocks: null, qitemId: "qitem-remote", destinationSession: "human@kernel", derived: null, hostId: "mm2-host" },
        { source: "derived", identity: "dev-impl@myrig|stuck|2026-08-02T08:43:00.000Z", summary: "impl looks stuck", leg: "stuck", where: "rig", ageIso: null, priority: null, tier: null, evidenceRef: null, unblocks: null, qitemId: null, destinationSession: null, derived: { kind: "stuck", evidence: "idle 47m >= 30m default · holds 2", threshold: "idle-with-work >= 30m" }, hostId: "local" },
        { source: "derived", identity: "dev-qa@myrig|too-long-in-state|2026-08-02T05:00:00.000Z", summary: "qa has not transitioned in 180m", leg: "stuck", where: "rig", ageIso: null, priority: null, tier: null, evidenceRef: null, unblocks: null, qitemId: null, destinationSession: null, derived: { kind: "stuck", evidence: "no transition for 180m >= 120m default · holds 2", threshold: "too-long-in-state >= 120m" }, hostId: "local" },
      ],
      provenance: "computed from queue+ps (rig scope) · window: today at 2026-08-02T09:30:00.000Z",
    },
    agents: { scope: "rig", rows: [], provenance: "computed", coordinationHealth: null },
    settled: [], settledProvenance: "computed", composedAt: "2026-08-02T09:30:00.000Z",
    hosts: [{ hostId: "local", status: { hostId: "local", status: "ok" } }, { hostId: "mm2-host", status: { hostId: "mm2-host", status: "ok" } }],
  },
  "/api/stream/list?limit=5&direction=latest": [
    { streamItemId: "si-1", tsEmitted: "2026-08-02T10:00:00.000Z", streamSortKey: "k1", sourceSession: "dev-guard@myrig", body: "gate cleared: slice-11", format: "text", hintType: null, hintUrgency: null, hintDestination: null, hintTags: null, interrupt: false, archivedAt: null },
  ],
  "/api/queue/attention-aggregate": {
    items: [],
    hosts: [
      { hostId: "local", status: "ok" },
      { hostId: "mm2-host", status: "unreachable", error: "read timed out after 5000ms", failedStep: "remote-daemon-unreachable" },
    ],
  },
  // PULSE exception joins (increment 2) — default empty; per-test responses override
  "/api/queue/list?attention=1": [],

  "/api/scopes?detail=1": { missions: [] },
  "/api/views/execution": { rowCount: 1, rows: [{ view: "execution", mission: "release-0.5.8", q1_lanes: [], q2_sequencing: [], q4_ladder: [], q5_park: [], sources: {} }] },
  "/api/queue/list?state=blocked": [],
  // PULSE ◌ PARKED WITH BATON source (increment 2b) — in-progress qitems
  "/api/queue/list?state=in-progress": [],
  // PULSE ○ UP NEXT + ✓ JUST FINISHED lane sources (increment 3) — same /list route
  "/api/queue/list?state=pending&limit=50": [],
  "/api/queue/list?state=done,handed-off&limit=20": [],
  "/api/queue/recent-transitions?scope=rig&rig=myrig&limit=20": [],
};

function fixtureClient(overrides: Record<string, { status: number; body?: unknown } | undefined> = {}, responses: Record<string, unknown> = {}): DaemonClient {
  const fetchImpl = ((url: unknown) => {
    const route = String(url).replace("http://x", "");
    const failure = overrides[route];
    if (failure) return Promise.resolve({ ok: false, status: failure.status, json: () => Promise.resolve(failure.body ?? {}) } as Response);
    if (route in responses) return Promise.resolve({ ok: true, json: () => Promise.resolve(servedNodes(responses[route])) } as Response);
    if (!(route in FIXTURES)) return Promise.reject(new Error(`unexpected route in test: ${route}`));
    return Promise.resolve({ ok: true, json: () => Promise.resolve(servedNodes(FIXTURES[route])) } as Response);
  }) as typeof fetch;
  return new DaemonClient({ baseUrl: "http://x", fetchImpl });
}

function must<T>(v: T | null | undefined, label = "value"): T {
  if (v == null) throw new Error(`expected ${label}`);
  return v;
}

function firstBaseNode(): Record<string, unknown> {
  const nodes = FIXTURES["/api/rigs/01JRIG/nodes"];
  if (!Array.isArray(nodes) || nodes.length === 0) throw new Error("expected base node fixture");
  const first: unknown = nodes[0];
  if (typeof first !== "object" || first === null) throw new Error("expected base node object");
  return Object.fromEntries(Object.entries(first));
}

function firstPodAgents(snap: Awaited<ReturnType<typeof hydrateSnapshot>>) {
  return must(must(must(snap.hosts[0], "host").rigs[0], "rig").pods[0], "pod").agents;
}

function expectIncompleteNeedsTruth(snap: Awaited<ReturnType<typeof hydrateSnapshot>>): void {
  const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
  view.dispatch({ type: "jump", section: "needs" });
  const text = renderScreen(view.get(), snap, { cols: 140, rows: 34 }).lines.join("\n");
  // A legacy fleet read cannot stand in for the dedicated Attention authority.
  expect(text).toContain("Unavailable: Feed sources have not answered.");
  expect(text).not.toContain("(read pending)");
  expect(text).not.toContain("no fleet attention items right now");
}

describe("snapshot hydration over the §4.A reads (Phase 2)", () => {
  it("hydrates the execution projection through the existing generic view route", async () => {
    const snap = await hydrateSnapshot(fixtureClient());
    expect(snap.execution).toMatchObject({ view: "execution", mission: "release-0.5.8" });
  });
  it("hydrates the bounded canonical health projection and stable node join", async () => {
    const snap = await hydrateSnapshot(fixtureClient());
    expect(snap.health).toMatchObject({
      availability: "loaded",
      total: 1,
      truncated: false,
      records: [{ id: "health-context-dev-impl", scope: { seatId: "01JNODEIMPL" } }],
    });
    expect(snap.hosts[0]?.rigs[0]?.pods[0]?.agents[0]).toMatchObject({ nodeId: "01JNODEIMPL" });
  });
  it("leaves health unassessed when a focused view skips the projection read", async () => {
    const context = { section: "topology" as const, viewTab: "table" as const, drill: [] };
    const snap = await hydrateSnapshot(fixtureClient(), undefined, undefined, undefined, undefined, context);
    expect(snap.health).toBeUndefined();
  });
  it("hydrates the seat queue on the focused topology table so Q / WORK / NOW can fill", async () => {
    const row = (qitemId: string, state: string, destinationSession: string) => ({ qitemId, state, destinationSession, blockedOn: null, handedOffTo: null, tier: null, tags: ["slice:OPR.1.0.2.7"], summary: `work ${qitemId}`, body: "", claimedAt: null, tsUpdated: "2026-09-12T10:00:00.000Z" });
    const context = { section: "topology" as const, viewTab: "table" as const, drill: [{ kind: "rig" as const, name: "myrig" }] };
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/api/queue/list?state=in-progress": [row("qi1", "in-progress", "dev-a@rig")],
      "/api/queue/list?state=pending&limit=50": [row("qp1", "pending", "dev-a@rig")],
    }), undefined, undefined, undefined, undefined, context);
    expect(snap.inProgress.map((q) => q.qitemId)).toEqual(["qi1"]);
    expect(snap.pending.map((q) => q.qitemId)).toEqual(["qp1"]);
    expect(snap.recentlyFinished).toEqual([]);
  });
  it("marks health unavailable when the selected health view read fails", async () => {
    const context = { section: "topology" as const, viewTab: "health" as const, drill: [] };
    const snap = await hydrateSnapshot(fixtureClient({ "/api/health?limit=200": { status: 503 } }), undefined, undefined, undefined, undefined, context);
    expect(snap.health).toMatchObject({ availability: "unavailable", records: [] });
  });
  it("requests the currently selected mission rather than reusing the daemon default", async () => {
    const mission = "release-next";
    const route = `/api/views/execution?mission=${mission}`;
    const snap = await hydrateSnapshot(fixtureClient({}, {
      [route]: { rowCount: 1, rows: [{ view: "execution", mission, q1_lanes: [], q2_sequencing: [], q4_ladder: [], q5_park: [], sources: {} }] },
    }), undefined, mission);
    expect(snap.execution).toMatchObject({ view: "execution", mission });
    expect(snap.executionMission).toBe(mission);
  });
  it("qualifies slice detail by the selected mission", async () => {
    const detail = { name: "shared", missionId: "two", story: { events: [] }, decisions: { rows: [] } };
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/slices/shared?mission=two": detail }), undefined, "two", "shared");
    expect(snap.sliceDetail).toEqual(detail);
  });
  it("qualifies detail using the daemon default mission when none is selected", async () => {
    const detail = { name: "shared", missionId: "release-0.5.8", story: { events: [] }, decisions: { rows: [] } };
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/slices/shared?mission=release-0.5.8": detail }), undefined, undefined, "shared");
    expect(snap.sliceDetail).toEqual(detail);
  });
  it("hydrates the existing rich slice detail only for the selected slice directory", async () => {
    const slice = "11-production-tui-composed-system";
    const route = `/api/slices/${slice}?mission=release-0.5.9`;
    const detail = {
      name: slice,
      status: "active",
      rawStatus: "building",
      qitemIds: ["qitem-s11"],
      commitRefs: ["5f7bc3c2c"],
      lastActivityAt: "2026-09-03T22:20:25.862Z",
      story: { events: [] },
      decisions: { rows: [] },
    };
    const snap = await hydrateSnapshot(fixtureClient({}, { [route]: detail }), undefined, "release-0.5.9", slice);
    expect(snap.sliceDetail).toEqual(detail);
    expect(snap.sliceDetailName).toBe(slice);
  });
  // workspaces-pocg.9.16 (b): the daemon's named JSON error reaches the TUI's read error, so it says more than "500".
  it("a slice detail that fails with the daemon's named error reports the code in the read error, and serves no detail", async () => {
    const slice = "11-production-tui-composed-system";
    const body = { error: "slice_detail_failed", name: slice, message: "database disk image is malformed" };
    const snap = await hydrateSnapshot(fixtureClient({ [`/api/slices/${slice}?mission=release-0.5.9`]: { status: 500, body } }), undefined, "release-0.5.9", slice);
    expect(snap.sliceDetail).toBeNull();
    expect(snap.readErrors).toContain(`slice-detail(${slice}): daemon read failed: GET /api/slices/${slice}?mission=release-0.5.9 → 500 — slice_detail_failed`);
  });
  it("maps topology: pods grouped, agent rows VERBATIM from the maintained projection (PIN 2)", async () => {
    const snap = await hydrateSnapshot(fixtureClient());
    const local = snap.hosts.find((h) => h.id === "local");
    expect(local?.rigs[0]?.name).toBe("myrig");
    const dev = local?.rigs[0]?.pods.find((p) => p.name === "dev");
    expect(dev?.agents.map((a) => a.name)).toEqual(["dev.impl", "dev.qa"]);
    const impl = dev?.agents[0];
    expect(impl).toMatchObject({
      runtime: "claude-code", spec: "implementer", context: 43, tokens: "129k", status: "idle", canRun: false,
      contextWindowSize: 200000, totalInputTokens: 120345, totalOutputTokens: 8422,
      hasAssignedWork: true, pendingWorkCount: 2,
    });
    // honest-unknown: availability "unknown" → null cells; lifecycleState verbatim
    const qa = dev?.agents[1];
    expect(qa).toMatchObject({ context: null, tokens: null, status: "unknown", canRun: true });
    // infrastructure nodes are not agent rows
    expect(local?.rigs[0]?.pods.flatMap((p) => p.agents.map((a) => a.name))).not.toContain("svc.db");
  });

  it("keeps the two stuck legs DISTINCT — served evidence/threshold strings verbatim, no client threshold", async () => {
    const snap = await hydrateSnapshot(fixtureClient());
    const stuck = snap.needs.filter((n) => n.kind === "stuck");
    expect(stuck).toHaveLength(2);
    expect(stuck[0]).toMatchObject({ target: "dev-impl@myrig", hostId: "local" });
    expect(stuck[0]?.detail).toContain("idle 47m >= 30m default");
    expect(stuck[1]?.target).toBe("dev-qa@myrig");
    expect(stuck[1]?.detail).toContain("no transition for 180m >= 120m default");
  });

  it("composes host-down AND rig-down BESIDE the items, never into the item shape (PIN 3)", async () => {
    const snap = await hydrateSnapshot(fixtureClient());
    expect(snap.hostsDown).toEqual([
      { hostId: "mm2-host", status: "unreachable", error: "read timed out after 5000ms" },
      { hostId: "rig:downrig", status: "recoverable (down)", error: "0/2 seats running" },
    ]);
    expect(snap.needs.some((n) => n.target === "mm2-host" || n.target.includes("downrig"))).toBe(false);
    // and the unreachable host appears in topology with honest reachability
    expect(snap.hosts.find((h) => h.name === "mm2-host")?.reachable).toBe(false);
    // the non-running rig carries its served lifecycleState verbatim (QA blocker 3)
    expect(snap.hosts.find((h) => h.id === "local")?.rigs.find((r) => r.name === "downrig")?.lifecycleState).toBe("recoverable");
  });

  it("hydrates agent-spec structured detail from the LIVE /:id/review route (QA blocker 2)", async () => {
    const cache = new Map();
    const snap = await hydrateSnapshot(fixtureClient(), cache);
    const impl = snap.specs.find((s) => s.name === "implementer");
    expect(impl).toMatchObject({
      version: "0.1.0",
      sourcePath: "/s/implementer.yaml",
      description: "Implements locked slices",
      runtime: "claude-code",
      skills: ["using-superpowers", "tdd"],
      hasGuidance: true,
      startupFiles: [{ path: "STARTUP.md", required: true }],
      profiles: ["default"],
      resources: {
        skills: [],
        guidance: ["guidance.md"],
        plugins: ["openrig-core"],
        subagents: ["reviewer"],
      },
    });
    expect(cache.size).toBe(2); // rig + agent reviews memoized by id@updatedAt
  });

  it("hydrates the locked rig-spec structure and library provenance from the LIVE /:id/review route", async () => {
    const snap = await hydrateSnapshot(fixtureClient());
    expect(snap.specs.find((s) => s.name === "myrig")).toMatchObject({
      sourceState: "library_item",
      sourceType: "user_file",
      sourcePath: "/s/rig.yaml",
      relativePath: "rig.yaml",
      format: "pod_aware",
      pods: [{
        id: "dev",
        label: "Development",
        members: [
          { id: "impl", agentRef: "implementer", runtime: "codex", profile: "default" },
          { id: "qa", agentRef: "qa-agent", runtime: "codex", profile: "default" },
        ],
        edges: [{ from: "impl", to: "qa", kind: "delegates_to" }],
      }],
      edges: [{ from: "dev.impl", to: "review.r1", kind: "collaborates_with" }],
    });
  });

  it("maps the human-queue leg and marks it PROBED (proven-empty vs not-yet-known)", async () => {
    const snap = await hydrateSnapshot(fixtureClient());
    expect(snap.humanQueueProbed).toBe(true);
    expect(snap.needs.filter((item) => item.source === "agent")).toEqual([
      { source: "agent", kind: "human-routed", target: "human@kernel", detail: "approve slice 11 proof", hostId: "local", qitemId: "qitem-2026080201", evidenceRef: "proof/qa.md", unblocks: null },
      { source: "agent", kind: "human-routed", target: "human@kernel", detail: "remote founder gate", hostId: "mm2-host", qitemId: "qitem-remote", evidenceRef: null, unblocks: null },
    ]);
  });

  it("preserves the daemon's fleet-wide Needs priority order across agent and derived sources", async () => {
    const ordered = [
      { source: "derived", identity: "urgent@rig|stuck|1", summary: "urgent derived", leg: "stuck", where: "rig", priority: "urgent", derived: { kind: "stuck", evidence: "urgent evidence" }, hostId: "local" },
      { source: "agent", identity: "q-high", summary: "high human", leg: "human-routed", where: "human@kernel", priority: "high", destinationSession: "human@kernel", derived: null, hostId: "local" },
      { source: "derived", identity: "normal@rig|stuck|2", summary: "normal derived", leg: "stuck", where: "rig", priority: "normal", derived: { kind: "stuck", evidence: "normal evidence" }, hostId: "local" },
      { source: "agent", identity: "q-low", summary: "low human", leg: "human-routed", where: "human@kernel", priority: "low", destinationSession: "human@kernel", derived: null, hostId: "local" },
    ];
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/api/review/fleet": {
        needsYou: { items: ordered },
        hosts: [{ hostId: "local", status: { hostId: "local", status: "ok" } }],
      },
    }));

    expect(snap.needs.map((item) => [item.source, item.detail.split(" — ")[0]])).toEqual([
      ["derived", "urgent derived"],
      ["agent", "high human"],
      ["derived", "normal derived"],
      ["agent", "low human"],
    ]);
  });

  it("preserves legacy fleet priority data without substituting it for the Attention authority", async () => {
    const items = [
      { source: "agent", identity: "q-high", summary: "HIGH HUMAN APPROVAL", leg: "human-routed", where: "human@kernel", priority: "high", destinationSession: "human@kernel", derived: null, hostId: "local" },
      ...Array.from({ length: 30 }, (_, index) => ({
        source: "derived", identity: `normal-${String(index)}@rig|stuck|${String(index)}`, summary: `normal exception ${String(index)}`, leg: "stuck", where: "rig", priority: "normal",
        derived: { kind: "stuck", evidence: `normal evidence ${String(index)}` }, hostId: "local",
      })),
    ];
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/api/review/fleet": {
        needsYou: { items },
        hosts: [{ hostId: "local", status: { hostId: "local", status: "ok" } }],
      },
    }));
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "jump", section: "needs" });
    const screen = renderScreen(view.get(), snap, { cols: 140, rows: 34 });

    expect(snap.needs[0]?.detail).toContain("HIGH HUMAN APPROVAL");
    const text = screen.lines.join("\n");
    expect(text).toContain("Unavailable: Feed");
    expect(text).not.toContain("HIGH HUMAN APPROVAL");
    expect(text).not.toContain("normal exception 0");
  });

  it("marks fleet attention incomplete when any remote host is absent, never proven-empty", async () => {
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/api/review/fleet": {
        needsYou: { items: [] },
        hosts: [
          { hostId: "local", status: { hostId: "local", status: "ok" } },
          { hostId: "mm2-host", status: { hostId: "mm2-host", status: "unreachable" } },
        ],
      },
    }));
    expect(snap.humanQueueProbed).toBe(false);
    expect(snap.needs).toEqual([]);
    expectIncompleteNeedsTruth(snap);
  });

  it("treats a fleet registry error as named incomplete state, never proven-empty", async () => {
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/api/review/fleet": {
        needsYou: { items: [] },
        hosts: [{ hostId: "local", status: { hostId: "local", status: "ok" } }],
        registryError: "failed to parse hosts.yaml",
      },
    }));
    expect(snap.humanQueueProbed).toBe(false);
    expect(snap.readErrors).toContain("review-fleet registry: failed to parse hosts.yaml");
    expectIncompleteNeedsTruth(snap);
  });

  it("gives failed, attention, and needs-input truth precedence over terminal active/idle", async () => {
    const base = firstBaseNode();

    const nodes = [
      { ...base, logicalId: "dev.failed", startupStatus: "failed", lifecycleState: "attention_required", terminalActive: true },
      { ...base, logicalId: "dev.attention", startupStatus: "attention_required", lifecycleState: "attention_required", terminalActive: false },
      { ...base, logicalId: "dev.input", startupStatus: "ready", agentActivity: { state: "needs_input" }, terminalActive: true },
      { ...base, logicalId: "dev.active", startupStatus: "ready", agentActivity: { state: "running" }, terminalActive: true },
      { ...base, logicalId: "dev.mismatch", startupStatus: "ready", lifecycleState: "attention_required", agentActivity: { state: "running" }, terminalActive: true, identityVerdict: { verdict: "mismatch" } },
      { ...base, logicalId: "dev.missing", startupStatus: "ready", lifecycleState: "attention_required", agentActivity: { state: "running" }, terminalActive: true, identityVerdict: { verdict: "pane_missing" } },
    ];
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/rigs/01JRIG/nodes": nodes }));
    const statuses = Object.fromEntries(firstPodAgents(snap).map((agent) => [agent.name, agent.status]));
    expect(statuses).toEqual({
      "dev.failed": "failed",
      // workspaces-f4v: a launch that did not complete is launch_blocked (was attention_required).
      "dev.attention": "launch_blocked",
      "dev.input": "needs_input",
      "dev.active": "active",
      "dev.mismatch": "attention_required",
      "dev.missing": "attention_required",
    });
    const byName = Object.fromEntries(firstPodAgents(snap).map((agent) => [agent.name, agent]));
    expect(byName["dev.mismatch"]?.canRun).toBe(false);
    expect(byName["dev.missing"]?.canRun).toBe(false);
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "rig", name: "myrig" });
    const output = renderScreen(view.get(), snap, { cols: 140, rows: 34 });
    expect(output.lines.find((line) => /\bmismatch\s/.test(line))).not.toContain("run ▸");
    expect(output.lines.find((line) => /\bmissing\s/.test(line))).not.toContain("run ▸");
  });
  it("shows confirmed missing sessions as detached unless lifecycle still requires attention", async () => {
    const base = firstBaseNode();
    const nodes = [
      {
        ...base,
        logicalId: "dev.missing-session",
        sessionStatus: "detached",
        startupStatus: "failed",
        lifecycleState: "detached",
        terminalActive: false,
        identityVerdict: { verdict: "pane_missing", reason: "session_missing" },
      },
      {
        ...base,
        logicalId: "dev.missing-attention",
        sessionStatus: "detached",
        startupStatus: "attention_required",
        lifecycleState: "attention_required",
        terminalActive: false,
        identityVerdict: { verdict: "pane_missing", reason: "session_missing" },
      },
    ];
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/rigs/01JRIG/nodes": nodes }));
    const statuses = Object.fromEntries(firstPodAgents(snap).map((agent) => [agent.name, agent.status]));
    expect(statuses).toEqual({
      "dev.missing-session": "detached",
      // workspaces-f4v: its launch did not complete (startupStatus attention_required), so launch_blocked (was attention_required).
      "dev.missing-attention": "launch_blocked",
    });
  });

  it("joins Specs↔Topology over existing reads: rig agentRefs + agent usedByRigs", async () => {
    const snap = await hydrateSnapshot(fixtureClient());
    expect(snap.specs.find((s) => s.name === "myrig")?.agentRefs).toEqual(["implementer", "qa-agent"]);
    expect(snap.specs.find((s) => s.name === "implementer")?.usedByRigs).toEqual(["myrig"]);
    expect(snap.specs.find((s) => s.name === "conveyor")?.kind).toBe("workflow");
  });

  it("PULSE BLOCKED: resolves blockedOn (qitem id) to the blocker's OWNER via GET /:qitemId; human-park skipped; a miss degrades QUIETLY", async () => {
    const blockedList = [
      // agent-block: blockedOn is a qitem POINTER → resolves to the owner
      { qitemId: "b1", state: "blocked", destinationSession: "dev-a@rig", blockedOn: "qitem-blkA", handedOffTo: null, tier: null, tags: null, summary: "waiting", body: "", claimedAt: "2026-08-05T09:00:00.000Z", tsUpdated: "2026-08-05T09:00:00.000Z" },
      // human-park: blockedOn is a SESSION → NOT resolved (no lookup, belongs under NEEDS YOU)
      { qitemId: "b2", state: "blocked", destinationSession: "dev-b@rig", blockedOn: "human-yeah@kernel", handedOffTo: null, tier: null, tags: null, summary: "human", body: "", claimedAt: "2026-08-05T09:00:00.000Z", tsUpdated: "2026-08-05T09:00:00.000Z" },
      // agent-block whose blocker read 404s → blockerSession null, NO readError (enrichment)
      { qitemId: "b3", state: "blocked", destinationSession: "dev-c@rig", blockedOn: "qitem-gone", handedOffTo: null, tier: null, tags: null, summary: "stale", body: "", claimedAt: "2026-08-05T09:00:00.000Z", tsUpdated: "2026-08-05T09:00:00.000Z" },
    ];
    const snap = await hydrateSnapshot(fixtureClient({ "/api/queue/qitem-gone": { status: 404 } }, {
      "/api/queue/list?state=blocked": blockedList,
      "/api/queue/qitem-blkA": { qitemId: "qitem-blkA", destinationSession: "review-r1@rig", state: "in-progress", blockedOn: null, handedOffTo: null, tier: null, tags: null, summary: "the blocker", body: "", claimedAt: null, tsUpdated: "2026-08-05T09:00:00.000Z" },
    }));
    const by = Object.fromEntries(snap.blocked.map((q) => [q.qitemId, q]));
    expect(by["b1"]?.blockerSession).toBe("review-r1@rig"); // resolved owner = the blocking agent
    expect(by["b2"]?.blockerSession ?? null).toBeNull();     // human-park not resolved
    expect(by["b3"]?.blockerSession ?? null).toBeNull();     // 404 miss → null (fallback to raw at render)
    // the per-row enrichment is NOT load-bearing: a miss must not pollute readErrors
    expect(snap.readErrors.filter((e) => e.includes("queue-blocker") || e.includes("qitem-gone"))).toEqual([]);
  });

  it("PULSE PARKED (2b): builds per-seat ps/activity (session→served activity word+lastActivityAt) from the nodes reads, carries the daemon's parked verdicts and the in-progress read", async () => {
    const inProgress = [
      { qitemId: "qitem-p1", state: "in-progress", destinationSession: "dev-impl@myrig", blockedOn: null, handedOffTo: null, tier: null, tags: null, summary: "parked?", body: "", claimedAt: "2026-08-02T09:00:00.000Z", tsUpdated: "2026-08-02T09:00:00.000Z" },
    ];
    // the daemon serves the impl seat's activity word (activityState.display); the qa seat serves none
    const nodes = (FIXTURES["/api/rigs/01JRIG/nodes"] as Record<string, unknown>[]).map((n) => (n["logicalId"] === "dev.impl" ? { ...n, activityState: { activity: "idle", display: "idle" } } : n));
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/queue/list?state=in-progress": inProgress, "/api/rigs/01JRIG/nodes": nodes }));

    // seatActivity: one entry per agent seat WITH a canonical session (svc.db has
    // none → excluded). lastActivityAt carried VERBATIM; the served activity word (activityState.display) verbatim, none served → null.
    const bySession = Object.fromEntries(snap.seatActivity.map((s) => [s.session, s]));
    expect(bySession["dev-impl@myrig"]).toEqual({ session: "dev-impl@myrig", logicalId: "dev.impl", activity: "idle", lastActivityAt: "2026-08-02T09:15:00.000Z" });
    expect(bySession["dev-qa@myrig"]).toEqual({ session: "dev-qa@myrig", logicalId: "dev.qa", activity: null, lastActivityAt: null });
    // the daemon's per-seat parked verdicts are carried verbatim (an indeterminate verdict stays indeterminate)
    expect(snap.parkedSeats).toEqual([
      { session: "dev-impl@myrig", parked: true, reason: "idle-at-prompt with 2 open obligation(s)", openCount: 2, unhealthyHeldCount: 1 },
      { session: "dev-qa@myrig", parked: "indeterminate", reason: "activity unknown", openCount: 0, unhealthyHeldCount: 0 },
    ]);
    expect(snap.seatActivity.some((s) => !s.session)).toBe(false); // infra seat (no session) excluded

    // in-progress read carried into the snapshot for the PARKED join
    expect(snap.inProgress.map((q) => q.qitemId)).toEqual(["qitem-p1"]);
    expect(snap.inProgress[0]?.destinationSession).toBe("dev-impl@myrig");
  });

  it("PULSE PARKED (egy6.7): a failed parked read is a NAMED error and adds no parked seat (never read as parked, never silent)", async () => {
    const snap = await hydrateSnapshot(fixtureClient({ "/api/activity/parked?rig=myrig": { status: 503 } }));
    expect(snap.parkedSeats).toEqual([]);
    expect(snap.readErrors).toEqual([expect.stringMatching(/parked\(myrig\): .*503/)]);
    expect(snap.seatActivity.length).toBeGreaterThan(0); // the other reads still hydrate
  });

  it("PULSE lanes (incr 3): carries the pending (UP NEXT) + done/handed-off (JUST FINISHED) reads and stamps hydratedAt", async () => {
    const pending = [
      { qitemId: "qp1", state: "pending", destinationSession: "dev-a@rig", blockedOn: null, handedOffTo: null, tier: null, tags: null, summary: "next up", body: "", claimedAt: null, tsUpdated: "2026-08-06T11:00:00.000Z" },
    ];
    const finished = [
      { qitemId: "qf1", state: "done", destinationSession: "dev-a@rig", blockedOn: null, handedOffTo: null, tier: null, tags: null, summary: "closed", body: "", claimedAt: "2026-08-06T10:00:00.000Z", tsUpdated: "2026-08-06T10:30:00.000Z" },
      { qitemId: "qf2", state: "handed-off", destinationSession: "dev-b@rig", blockedOn: null, handedOffTo: "rev@rig", tier: null, tags: null, summary: "passed on", body: "", claimedAt: "2026-08-06T09:00:00.000Z", tsUpdated: "2026-08-06T09:30:00.000Z" },
    ];
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/api/queue/list?state=pending&limit=50": pending,
      "/api/queue/list?state=done,handed-off&limit=20": finished,
    }));
    expect(snap.pending.map((q) => q.qitemId)).toEqual(["qp1"]);
    expect(snap.recentlyFinished.map((q) => q.qitemId)).toEqual(["qf1", "qf2"]);
    // hydratedAt is the TUI's own render-time completion stamp (not a daemon read) — a valid ISO
    expect(snap.hydratedAt).toBeDefined();
    expect(Number.isNaN(Date.parse(must(snap.hydratedAt, "hydratedAt")))).toBe(false);
  });

  it("leaves a failed read honest-empty with a NAMED error; other sections still hydrate", async () => {
    const snap = await hydrateSnapshot(fixtureClient({ "/api/review/fleet": { status: 503 } }));
    expect(snap.humanQueueProbed).toBe(false);
    expect(snap.needs).toEqual([]);
    expect(snap.readErrors).toEqual([expect.stringMatching(/review-fleet: .*503/)]);
    expect(snap.hosts.find((h) => h.id === "local")?.rigs[0]?.name).toBe("myrig");
    expectIncompleteNeedsTruth(snap);
  });
});

describe("footer stream tail via the bounded latest-active projection", () => {
  function streamClient(responses: unknown[][]): DaemonClient & { __calls: string[] } {
    const calls: string[] = [];
    const fetchImpl = ((url: unknown) => {
      const route = String(url).replace("http://x", "");
      calls.push(route);
      if (route.startsWith("/api/stream/list")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(responses.shift() ?? []) } as Response);
      }
      if (route in FIXTURES) return Promise.resolve({ ok: true, json: () => Promise.resolve(FIXTURES[route]) } as Response);
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) } as Response);
    }) as typeof fetch;
    const client = new DaemonClient({ baseUrl: "http://x", fetchImpl });
    return Object.assign(client, { __calls: calls });
  }

  const item = (n: number) => ({
    streamItemId: `si-${String(n)}`, tsEmitted: `2026-08-03T07:${String(n % 60).padStart(2, "0")}:00.000Z`,
    streamSortKey: `k${String(n).padStart(4, "0")}`, sourceSession: "qa@rig", body: `item-${String(n)}`,
    format: "text", hintType: null, hintUrgency: null, hintDestination: null, hintTags: null, interrupt: false, archivedAt: null,
  });

  // workspaces-fut: the tail is the live loop's read for every page (readStreamTail), so these pin that reader; the page
  // hydrate no longer requests the stream at all.
  it("a page hydrate requests no stream: the live loop reads the tail", async () => {
    const client = streamClient([[item(1)]]);
    const snap = await hydrateSnapshot(client, new Map());
    expect(client.__calls.filter((route) => route.startsWith("/api/stream/list"))).toEqual([]);
    expect(snap.stream).toEqual([]);
  });

  it("beyond-cap: with 6 unarchived items the ticker shows the SIXTH (QA's exact repro shape)", async () => {
    const six = Array.from({ length: 6 }, (_, i) => item(i + 1));
    const client = streamClient([six.slice(-5)]);
    const stream = await readStreamTail(client);
    expect(stream.at(-1)?.body).toBe("item-6");
    expect(client.__calls.filter((route) => route.startsWith("/api/stream/list"))).toEqual([
      "/api/stream/list?limit=5&direction=latest",
    ]);
  });

  it("archive truth replaces a cached newest row on the very next read", async () => {
    const client = streamClient([[item(1), item(2)], [item(1)]]);
    const first = await readStreamTail(client);
    const afterArchive = await readStreamTail(client);
    expect(first.at(-1)?.body).toBe("item-2");
    expect(afterArchive.at(-1)?.body).toBe("item-1");
  });

  it("an empty stream reads empty, and a failed read throws for the live loop to say (never stale rows)", async () => {
    expect(await readStreamTail(streamClient([[]]))).toEqual([]);
    const failing = new DaemonClient({
      baseUrl: "http://x",
      fetchImpl: ((url: unknown) => {
        const route = String(url).replace("http://x", "");
        if (route.startsWith("/api/stream/list")) return Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) } as Response);
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) } as Response);
      }),
    });
    await expect(readStreamTail(failing)).rejects.toThrow(/503/);
  });

  it("one bounded read completes even when the source could always append another full page", async () => {
    const client = streamClient([Array.from({ length: 5 }, (_, index) => item(index + 10))]);
    const stream = await readStreamTail(client);
    expect(client.__calls.filter((route) => route.startsWith("/api/stream/list")).length).toBe(1);
    expect(stream.at(-1)?.body).toBe("item-14");
  });

  it("concurrent reads have no shared cursor", async () => {
    const client = streamClient([[item(1)], [item(2)]]);
    const [first, second] = await Promise.all([readStreamTail(client), readStreamTail(client)]);
    expect([first.at(-1)?.body, second.at(-1)?.body].sort()).toEqual(["item-1", "item-2"]);
  });
});

describe("S05 authored source and observed consumers", () => {
  it("shows the shipped starter summary as its purpose", async () => {
    const raw = readFileSync(new URL("../../daemon/specs/rigs/launch/starter/rig.yaml", import.meta.url), "utf8");
    const { summary } = parseYaml(raw) as { summary: string };
    expect(summary).toContain("Claude Code builder and a Codex reviewer");
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/api/specs/library/a1/review": { ...(FIXTURES["/api/specs/library/a1/review"] as object), raw },
    }));
    expect(must(snap.specs.find((s) => s.name === "myrig"), "myrig spec").description).toBe(summary);
  });

  it.each([
    ["summary: Rig purpose\ndescription: Old purpose\nmetadata:\n  description: Older purpose", "Rig purpose"],
    ["description: Legacy purpose\nmetadata:\n  description: Older purpose", "Legacy purpose"],
    ["metadata:\n  description: Metadata purpose", "Metadata purpose"],
    ["summary: '  '\ndescription: Legacy purpose", "Legacy purpose"],
    ["summary: 123\ndescription: Legacy purpose", "Legacy purpose"],
    ["name: myrig", undefined],
    ["summary: '  '", undefined],
  ])("keeps authored purpose precedence and absence honest: %s", async (raw, expected) => {
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/api/specs/library/a1/review": { ...(FIXTURES["/api/specs/library/a1/review"] as object), raw },
    }));
    expect(must(snap.specs.find((s) => s.name === "myrig"), "myrig spec").description).toBe(expected);
  });

  it("separates library declarations from served rig and seat consumers", async () => {
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/specs/library/a1/review": { ...(FIXTURES["/api/specs/library/a1/review"] as object), raw: "name: myrig\ndescription: Build and review software" } }));
    const rig = must(snap.specs.find((s) => s.name === "myrig"), "myrig spec");
    expect(rig.description).toBe("Build and review software");
    expect(rig.consumers).toContainEqual(expect.objectContaining({ rig: "myrig", host: "mm2-openrig1" }));
    const agent = must(snap.specs.find((s) => s.name === "implementer"), "implementer spec");
    expect(agent.consumers).toEqual([expect.objectContaining({ agent: "dev.impl", rig: "myrig", runtime: "claude-code" })]);
    const view = createViewState({ instanceId: "proof", getSnapshot: () => snap });
    view.dispatch({ type: "jump", section: "specs" });
    view.dispatch({ type: "filter", text: "implementer" });
    view.dispatch({ type: "drill", resource: "spec", name: "implementer" });
    view.dispatch({ type: "layout", contentMaxOffset: 60, contentTargetCount: 2 });
    view.dispatch({ type: "content-scroll", delta: 6 });
    const origin = view.get();
    view.dispatch({ type: "drill", resource: "agent", name: "dev.impl", target: { host: "mm2-openrig1", rig: "myrig" } });
    expect(view.get().lastError).toBeNull();
    expect(view.get().filter).toBe("");
    view.dispatch({ type: "back" });
    expect(view.get()).toMatchObject({ drill: origin.drill, filter: "implementer", contentOffset: 6, viewTab: origin.viewTab });
  });

  it("refreshes the selected file even with the same library revision and does not hide a later failure behind its cache", async () => {
    const cache = new Map();
    const context = { section: "specs", viewTab: "configuration" as const, drill: [{ kind: "spec" as const, name: "myrig" }] };
    await hydrateSnapshot(fixtureClient(), cache, undefined, undefined, undefined, context);
    const changed = await hydrateSnapshot(fixtureClient({}, { "/api/specs/library/a1/review": { ...(FIXTURES["/api/specs/library/a1/review"] as object), raw: "summary: Changed on disk" } }), cache, undefined, undefined, undefined, context);
    expect(must(changed.specs.find((s) => s.name === "myrig"), "myrig spec").description).toBe("Changed on disk");
    const failed = await hydrateSnapshot(fixtureClient({ "/api/specs/library/a1/review": { status: 404 } }, { "/api/specs/library": [{ ...(FIXTURES["/api/specs/library"] as object[])[0], summary: "Stale index purpose" }] }), cache, undefined, undefined, undefined, context);
    const view = createViewState({ instanceId: "proof", getSnapshot: () => failed });
    view.dispatch({ type: "drill", resource: "spec", name: "myrig" });
    view.dispatch({ type: "tab", tab: "configuration" });
    const screen = renderScreen(view.get(), failed, { cols: 90, rows: 40 });
    const body = screen.lines.join("\n");
    expect(body).toContain("Source unavailable");
    expect(body).not.toContain("Stale index purpose");
    expect(must(failed.specs.find((s) => s.name === "myrig"), "myrig spec").description).toBeUndefined();
    expect(body).not.toContain("0 pods");
    expect(body).toContain("Observed consumers");
    expect(screen.lines.every((line) => line.length <= 90)).toBe(true);
  });
});

describe("a seat whose launch did not complete reads as blocked, with the daemon's reason and fix (workspaces-f4v)", () => {
  const REFUSED = "Harness launch requires attention: stub launch failed: the runner exited (code 1) — runner said: [stub-runner] ERROR f4v-refused no seat login; After resolving it in dev-launch@myrig, run: rig seat continue 'dev-launch@myrig'";
  async function launchSnap() {
    const base = firstBaseNode();
    const nodes = [
      // as served for a refused stub launch on a private daemon (zc4 survey, release-7 58ab4538b)
      { ...base, logicalId: "dev.launch", canonicalSessionName: "dev-launch@myrig", sessionStatus: "detached", startupStatus: "attention_required", lifecycleState: "attention_required",
        terminalActive: null, agentActivity: { state: "unknown" }, identityVerdict: { verdict: "pane_missing", reason: "session_missing" }, latestError: REFUSED },
      { ...base, logicalId: "dev.input", canonicalSessionName: "dev-input@myrig", startupStatus: "ready", agentActivity: { state: "needs_input" }, terminalActive: true, latestError: null },
      // a launch held at a prompt: the runtime reports needs_input, but the launch itself has not completed, so it is blocked
      { ...base, logicalId: "dev.held", canonicalSessionName: "dev-held@myrig", sessionStatus: "running", startupStatus: "attention_required", lifecycleState: "attention_required",
        terminalActive: true, agentActivity: { state: "needs_input" }, latestError: "Harness launch requires attention: timed out waiting for the runner to report ready" },
    ];
    return hydrateSnapshot(fixtureClient({}, { "/api/rigs/01JRIG/nodes": nodes }));
  }

  it("the rig table reads ✕ blocked for it, and still ◐ needs you for a seat waiting on input", async () => {
    const snap = await launchSnap();
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "rig", name: "myrig" });
    for (const cols of [140, 100, 84]) {
      const lines = renderScreen(view.get(), snap, { cols, rows: 34 }).lines;
      const launch = lines.find((line) => /\blaunch\s/.test(line)) ?? "";
      const input = lines.find((line) => /\binput\s/.test(line)) ?? "";
      expect(launch, `${String(cols)} cols`).toMatch(/\bblocked\b/);
      expect(launch, `${String(cols)} cols`).not.toContain("needs you");
      expect(input, `${String(cols)} cols`).toContain("needs you");
      const held = lines.find((line) => /\bheld\s/.test(line)) ?? "";
      expect(held, `${String(cols)} cols`).toMatch(/\bblocked\b/);
      expect(held, `${String(cols)} cols`).not.toContain("needs you");
    }
  });

  it("the seat detail shows the daemon's latestError in full, fix command included", async () => {
    const snap = await launchSnap();
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "agent", name: "dev.launch", target: { host: must(snap.hosts[0], "host").name, rig: "myrig", pod: "dev" } });
    const out = renderScreen(view.get(), snap, { cols: 120, rows: 60 }).lines.map((line) => line.split("┃").at(-1) ?? "").join("\n");
    const flat = out.replace(/\s+/g, " ");
    expect(out).toContain("LAUNCH");
    expect(flat).toContain("runner said: [stub-runner] ERROR f4v-refused no seat login");
    expect(flat).toContain("rig seat continue 'dev-launch@myrig'");
  });

  it("review nits: \"blocked\" paints in the error colour on the seat's row and header, a queue's \"blocked\" stays a warning, and the header shows no raw token", async () => {
    const { stylizeLines } = await import("../src/stylize.js");
    const { createStyle } = await import("../src/theme.js");
    const style = createStyle("truecolor");
    const snap = await launchSnap();
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "rig", name: "myrig" });
    const table = renderScreen(view.get(), snap, { cols: 140, rows: 34 });
    const tableStyled = stylizeLines(table, style);
    const row = must(tableStyled[table.lines.findIndex((line) => /\blaunch\s/.test(line))], "launch row");
    expect(row).toContain(style.paint("error", "blocked"));
    expect(row).not.toContain(style.paint("warn", "blocked"));
    view.dispatch({ type: "drill", resource: "agent", name: "dev.launch", target: { host: must(snap.hosts[0], "host").name, rig: "myrig", pod: "dev" } });
    const detail = renderScreen(view.get(), snap, { cols: 120, rows: 60 });
    const detailStyled = stylizeLines(detail, style);
    const header = detail.lines.findIndex((line) => line.includes('agent dev.launch'));
    expect(detail.lines[header]).toContain("agent dev.launch · ✕ blocked");
    expect(detail.lines.join("\n")).not.toContain("launch_blocked");
    expect(detailStyled[header]).toContain(style.paint("error", "blocked"));
    const queue = detail.lines.findIndex((line) => /depth:.*\bblocked\b/.test(line));
    expect(queue).toBeGreaterThan(-1);
    expect(detailStyled[queue]).toContain(style.paint("warn", "blocked"));
  });

  it("the graph and the Explorer mark it ✕ in the error role, not the ◐ attention role", async () => {
    const { statusGlyph, rowStatusGlyph } = await import("../src/topology/glyphs.js");
    const base = { logicalId: "x", podNamespace: "p", runtime: "codex", model: null, nodeKind: "agent" as const, contextUsedPercentage: null };
    expect(statusGlyph(servedGraphData({ ...base, status: "running", startupStatus: "attention_required", agentActivity: null }))).toMatchObject({ glyph: "✕", token: "error" });
    const snap = await launchSnap();
    const launch = must(firstPodAgents(snap).find((agent) => agent.name === "dev.launch"), "dev.launch");
    expect(rowStatusGlyph(launch)).toEqual({ glyph: "✕", token: "error" });
    const input = must(firstPodAgents(snap).find((agent) => agent.name === "dev.input"), "dev.input");
    expect(rowStatusGlyph(input)).toEqual({ glyph: "◐", token: "actAttention" });
  });
});

describe("a running seat whose activity is unknown reads unknown, never idle (workspaces-6j1)", () => {
  async function activitySnap() {
    const base = firstBaseNode();
    const running = { ...base, sessionStatus: "running", startupStatus: "ready", lifecycleState: "running" };
    const nodes = [
      // as served for a seat whose hooks cannot be tied to its launch (zc4 survey: generation_unverifiable)
      { ...running, logicalId: "dev.nohook", canonicalSessionName: "dev-nohook@myrig", terminalActive: null,
        agentActivity: { state: "unknown", reason: "generation_unverifiable" }, activityState: { activity: "unknown", display: "unknown" } },
      { ...running, logicalId: "dev.unread", canonicalSessionName: "dev-unread@myrig", terminalActive: null, agentActivity: null, activityState: null },
      // positive evidence of idle stays idle: a hook that says so, or a pane observed quiet
      { ...running, logicalId: "dev.hookidle", canonicalSessionName: "dev-hookidle@myrig", terminalActive: null, agentActivity: { state: "idle" }, activityState: null },
      { ...running, logicalId: "dev.quiet", canonicalSessionName: "dev-quiet@myrig", terminalActive: false, agentActivity: { state: "unknown" }, activityState: null },
    ];
    return hydrateSnapshot(fixtureClient({}, { "/api/rigs/01JRIG/nodes": nodes }));
  }

  it("hydrate says unknown with no evidence, idle only on a hook or an observed quiet pane", async () => {
    const snap = await activitySnap();
    const statuses = Object.fromEntries(firstPodAgents(snap).map((agent) => [agent.name, agent.status]));
    expect(statuses).toEqual({ "dev.nohook": "unknown", "dev.unread": "unknown", "dev.hookidle": "idle", "dev.quiet": "idle" });
  });

  it("the rig table reads ? unknown for it, at every width", async () => {
    const snap = await activitySnap();
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "rig", name: "myrig" });
    for (const cols of [140, 100, 84]) {
      const lines = renderScreen(view.get(), snap, { cols, rows: 34 }).lines;
      for (const name of ["nohook", "unread"]) {
        const row = lines.find((line) => new RegExp(`\\b${name}\\s`).test(line)) ?? "";
        expect(row, `${name} at ${String(cols)} cols`).toMatch(/\bunknown\b/);
        expect(row, `${name} at ${String(cols)} cols`).not.toMatch(/\bidle\b/);
      }
      const quiet = lines.find((line) => /\bquiet\s/.test(line)) ?? "";
      expect(quiet, `quiet at ${String(cols)} cols`).toMatch(/\bidle\b/);
    }
  });

  it("the graph marks it ○ (not known), and keeps · idle for a seat known to be idle (workspaces-5ny: idle is ·)", async () => {
    const { statusGlyph } = await import("../src/topology/glyphs.js");
    const base = { logicalId: "x", podNamespace: "p", runtime: "claude-code", model: null, nodeKind: "agent" as const, contextUsedPercentage: null, status: "running", startupStatus: "ready" as const };
    expect(statusGlyph(servedGraphData({ ...base, agentActivity: { state: "unknown" }, terminalActive: null }))).toMatchObject({ glyph: "○", token: "actDetached" });
    expect(statusGlyph(servedGraphData({ ...base, agentActivity: null }))).toMatchObject({ glyph: "○", token: "actDetached" });
    expect(statusGlyph(servedGraphData({ ...base, agentActivity: { state: "idle" }, terminalActive: null }))).toMatchObject({ glyph: "·", token: "actIdle" });
    expect(statusGlyph(servedGraphData({ ...base, agentActivity: { state: "unknown" }, terminalActive: false }))).toMatchObject({ glyph: "·", token: "actIdle" });
  });
});

describe("a seat stopped on purpose reads stopped, not unknown (workspaces-7nh)", () => {
  async function stoppedSnap() {
    const base = firstBaseNode();
    // as served after `rig down` (zc4 survey, rig-alpha): exited, unbound, intentionallyStopped true, startup still ready
    const exited = { ...base, sessionStatus: "exited", storedSessionStatus: "exited", startupStatus: "ready", lifecycleState: "detached",
      terminalActive: null, agentActivity: null, activityState: null, latestError: null };
    const nodes = [
      { ...exited, logicalId: "dev.halted", canonicalSessionName: "dev-halted@myrig", intentionallyStopped: true },
      // control: an exited session nobody stopped keeps its current reading
      { ...exited, logicalId: "dev.gone", canonicalSessionName: "dev-gone@myrig", intentionallyStopped: false },
    ];
    return hydrateSnapshot(fixtureClient({}, { "/api/rigs/01JRIG/nodes": nodes }));
  }

  it("hydrate gives the stopped seat status stopped, and leaves an unstopped exited seat as it was", async () => {
    const snap = await stoppedSnap();
    const statuses = Object.fromEntries(firstPodAgents(snap).map((agent) => [agent.name, agent.status]));
    expect(statuses).toEqual({ "dev.halted": "stopped", "dev.gone": "exited" });
  });

  it("the rig table reads ○ stopped for it at every width, and the detail header says stopped", async () => {
    const snap = await stoppedSnap();
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "rig", name: "myrig" });
    for (const cols of [140, 100, 84]) {
      const lines = renderScreen(view.get(), snap, { cols, rows: 34 }).lines;
      const halted = lines.find((line) => /\bhalted\s/.test(line)) ?? "";
      expect(halted, `${String(cols)} cols`).toMatch(/○ halted\b.*\bstopped\b/);
      expect(halted, `${String(cols)} cols`).not.toMatch(/\bunknown\b|\bdetached\b/);
      expect(lines.find((line) => /\bgone\s/.test(line)) ?? "", `${String(cols)} cols`).toMatch(/\? gone\b.*\bunknown\b/);
    }
    view.dispatch({ type: "drill", resource: "agent", name: "dev.halted", target: { host: must(snap.hosts[0], "host").name, rig: "myrig", pod: "dev" } });
    expect(renderScreen(view.get(), snap, { cols: 120, rows: 40 }).lines.join("\n")).toContain("agent dev.halted · ○ stopped");
  });
});

describe("the summaries count seats of unknown activity apart from those needing attention (workspaces-fr2)", () => {
  const PS_DOWNRIG = { rigId: "01JDOWN", name: "downrig", attentionCount: 0 };
  async function mixSnap(withUnknown: boolean) {
    const base = firstBaseNode();
    const running = { ...base, sessionStatus: "running", startupStatus: "ready", lifecycleState: "running", activityState: null, latestError: null };
    const nodes = [
      { ...running, logicalId: "dev.ask", canonicalSessionName: "dev-ask@myrig", agentActivity: { state: "needs_input" }, terminalActive: null },
      { ...running, logicalId: "dev.busy", canonicalSessionName: "dev-busy@myrig", agentActivity: { state: "running" }, terminalActive: null },
      { ...running, logicalId: "dev.rest", canonicalSessionName: "dev-rest@myrig", agentActivity: { state: "idle" }, terminalActive: null },
      ...(withUnknown ? [{ ...running, logicalId: "dev.nohook", canonicalSessionName: "dev-nohook@myrig", agentActivity: { state: "unknown" }, terminalActive: null }] : []),
    ];
    // workspaces-egy6.6: the count is the daemon's own; the fixture serves what its predicate gives these seats (only the asking one)
    return hydrateSnapshot(fixtureClient({}, { "/api/rigs/01JRIG/nodes": nodes, "/api/ps": [{ rigId: "01JRIG", name: "myrig", attentionCount: 1 }, PS_DOWNRIG] }));
  }
  function summaries(snap: Awaited<ReturnType<typeof hydrateSnapshot>>, cols: number): { rig: string; host: string } {
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "rig", name: "myrig" });
    // the summary as read: its rows in the content pane, joined (a narrow pane wraps it)
    const read = (lines: string[], start: RegExp): string => {
      const pane = lines.map((line) => (line.split("┃").at(-1) ?? "").trim());
      const i = pane.findIndex((line) => start.test(line));
      if (i < 0) return "";
      const rows: string[] = [];
      for (let k = i; k < pane.length; k += 1) {
        const line = pane[k];
        if (line === undefined || line === "") break;
        rows.push(line);
      }
      return rows.join(" ");
    };
    const rig = read(renderScreen(view.get(), snap, { cols, rows: 34 }).lines, /^\d+ seats · \d+ working/);
    view.dispatch({ type: "drill", resource: "host", name: must(snap.hosts[0], "host").name });
    const host = read(renderScreen(view.get(), snap, { cols, rows: 34 }).lines, /^\d+ rigs · \d+ seats/);
    return { rig, host };
  }

  it("one seat asking and one unreadable seat read 1 needs attention · 1 unknown, in the rig and host summaries", async () => {
    const snap = await mixSnap(true);
    for (const cols of [140, 100, 84]) {
      const { rig, host } = summaries(snap, cols);
      expect(rig, `rig at ${String(cols)}`).toContain("4 seats · 1 working · 1 needs attention · 1 unknown · ");
      expect(host, `host at ${String(cols)}`).toContain("4 seats · 1 working · 1 needs attention · 1 unknown · ");
    }
  });

  // workspaces-egy6.6 (HEX-003): the count is the daemon's own (/api/ps attentionCount), never a regex over the TUI's status words.
  async function loopSnap(ps: unknown, asking = false) {
    const base = firstBaseNode();
    const running = { ...base, sessionStatus: "running", startupStatus: "ready", lifecycleState: "running", activityState: null, latestError: null };
    const nodes = [
      { ...running, logicalId: "dev.loop", canonicalSessionName: "dev-loop@myrig", agentActivity: { state: "running" }, terminalActive: null, modelErrorLoop: { failed: 5 } },
      { ...running, logicalId: "dev.rest", canonicalSessionName: "dev-rest@myrig", agentActivity: { state: "idle" }, terminalActive: null },
      ...(asking ? [{ ...running, logicalId: "dev.ask", canonicalSessionName: "dev-ask@myrig", agentActivity: { state: "needs_input" }, terminalActive: null }] : []),
    ];
    return hydrateSnapshot(fixtureClient(ps === undefined ? { "/api/ps": { status: 503 } } : {}, { "/api/rigs/01JRIG/nodes": nodes, ...(ps === undefined ? {} : { "/api/ps": ps }) }));
  }

  it("a seat looping on model errors is in the daemon's count, so the rig and host summaries read 1 needs attention", async () => {
    const { rig, host } = summaries(await loopSnap([{ rigId: "01JRIG", name: "myrig", attentionCount: 1 }, PS_DOWNRIG]), 140);
    // workspaces-0yz3: the looping seat is the daemon's model_error (ranked above activity), so it is no longer counted as working (was "1 working").
    expect(rig).toContain("2 seats · 0 working · 1 needs attention · ");
    expect(host).toContain("2 seats · 0 working · 1 needs attention · ");
  });

  it("the daemon's zero stays zero, though a seat's own status word says it asks (control: the old regex counted this seat)", async () => {
    const { rig, host } = summaries(await loopSnap([{ rigId: "01JRIG", name: "myrig", attentionCount: 0 }, PS_DOWNRIG], true), 140);
    expect(rig).toContain("3 seats · 0 working · 0 need attention · ");
    expect(host).toContain("3 seats · 0 working · 0 need attention · ");
  });

  it("with the daemon's count unread the summaries say so, and never fall back to a count of their own", async () => {
    const { rig, host } = summaries(await loopSnap(undefined), 140);
    expect(rig).toContain("attention unread");
    expect(host).toContain("attention unread");
    expect(rig + host).not.toMatch(/\d+ needs? attention/);
  });

  it("with no unreadable seat the summary has no unknown count", async () => {
    const { rig, host } = summaries(await mixSnap(false), 140);
    expect(rig).toContain("3 seats · 1 working · 1 needs attention · ");
    expect(rig).not.toContain("unknown");
    expect(host).toContain("3 seats · 1 working · 1 needs attention · ");
    expect(host).not.toContain("unknown");
  });
});

describe("a blocked launch offers no run ▸, and its detail says where the daemon's fix runs (workspaces-daw)", () => {
  const REFUSED = "Harness launch requires attention: stub launch failed: the runner exited (code 1) — runner said: [stub-runner] ERROR daw-refused no seat login; After resolving it in dev-launch@myrig, run: rig seat continue 'dev-launch@myrig'";
  async function blockedSnap() {
    const base = firstBaseNode();
    const nodes = [
      // as served for a refused stub launch on a private daemon (daw probe, release-7 e7d9e7394): its session is gone
      { ...base, logicalId: "dev.launch", canonicalSessionName: "dev-launch@myrig", sessionStatus: "detached", startupStatus: "attention_required", lifecycleState: "attention_required",
        terminalActive: null, agentActivity: { state: "unknown" }, identityVerdict: { verdict: "pane_missing", reason: "session_missing" }, latestError: REFUSED },
      // a launch held short of ready, with a reason that names no command
      { ...base, logicalId: "dev.held", canonicalSessionName: "dev-held@myrig", sessionStatus: "running", startupStatus: "attention_required", lifecycleState: "attention_required",
        terminalActive: true, agentActivity: { state: "unknown" }, latestError: "Harness launch requires attention: stub launch: timed out waiting for the runner to report ready" },
      // control: a seat stopped on purpose is not blocked and keeps run ▸
      { ...base, logicalId: "dev.halted", canonicalSessionName: "dev-halted@myrig", sessionStatus: "exited", startupStatus: "ready", lifecycleState: "detached",
        intentionallyStopped: true, terminalActive: null, agentActivity: { state: "unknown" }, latestError: null },
    ];
    return hydrateSnapshot(fixtureClient({}, { "/api/rigs/01JRIG/nodes": nodes }));
  }

  it("the blocked rows offer term ▸ and no run ▸ (no run hit zone); the stopped seat still offers run ▸", async () => {
    const snap = await blockedSnap();
    const agents = firstPodAgents(snap);
    expect(agents.find((agent) => agent.name === "dev.launch")).toMatchObject({ status: "launch_blocked", canRun: false });
    expect(agents.find((agent) => agent.name === "dev.held")).toMatchObject({ status: "launch_blocked", canRun: false });
    expect(agents.find((agent) => agent.name === "dev.halted")).toMatchObject({ status: "stopped", canRun: true });
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "rig", name: "myrig" });
    const screen = renderScreen(view.get(), snap, { cols: 140, rows: 34 });
    const runRows = new Set(screen.hitMap.filter((hit) => hit.action.type === "act" && "act" in hit.action && hit.action.act === "run").map((hit) => hit.y));
    for (const [seat, offersRun] of [["launch", false], ["held", false], ["halted", true]] as const) {
      const index = screen.lines.findIndex((line) => new RegExp(`\\b${seat}\\s`).test(line));
      expect(index, seat).toBeGreaterThan(-1);
      const row = must(screen.lines[index], `row for ${seat}`);
      expect(row, seat).toContain("term ▸");
      expect(row.includes("run ▸"), seat).toBe(offersRun);
      expect(runRows.has(index + 1), seat).toBe(offersRun);
    }
  });

  it("the detail says the named rig command runs in a shell, and says nothing of the kind when the reason names none", async () => {
    const snap = await blockedSnap();
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    const detail = (name: string) => {
      view.dispatch({ type: "drill", resource: "agent", name, target: { host: must(snap.hosts[0], "host").name, rig: "myrig", pod: "dev" } });
      return renderScreen(view.get(), snap, { cols: 120, rows: 60 }).lines.map((line) => line.split("┃").at(-1) ?? "").join("\n").replace(/\s+/g, " ");
    };
    const launch = detail("dev.launch");
    expect(launch).toContain("rig seat continue 'dev-launch@myrig'");
    expect(launch).toContain("fix: run the rig command named above in a shell; the TUI has no action for it");
    const held = detail("dev.held");
    expect(held).toContain("timed out waiting for the runner to report ready");
    expect(held).not.toContain("the TUI has no action for it");
  });
});

describe("the seat detail's activity line says what the seat's runtime hook says when the arbitrated state has nothing (workspaces-2dr)", () => {
  // As served on a private daemon (2dr probe, release-7 e7d9e7394) for a stub seat after a permission_prompt hook carrying its
  // generation: the hook projection says needs_input, the arbitrated state stays unknown (seq 0); live pi seats read the same.
  const hook = { state: "needs_input", reason: "permission_prompt", evidenceSource: "runtime_hook", evidence: "permission_prompt", eventAt: "2026-11-20T20:50:05.704Z",
    rawEvent: "Notification", rawSubtype: "permission_prompt", runtime: "stub", fallback: false, stale: false, generationProvenance: "resolved" };
  const unarbitrated = { activity: "unknown", display: "unknown", needsInput: { count: 0, reason: null }, decidedBy: null };
  async function detail(nodes: Record<string, unknown>[], name: string) {
    const base = firstBaseNode();
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/rigs/01JRIG/nodes": nodes.map((node) => ({ ...base, sessionStatus: "running", startupStatus: "ready", lifecycleState: "running", terminalActive: null, ...node })) }));
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "agent", name, target: { host: must(snap.hosts[0], "host").name, rig: "myrig", pod: "dev" } });
    const lines = renderScreen(view.get(), snap, { cols: 140, rows: 80 }).lines.map((line) => line.split("┃").at(-1) ?? "");
    return { header: lines.find((line) => line.includes(`agent ${name} ·`)) ?? "", activity: lines.find((line) => /^\s+activity:/.test(line)) ?? "" };
  }

  it("a seat waiting on a permission prompt reads needs you in its header and activity line, with the hook named as the source", async () => {
    const out = await detail([{ logicalId: "dev.ask", canonicalSessionName: "dev-ask@myrig", agentActivity: hook, activityState: unarbitrated }], "dev.ask");
    expect(out.header).toContain("◐ needs you");
    expect(out.activity).toMatch(/activity:\s+needs you \(runtime hook; the activity oracle has no evidence\)/);
  });

  it("an arbitrated state is shown as served; a hook that knows nothing either leaves unknown as unknown", async () => {
    const arbitrated = await detail([{ logicalId: "dev.busy", canonicalSessionName: "dev-busy@myrig", agentActivity: { ...hook, state: "idle", reason: "stop" },
      activityState: { activity: "working", display: "working", needsInput: { count: 0, reason: null }, decidedBy: "lifecycle-hooks" } }], "dev.busy");
    expect(arbitrated.activity).toMatch(/activity:\s+working\s*$/);
    const blind = await detail([{ logicalId: "dev.blind", canonicalSessionName: "dev-blind@myrig", agentActivity: { ...hook, state: "unknown", reason: "stale_runtime_hook" }, activityState: unarbitrated }], "dev.blind");
    expect(blind.activity).toMatch(/activity:\s+unknown\s*$/);
  });
});

describe("malformed /api/scopes/projects entry without id does not crash before projectRead settles", () => {
  it("renderScreen and project-source handle missing projectRead when selected project.id is undefined", async () => {
    const client = fixtureClient({}, {
      "/api/scopes/projects": {
        catalogPath: "/projects/workspace.yaml",
        projects: [{ name: "Broken", root: "/projects/broken", sourcePath: null, missionsRoot: "/projects/broken/missions" }],
      },
      "/api/files/roots": { roots: [] },
    });
    const snap = await hydrateSnapshot(client, undefined, null, null, null, {
      section: "scopes",
      viewTab: "table",
      drill: [],
      project: null,
      file: null,
      externalUrl: null,
      terminalView: null,
      attentionOpen: null,
      pendingDrill: null,
    });
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "jump", section: "scopes" });
    const catalogScreen = renderScreen(view.get(), snap, { cols: 120, rows: 40 });
    const selectTarget = must(
      catalogScreen.contentTargets.find((target) => target.action.type === "project-select"),
      "project-select target",
    );
    view.dispatch(selectTarget.action);
    expect(snap.projectRead).toBeNull();
    const pendingScreen = renderScreen(view.get(), snap, { cols: 120, rows: 40 });
    expect(pendingScreen.lines.join("\n")).toContain("Reading selected project…");
    const afterSource = view.dispatch({ type: "project-source" });
    expect(afterSource.lastError).toBe("Selected project read is pending");
  });
});

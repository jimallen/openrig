// PL-019 items 4 + 5: graph projection carries agentActivity + currentQitems
// through InventoryOverlay so UI consumers (RigGraph, Explorer) see activity
// state and in-progress qitem ownership in a single payload.

import { parseInstant, timeTextOf } from "../src/domain/time-values.js";
import { describe, it, expect } from "vitest";
import { projectRigToGraph } from "../src/domain/graph-projection.js";
import type { InventoryOverlay, RigGraphInput } from "../src/domain/graph-projection.js";
import type { Pod, RigWithRelations, Session } from "../src/domain/types.js";
import type { AgentActivity } from "../src/domain/agent-activity.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

function makeRig(
  nodes: { id: string; logicalId: string; role?: string; runtime?: string }[],
  edges: { id: string; sourceId: string; targetId: string; kind: string }[] = [],
  sessions: Session[] = [],
  pods: Pod[] = []
): RigGraphInput {
  const rig: RigWithRelations = {
    rig: { id: mintRigId("rig-1"), name: "r01", createdAt: timeTextOf("2026-05-04"), updatedAt: timeTextOf("2026-05-04") },
    nodes: nodes.map((n) => ({
      id: mintNodeId(n.id),
      rigId: mintRigId("rig-1"),
      logicalId: mintLogicalId(n.logicalId),
      role: n.role ?? null,
      runtime: n.runtime ?? null,
      model: null,
      cwd: null,
      surfaceHint: null,
      workspace: null,
      restorePolicy: null,
      packageRefs: [],
      podId: null,
      agentRef: null,
      profile: null,
      label: null,
      resolvedSpecName: null,
      resolvedSpecVersion: null,
      resolvedSpecHash: null,
      occupantLifecycle: null,
      continuityOutcome: null,
      handoverResult: null,
      previousOccupant: null,
      handoverAt: null,
      createdAt: timeTextOf("2026-05-04"),
      binding: null,
    })),
    edges: edges.map((e) => ({
      id: e.id,
      rigId: mintRigId("rig-1"),
      sourceId: mintNodeId(e.sourceId),
      targetId: mintNodeId(e.targetId),
      kind: e.kind,
      createdAt: timeTextOf("2026-05-04"),
    })),
  };
  return { ...rig, sessions, pods };
}

function makeRunningSession(nodeId: string): Session {
  return {
    id: `sess-${nodeId}-2026-05-04`,
    nodeId: mintNodeId(nodeId),
    sessionName: mintSessionName(`r01-${nodeId}`),
    status: "running",
    resumeType: null,
    resumeToken: null,
    restorePolicy: "resume_if_possible",
    lastSeenAt: null,
    createdAt: timeTextOf("2026-05-04"),
    origin: "launched",
    startupStatus: "ready",
    startupCompletedAt: null,
  };
}

const RUNNING_ACTIVITY: AgentActivity = {
  state: "running",
  reason: "mid_work_pattern",
  evidenceSource: "pane_heuristic",
  sampledAt: parseInstant("2026-05-04T12:00:00.000Z"),
  evidence: "implementing PL-019",
};

describe("PL-019 projectRigToGraph: agentActivity + currentQitems", () => {
  it("projects agentActivity onto the RFNodeData when overlay carries it", () => {
    const input = makeRig(
      [{ id: "n1", logicalId: "alpha", role: "worker" }],
      [],
      [makeRunningSession("n1")]
    );
    const overlay: InventoryOverlay[] = [
      {
        logicalId: "alpha",
        startupStatus: "ready",
        canonicalSessionName: mintSessionName("r01-alpha"),
        restoreOutcome: "n-a",
        agentActivity: RUNNING_ACTIVITY,
      },
    ];
    const result = projectRigToGraph(input, overlay);
    expect(result.nodes).toHaveLength(1);
    expect(must(result.nodes[0]).data.agentActivity).toEqual(RUNNING_ACTIVITY);
  });

  it("projects context token totals onto RFNodeData when overlay carries them", () => {
    const input = makeRig(
      [{ id: "n1", logicalId: "alpha", role: "worker" }],
      [],
      [makeRunningSession("n1")]
    );
    const overlay: InventoryOverlay[] = [
      {
        logicalId: "alpha",
        startupStatus: "ready",
        canonicalSessionName: mintSessionName("r01-alpha"),
        restoreOutcome: "n-a",
        contextTotalInputTokens: 120_000,
        contextTotalOutputTokens: 14_000,
      },
    ];
    const result = projectRigToGraph(input, overlay);
    expect(must(result.nodes[0]).data.contextTotalInputTokens).toBe(120_000);
    expect(must(result.nodes[0]).data.contextTotalOutputTokens).toBe(14_000);
  });

  it("defaults agentActivity to null when overlay omits it", () => {
    const input = makeRig(
      [{ id: "n1", logicalId: "alpha", role: "worker" }],
      [],
      [makeRunningSession("n1")]
    );
    const overlay: InventoryOverlay[] = [
      { logicalId: "alpha", startupStatus: "ready", canonicalSessionName: mintSessionName("r01-alpha"), restoreOutcome: "n-a" },
    ];
    const result = projectRigToGraph(input, overlay);
    expect(must(result.nodes[0]).data.agentActivity).toBeNull();
  });

  it("projects currentQitems onto running nodes when overlay carries them", () => {
    const input = makeRig(
      [{ id: "n1", logicalId: "alpha", role: "worker" }],
      [],
      [makeRunningSession("n1")]
    );
    const overlay: InventoryOverlay[] = [
      {
        logicalId: "alpha",
        startupStatus: "ready",
        canonicalSessionName: mintSessionName("r01-alpha"),
        restoreOutcome: "n-a",
        agentActivity: RUNNING_ACTIVITY,
        currentQitems: [
          { qitemId: mintQitemId("qitem-20260504001234-aaaa1111"), bodyExcerpt: "Audit row 1", tier: "mode2" },
          { qitemId: mintQitemId("qitem-20260504001235-bbbb2222"), bodyExcerpt: "Phase A R1", tier: null },
        ],
      },
    ];
    const result = projectRigToGraph(input, overlay);
    const data = must(result.nodes[0]).data;
    expect(data.currentQitems).toHaveLength(2);
    expect(must(data.currentQitems?.[0]).qitemId).toBe("qitem-20260504001234-aaaa1111");
    expect(must(data.currentQitems?.[0]).tier).toBe("mode2");
  });

  it("projects slice 15 terminal/work primitives onto running nodes when overlay carries them", () => {
    const input = makeRig(
      [{ id: "n1", logicalId: "alpha", role: "worker" }],
      [],
      [makeRunningSession("n1")]
    );
    const overlay: InventoryOverlay[] = [
      {
        logicalId: "alpha",
        startupStatus: "ready",
        canonicalSessionName: mintSessionName("r01-alpha"),
        restoreOutcome: "n-a",
        terminalActive: true,
        hasAssignedWork: true,
        assignedWorkCount: 4,
        pendingWorkCount: 1,
        inProgressWorkCount: 2,
        blockedWorkCount: 1,
      },
    ];
    const result = projectRigToGraph(input, overlay);
    const data = must(result.nodes[0]).data;
    expect(data.terminalActive).toBe(true);
    expect(data.hasAssignedWork).toBe(true);
    expect(data.assignedWorkCount).toBe(4);
    expect(data.pendingWorkCount).toBe(1);
    expect(data.inProgressWorkCount).toBe(2);
    expect(data.blockedWorkCount).toBe(1);
  });

  it("defaults currentQitems to [] when overlay omits them", () => {
    const input = makeRig(
      [{ id: "n1", logicalId: "alpha", role: "worker" }],
      [],
      [makeRunningSession("n1")]
    );
    const overlay: InventoryOverlay[] = [
      { logicalId: "alpha", startupStatus: "ready", canonicalSessionName: mintSessionName("r01-alpha"), restoreOutcome: "n-a" },
    ];
    const result = projectRigToGraph(input, overlay);
    expect(must(result.nodes[0]).data.currentQitems).toEqual([]);
  });

  it("pod group nodes carry null/empty defaults (no inventory mapping)", () => {
    const pod: Pod = {
      id: "pod-1",
      rigId: mintRigId("rig-1"),
      namespace: "demo-ns",
      label: "demo",
      summary: null,
      continuityPolicyJson: null,
      createdAt: timeTextOf("2026-05-04"),
    };
    const input = {
      ...makeRig(
        [{ id: "n1", logicalId: "alpha", role: "worker" }],
        [],
        [makeRunningSession("n1")]
      ),
      // Attach pod by mutating the synthesized node:
    };
    must(input.nodes[0]).podId = pod.id;
    input.pods = [pod];
    const result = projectRigToGraph(input);
    const podNode = result.nodes.find((n) => n.id.startsWith("pod-"));
    expect(podNode).toBeDefined();
    expect(must(podNode).data.agentActivity).toBeNull();
    expect(must(podNode).data.currentQitems).toEqual([]);
    expect(must(podNode).data.contextTotalInputTokens).toBeNull();
    expect(must(podNode).data.contextTotalOutputTokens).toBeNull();
  });

  it("multiple nodes with mixed activity states project independently", () => {
    const input = makeRig(
      [
        { id: "n1", logicalId: "alpha" },
        { id: "n2", logicalId: "beta" },
        { id: "n3", logicalId: "gamma" },
      ],
      [],
      [makeRunningSession("n1"), makeRunningSession("n2"), makeRunningSession("n3")]
    );
    const overlay: InventoryOverlay[] = [
      { logicalId: "alpha", startupStatus: "ready", canonicalSessionName: mintSessionName("r01-alpha"), restoreOutcome: "n-a", agentActivity: RUNNING_ACTIVITY },
      { logicalId: "beta", startupStatus: "ready", canonicalSessionName: mintSessionName("r01-beta"), restoreOutcome: "n-a", agentActivity: { ...RUNNING_ACTIVITY, state: "needs_input", reason: "approval_pending" } },
      { logicalId: "gamma", startupStatus: "ready", canonicalSessionName: mintSessionName("r01-gamma"), restoreOutcome: "n-a", agentActivity: { ...RUNNING_ACTIVITY, state: "idle", reason: "idle_prompt" } },
    ];
    const result = projectRigToGraph(input, overlay);
    const states = result.nodes
      .filter((n) => n.type === "rigNode")
      .map((n) => n.data.agentActivity?.state);
    expect(states).toEqual(["running", "needs_input", "idle"]);
  });
});

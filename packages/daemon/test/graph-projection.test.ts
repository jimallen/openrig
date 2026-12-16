import { timeTextOf } from "../src/domain/time-values.js";
import { describe, it, expect } from "vitest";
import { projectRigToGraph } from "../src/domain/graph-projection.js";
import type { RigGraphInput } from "../src/domain/graph-projection.js";
import type { Pod, RigWithRelations, Session } from "../src/domain/types.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

function makeRig(
  nodes: { id: string; logicalId: string; role?: string; runtime?: string; bindingTmux?: string }[],
  edges: { id: string; sourceId: string; targetId: string; kind: string }[] = [],
  sessions: Session[] = [],
  pods: Pod[] = []
): RigGraphInput {
  const rig: RigWithRelations = {
    rig: { id: mintRigId("rig-1"), name: "r01", createdAt: timeTextOf("2026-03-23"), updatedAt: timeTextOf("2026-03-23") },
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
      createdAt: timeTextOf("2026-03-23"),
      binding: n.bindingTmux
        ? {
            id: `bind-${n.id}`,
            nodeId: mintNodeId(n.id),
            tmuxSession: mintSessionName(n.bindingTmux),
            tmuxWindow: null,
            tmuxPane: null,
            updatedAt: timeTextOf("2026-03-23"),
          }
        : null,
    })),
    edges: edges.map((e) => ({
      id: e.id,
      rigId: mintRigId("rig-1"),
      sourceId: mintNodeId(e.sourceId),
      targetId: mintNodeId(e.targetId),
      kind: e.kind,
      createdAt: timeTextOf("2026-03-23"),
    })),
  };
  return { ...rig, sessions, pods };
}

function makeSession(nodeId: string, status: string, createdAt: string): Session {
  return {
    id: `sess-${nodeId}-${createdAt}`,
    nodeId: mintNodeId(nodeId),
    sessionName: mintSessionName(`r01-${nodeId}`),
    status,
    resumeType: null,
    resumeToken: null,
    restorePolicy: "resume_if_possible",
    lastSeenAt: null,
    createdAt: timeTextOf(createdAt),
    origin: "launched",
    startupStatus: "ready",
    startupCompletedAt: null,
  };
}

describe("projectRigToGraph", () => {
  it("3 nodes + 2 edges -> correct React Flow shape", () => {
    const input = makeRig(
      [
        { id: "n1", logicalId: "orchestrator", role: "orchestrator" },
        { id: "n2", logicalId: "worker-a", role: "worker" },
        { id: "n3", logicalId: "worker-b", role: "worker" },
      ],
      [
        { id: "e1", sourceId: "n1", targetId: "n2", kind: "delegates_to" },
        { id: "e2", sourceId: "n1", targetId: "n3", kind: "delegates_to" },
      ]
    );

    const result = projectRigToGraph(input);
    expect(result.nodes).toHaveLength(3);
    expect(result.edges).toHaveLength(2);
  });

  it("empty rig -> { nodes: [], edges: [] }", () => {
    const input = makeRig([], []);
    const result = projectRigToGraph(input);
    expect(result.nodes).toEqual([]);
    expect(result.edges).toEqual([]);
  });

  it("all nodes have type: 'rigNode'", () => {
    const input = makeRig([
      { id: "n1", logicalId: "a" },
      { id: "n2", logicalId: "b" },
    ]);
    const result = projectRigToGraph(input);
    for (const node of result.nodes) {
      expect(node.type).toBe("rigNode");
    }
  });

  it("deterministic layout: 3-node rig has exact positions", () => {
    const input = makeRig([
      { id: "n1", logicalId: "a" },
      { id: "n2", logicalId: "b" },
      { id: "n3", logicalId: "c" },
    ]);

    const result = projectRigToGraph(input);
    expect(must(result.nodes[0]).position).toEqual({ x: 0, y: 0 });
    expect(must(result.nodes[1]).position).toEqual({ x: 0, y: 200 });
    expect(must(result.nodes[2]).position).toEqual({ x: 0, y: 400 });
  });

  it("node with binding -> binding data in node.data", () => {
    const input = makeRig([
      { id: "n1", logicalId: "worker", bindingTmux: "r01-worker" },
    ]);

    const result = projectRigToGraph(input);
    const data = must(result.nodes[0]).data;
    expect(data.binding).not.toBeNull();
    expect(must(data.binding).tmuxSession).toBe("r01-worker");
  });

  it("node without binding -> binding: null in node.data", () => {
    const input = makeRig([{ id: "n1", logicalId: "worker" }]);

    const result = projectRigToGraph(input);
    const data = must(result.nodes[0]).data;
    expect(data).toHaveProperty("binding");
    expect(data.binding).toBeNull();
  });

  it("RF node.id === nodes.id, edge.source === sourceId, edge.target === targetId", () => {
    const input = makeRig(
      [
        { id: "node-abc", logicalId: "a" },
        { id: "node-xyz", logicalId: "b" },
      ],
      [{ id: "edge-1", sourceId: "node-abc", targetId: "node-xyz", kind: "delegates_to" }]
    );

    const result = projectRigToGraph(input);
    expect(must(result.nodes[0]).id).toBe("node-abc");
    expect(must(result.nodes[1]).id).toBe("node-xyz");
    expect(must(result.edges[0]).source).toBe("node-abc");
    expect(must(result.edges[0]).target).toBe("node-xyz");
  });

  it("edge label matches edge kind", () => {
    const input = makeRig(
      [
        { id: "n1", logicalId: "a" },
        { id: "n2", logicalId: "b" },
      ],
      [{ id: "e1", sourceId: "n1", targetId: "n2", kind: "can_observe" }]
    );

    const result = projectRigToGraph(input);
    expect(must(result.edges[0]).label).toBe("can_observe");
  });

  it("session status included in node.data (latest by createdAt)", () => {
    const input = makeRig(
      [{ id: "n1", logicalId: "worker" }],
      [],
      [makeSession("n1", "running", "2026-03-23T01:00:00")]
    );

    const result = projectRigToGraph(input);
    expect(must(result.nodes[0]).data.status).toBe("running");
  });

  it("node with multiple sessions -> latest by createdAt wins", () => {
    const input = makeRig(
      [{ id: "n1", logicalId: "worker" }],
      [],
      [
        makeSession("n1", "exited", "2026-03-23T01:00:00"),
        makeSession("n1", "running", "2026-03-23T02:00:00"),
      ]
    );

    const result = projectRigToGraph(input);
    expect(must(result.nodes[0]).data.status).toBe("running");
  });

  it("node with no session -> node.data.status = null", () => {
    const input = makeRig([{ id: "n1", logicalId: "worker" }]);

    const result = projectRigToGraph(input);
    expect(must(result.nodes[0]).data).toHaveProperty("status");
    expect(must(result.nodes[0]).data.status).toBeNull();
  });

  // workspaces-fmfe (CoS, 2026-11-21: "one state for one seat"): this row used to pin startupStatus null for a non-running
  // session, so the web UI would not show a stale READY. The node route (GET /api/rigs/:id/nodes) never cleared it, so the two
  // routes disagreed about one seat, and the graph re-derived its own down-rank on the raw registry row: a seat whose session
  // was gone read "running" + attention_required (a blocked launch, ✕) on the graph and detached (○) in the TUI's table. The
  // graph now serves the node route's state as given (the overlay is getNodeInventory's entries). The cost, accepted by the
  // CoS: the web UI's detail panel can show the stored startup label (e.g. "Ready") beside a non-running status.
  it("a non-running seat's startupStatus and session status are the node route's, as given (one state for one seat)", () => {
    const input = makeRig(
      [{ id: "n1", logicalId: "worker", runtime: "claude-code" }],
      [],
      [makeSession("n1", "exited", "2026-03-23T02:00:00")]
    );

    const overlay = [
      { logicalId: "worker", startupStatus: "ready" as const, sessionStatus: "exited", canonicalSessionName: mintSessionName("worker@test-rig"), restoreOutcome: "n-a" },
    ];

    const result = projectRigToGraph(input, overlay);
    expect(must(result.nodes[0]).data.status).toBe("exited");
    expect(must(result.nodes[0]).data.startupStatus).toBe("ready");
  });

  it("the session status is the node route's, not the registry row: a confirmed-missing session reads detached (workspaces-fmfe)", () => {
    const input = makeRig(
      [{ id: "n1", logicalId: "worker", runtime: "claude-code" }],
      [],
      [makeSession("n1", "running", "2026-03-23T02:00:00")]
    );
    const overlay = [
      { logicalId: "worker", startupStatus: "ready" as const, sessionStatus: "detached", canonicalSessionName: mintSessionName("worker@test-rig"), restoreOutcome: "n-a" },
    ];
    const result = projectRigToGraph(input, overlay);
    expect(must(result.nodes[0]).data.status).toBe("detached");
    expect(must(result.nodes[0]).data.startupStatus).toBe("ready");
  });

  // NS-T12: enriched fields
  it("enriched fields include startupStatus, canonicalSessionName, podId, restoreOutcome from overlay", () => {
    const input = makeRig(
      [{ id: "n1", logicalId: "dev.impl", runtime: "claude-code" }],
      [],
      [makeSession("n1", "running", "2026-03-23T03:00:00")]
    );

    const overlay = [
      { logicalId: "dev.impl", startupStatus: "ready" as const, canonicalSessionName: mintSessionName("dev-impl@test-rig"), restoreOutcome: "resumed" },
    ];

    const result = projectRigToGraph(input, overlay);
    const node = result.nodes.find((n) => n.data.logicalId === "dev.impl");
    expect(node).toBeDefined();
    expect(must(node).data.startupStatus).toBe("ready");
    expect(must(node).data.canonicalSessionName).toBe("dev-impl@test-rig");
    expect(must(node).data.restoreOutcome).toBe("resumed");
  });

  // NS-T12: pod group nodes
  it("creates React Flow group nodes for pods", () => {
    const input = makeRig([
      { id: "n1", logicalId: "dev.impl", runtime: "claude-code" },
      { id: "n2", logicalId: "dev.qa", runtime: "codex" },
    ], [], [], [
      {
        id: "dev",
        namespace: "dev",
        rigId: mintRigId("rig-1"),
        label: "Implementation",
        summary: null,
        continuityPolicyJson: null,
        createdAt: timeTextOf("2026-03-23"),
      },
    ]);
    // Add podId to nodes
    must(input.nodes[0]).podId = "dev";
    must(input.nodes[1]).podId = "dev";

    const result = projectRigToGraph(input);
    const groupNode = result.nodes.find((n) => n.id === "pod-dev");
    expect(groupNode).toBeDefined();
    expect(must(groupNode).type).toBe("podGroup");
    expect(must(groupNode).data.podLabel).toBe("Implementation");
    expect(must(groupNode).data.podNamespace).toBe("dev");
    expect(must(groupNode).data.logicalId).toBe("dev");

    // Child nodes should have parentId and podId in data
    const childNodes = result.nodes.filter((n) => n.parentId === "pod-dev");
    expect(childNodes).toHaveLength(2);
    expect(must(childNodes[0]).data.podId).toBe("dev");
    expect(must(childNodes[0]).data.podNamespace).toBe("dev");
  });

  // NS-T03: nodeKind derived from runtime
  it("nodeKind is 'infrastructure' for terminal runtime, 'agent' otherwise", () => {
    const input = makeRig([
      { id: "n1", logicalId: "impl", runtime: "claude-code" },
      { id: "n2", logicalId: "server", runtime: "terminal" },
      { id: "n3", logicalId: "qa", runtime: "codex" },
    ]);

    const result = projectRigToGraph(input);
    expect(must(result.nodes[0]).data.nodeKind).toBe("agent");
    expect(must(result.nodes[1]).data.nodeKind).toBe("infrastructure");
    expect(must(result.nodes[2]).data.nodeKind).toBe("agent");
  });

  // Task 7: graph projection includes spec hint fields
  it("node data includes resolvedSpecName and profile from node", () => {
    const input = makeRig([
      { id: "n1", logicalId: "impl", runtime: "claude-code" },
    ]);
    // Manually set spec fields on the node (makeRig doesn't include them)
    must(input.nodes[0]).resolvedSpecName = "impl-agent";
    must(input.nodes[0]).profile = "default";

    const result = projectRigToGraph(input);
    expect(must(result.nodes[0]).data.resolvedSpecName).toBe("impl-agent");
    expect(must(result.nodes[0]).data.profile).toBe("default");
  });

  it("node data includes edgeCount reflecting connected edges", () => {
    const input = makeRig(
      [
        { id: "n1", logicalId: "impl" },
        { id: "n2", logicalId: "qa" },
        { id: "n3", logicalId: "lead" },
      ],
      [
        { id: "e1", sourceId: "n1", targetId: "n2", kind: "delegates_to" },
        { id: "e2", sourceId: "n3", targetId: "n1", kind: "reports_to" },
      ],
    );

    const result = projectRigToGraph(input);
    const implNode = must(result.nodes.find((n) => n.data.logicalId === "impl"));
    const qaNode = must(result.nodes.find((n) => n.data.logicalId === "qa"));
    const leadNode = must(result.nodes.find((n) => n.data.logicalId === "lead"));

    expect(implNode.data.edgeCount).toBe(2); // source of e1, target of e2
    expect(qaNode.data.edgeCount).toBe(1);   // target of e1
    expect(leadNode.data.edgeCount).toBe(1);  // source of e2
  });

  it("node data defaults resolvedSpecName/profile to null when not set", () => {
    const input = makeRig([{ id: "n1", logicalId: "impl" }]);

    const result = projectRigToGraph(input);
    expect(must(result.nodes[0]).data.resolvedSpecName).toBeNull();
    expect(must(result.nodes[0]).data.profile).toBeNull();
    expect(must(result.nodes[0]).data.edgeCount).toBe(0);
  });

  // Task 7: canonicalSessionName uses overlay (binding) first, then newest session by ULID
  it("canonicalSessionName prefers overlay over newest session", () => {
    const input = makeRig(
      [{ id: "n1", logicalId: "impl", bindingTmux: "impl@rig" }],
      [],
      [
        makeSession("n1", "running", "2026-04-01T00:00:00Z"),
        makeSession("n1", "running", "2026-04-02T00:00:00Z"),
      ],
    );

    // Overlay provides the canonical name (from binding tmuxSession)
    const overlay = [{ logicalId: "impl", startupStatus: "ready" as const, canonicalSessionName: mintSessionName("impl@rig-overlay"), restoreOutcome: "n-a" }];
    const result = projectRigToGraph(input, overlay);

    expect(must(result.nodes[0]).data.canonicalSessionName).toBe("impl@rig-overlay");
  });

  it("canonicalSessionName falls back to newest session when no overlay", () => {
    const input = makeRig(
      [{ id: "n1", logicalId: "impl" }],
      [],
      [
        makeSession("n1", "running", "2026-04-01T00:00:00Z"),
        // Higher ULID-like ID (later date → higher string sort)
        { ...makeSession("n1", "running", "2026-04-02"), sessionName: mintSessionName("r01-impl-latest") },
      ],
    );

    const result = projectRigToGraph(input);
    // Falls back to latest session by ULID (highest id string)
    expect(must(result.nodes[0]).data.canonicalSessionName).toBe("r01-impl-latest");
  });

  // workspaces-wu6q: the graph serves each seat's status as the node route decided it (the one rule, seat-status.ts), so a reader draws that
  // status instead of re-deriving it from the raw fields.
  it("node data carries the served seatStatus from the overlay, and null when the overlay has none", () => {
    const input = makeRig([{ id: "n1", logicalId: "impl" }, { id: "n2", logicalId: "qa" }], [], []);
    const seatStatus = { status: "held" as const, reason: "waiting on a pick", decidedBy: "the seat's held reason (a node.held event)" };
    const overlay = [
      { logicalId: "impl", startupStatus: "ready" as const, canonicalSessionName: null, restoreOutcome: "n-a", seatStatus },
      { logicalId: "qa", startupStatus: "ready" as const, canonicalSessionName: null, restoreOutcome: "n-a" },
    ];
    const result = projectRigToGraph(input, overlay);
    const byName = new Map(result.nodes.map((n) => [n.data.logicalId, n.data.seatStatus]));
    expect(byName.get("impl")).toEqual(seatStatus);
    expect(byName.get("qa")).toBeNull();
  });
});

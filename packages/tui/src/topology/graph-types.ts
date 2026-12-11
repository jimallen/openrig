// SPIKE (topology-render-style, feeds OPR.0.5.0.17) — narrow TUI-side read
// shape of the EXISTING `GET /api/rigs/:id/graph` projection (R7: two
// renderers over ONE projection; no new data, no new telemetry). Field names
// match the daemon's serialized ReactFlowGraph verbatim — see
// packages/daemon/src/domain/graph-projection.ts (RFNode/RFEdge) and the
// captured sample spike/real-graph-v-openrig-build.json.
export interface GraphNodeData {
  logicalId: string;
  podNamespace?: string | null | undefined;
  podLabel?: string | null;
  runtime: string | null;
  model: string | null;
  /** latest session status verbatim (null = no session) */
  status: string | null;
  nodeKind: "agent" | "infrastructure";
  startupStatus: "pending" | "ready" | "attention_required" | "failed" | null;
  /** workspaces-k3qe: the startup status as recorded, before the identity down-rank (seat-launch.ts). */
  storedStartupStatus?: "pending" | "ready" | "attention_required" | "failed" | null | undefined;
  /** The seat's identity verdict as the node route serves it. */
  identityVerdict?: { verdict?: string; reason?: string | null } | null;
  contextUsedPercentage: number | null;
  agentActivity?: { state?: string } | null;
  terminalActive?: boolean | null;
  heldReason?: string | null;
  /** workspaces-wu6q: the seat's status as the daemon decided it (seat-status.ts); absent from an older daemon, which reads as status_unread */
  seatStatus?: { status?: string; reason?: string | null; decidedBy?: string | null } | null | undefined;
  canonicalSessionName?: string | null;
}

export interface GraphNode {
  id: string;
  /** "podGroup" (pod container) or "rigNode" (agent/infrastructure seat) */
  type: string;
  parentId?: string;
  data: GraphNodeData;
}

export interface GraphEdge {
  id: string;
  /** node ids (NOT logicalIds) — join through GraphNode.id */
  source: string;
  target: string;
  /** the served edge KIND string (e.g. delegates_to) — the daemon serializes
   * it under `label`; the spike renders it as line COLOR, never as text */
  label: string;
}

export interface RigGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

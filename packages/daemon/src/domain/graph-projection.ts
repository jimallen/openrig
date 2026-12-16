import type { RigWithRelations, Session, Binding, Pod } from "./types.js";
import type { SeatIdentityVerdict } from "./seat/ports.js";
import type { SeatStatus } from "./seat-status.js";
import type { AgentActivity } from "./agent-activity.js";
import type { QitemId } from "./qitem-id.js";
import type { RigId } from "./rig-id.js";
import type { SessionName } from "./session-name.js";

export interface RigGraphInput extends RigWithRelations {
  sessions: Session[];
  pods?: Pod[];
}

export interface CurrentQitemSummary {
  qitemId: QitemId;
  bodyExcerpt: string;
  tier: string | null;
}

interface RFNodeData {
  logicalId: string;
  podLabel?: string | null;
  podNamespace?: string | null;
  rigId: RigId;
  role: string | null;
  runtime: string | null;
  model: string | null;
  status: string | null;
  binding: Binding | null;
  nodeKind: "agent" | "infrastructure";
  startupStatus: "pending" | "ready" | "attention_required" | "failed" | null;
  /** workspaces-k3qe: the startup status as recorded, before the identity down-rank (the node route's storedStartupStatus). A
   *  launch that did not complete is this one at attention_required; startupStatus alone cannot tell it from a running seat
   *  whose pane does not match its identity. */
  storedStartupStatus: "pending" | "ready" | "attention_required" | "failed" | null;
  canonicalSessionName: SessionName | null;
  podId: string | null;
  restoreOutcome: string;
  // OPR.0.4.3.06 — challenge-verified orientation, distinct from startupStatus.
  oriented: string;
  resumeToken?: string | null;
  resolvedSpecName: string | null;
  profile: string | null;
  edgeCount: number;
  contextUsedPercentage: number | null;
  contextFresh: boolean;
  contextAvailability: string;
  contextTotalInputTokens: number | null;
  contextTotalOutputTokens: number | null;
  agentActivity?: AgentActivity | null;
  currentQitems?: CurrentQitemSummary[];
  terminalActive?: boolean | null | undefined;
  hasAssignedWork?: boolean;
  assignedWorkCount?: number;
  pendingWorkCount?: number;
  inProgressWorkCount?: number;
  blockedWorkCount?: number;
  /** OPR.0.4.3.19 — liveness identity verdict threaded through so the graph
   *  surfaces the same non-green mismatch/missing evidence as node inventory. */
  identityVerdict?: SeatIdentityVerdict | null;
  heldReason?: string | null;
  /** workspaces-wu6q: served as decided by seat-status.ts; null when the overlay carried none. */
  seatStatus?: SeatStatus | null;
}

interface RFNode {
  id: string;
  type: string;
  position: { x: number; y: number };
  data: RFNodeData;
  parentId?: string | undefined;
}

interface RFEdge {
  id: string;
  source: string;
  target: string;
  label: string;
}

export interface ReactFlowGraph {
  nodes: RFNode[];
  edges: RFEdge[];
}

const VERTICAL_SPACING = 200;

export interface InventoryOverlay {
  logicalId: string;
  /** workspaces-fmfe: the node route's session status (getNodeInventory's sessionStatus: "detached" for a session confirmed
   *  missing). Absent = the registry row's status. */
  sessionStatus?: string | null;
  startupStatus: "pending" | "ready" | "attention_required" | "failed" | null;
  /** workspaces-k3qe: the node route's storedStartupStatus (before the identity down-rank). Absent = the registry row's. */
  storedStartupStatus?: "pending" | "ready" | "attention_required" | "failed" | null;
  canonicalSessionName: SessionName | null;
  restoreOutcome: string;
  oriented?: string;
  contextUsedPercentage?: number | null;
  contextFresh?: boolean;
  contextAvailability?: string;
  contextTotalInputTokens?: number | null;
  contextTotalOutputTokens?: number | null;
  agentActivity?: AgentActivity | null | undefined;
  currentQitems?: CurrentQitemSummary[];
  terminalActive?: boolean | null | undefined;
  hasAssignedWork?: boolean;
  assignedWorkCount?: number;
  pendingWorkCount?: number;
  inProgressWorkCount?: number;
  blockedWorkCount?: number;
  identityVerdict?: SeatIdentityVerdict | null;
  heldReason?: string | null;
  /** workspaces-wu6q: the seat's status as the node route decided it (seat-status.ts, the one rule). Absent = the route did not serve one. */
  seatStatus?: SeatStatus | null;
}

export function projectRigToGraph(input: RigGraphInput, inventoryOverlay?: InventoryOverlay[]): ReactFlowGraph {
  const { nodes: rigNodes, edges: rigEdges, sessions, pods = [] } = input;
  const overlayMap = new Map((inventoryOverlay ?? []).map((o) => [o.logicalId, o]));
  const podLabelById = new Map(pods.map((pod) => [pod.id, pod.label]));
  const podNamespaceById = new Map(pods.map((pod) => [pod.id, pod.namespace]));

  // Collect unique pods for group nodes
  const podNodes: Map<string, string[]> = new Map(); // podId → node IDs

  const nodes: RFNode[] = rigNodes.map((node, index) => {
    // Find latest session for this node by ULID ordering (max session.id)
    const nodeSessions = sessions.filter((s) => s.nodeId === node.id);
    const latestSession = nodeSessions.length > 0
      ? nodeSessions.reduce((latest, s) => s.id > latest.id ? s : latest)
      : null;

    const overlay = overlayMap.get(node.logicalId);
    // workspaces-fmfe (CoS: one state for one seat): the seat's session and startup status are the node route's, taken from
    // the overlay as given. The overlay IS getNodeInventory's entries (rigs.ts), whose derivation already turns a confirmed-
    // missing session into "detached" and down-ranks a running session with a mismatch/pane_missing verdict to
    // attention_required (OPR.0.4.3.19: the UI ring stays non-green). This projection used to keep its own copy of that
    // down-rank, applied to the raw registry row, so a seat whose session was gone read "running" + attention_required here
    // and detached on the node route. With no overlay (no inventory read) the registry row is all there is, as before.
    const sessionStatus = overlay?.sessionStatus !== undefined ? overlay.sessionStatus : (latestSession ? latestSession.status : null);
    const effectiveStartupStatus: RFNodeData["startupStatus"] = overlay
      ? overlay.startupStatus
      : latestSession?.status === "running" ? (latestSession.startupStatus ?? null) : null;

    // Track pods
    if (node.podId) {
      const existing = podNodes.get(node.podId);
      if (existing) existing.push(node.id);
      else podNodes.set(node.podId, [node.id]);
    }

    return {
      id: node.id,
      type: "rigNode",
      position: { x: 0, y: index * VERTICAL_SPACING },
      parentId: node.podId ? `pod-${node.podId}` : undefined,
      data: {
        logicalId: node.logicalId,
        podLabel: node.podId ? (podLabelById.get(node.podId) ?? null) : null,
        podNamespace: node.podId ? (podNamespaceById.get(node.podId) ?? null) : null,
        rigId: node.rigId,
        role: node.role,
        runtime: node.runtime,
        model: node.model,
        effort: node.effort ?? null,
        status: sessionStatus,
        binding: node.binding,
        nodeKind: node.runtime === "terminal" ? "infrastructure" : "agent",
        startupStatus: effectiveStartupStatus,
        storedStartupStatus: overlay?.storedStartupStatus !== undefined
          ? overlay.storedStartupStatus
          : latestSession?.status === "running" ? (latestSession.startupStatus ?? null) : null,
        canonicalSessionName: overlay?.canonicalSessionName ?? latestSession?.sessionName ?? null,
        podId: node.podId ?? null,
        restoreOutcome: overlay?.restoreOutcome ?? "n-a",
        oriented: overlay?.oriented ?? "n-a",
        resumeToken: latestSession?.resumeToken ?? null,
        resolvedSpecName: node.resolvedSpecName ?? null,
        profile: node.profile ?? null,
        edgeCount: rigEdges.filter((e) => e.sourceId === node.id || e.targetId === node.id).length,
        contextUsedPercentage: overlay?.contextUsedPercentage ?? null,
        contextFresh: overlay?.contextFresh ?? false,
        contextAvailability: overlay?.contextAvailability ?? "unknown",
        contextTotalInputTokens: overlay?.contextTotalInputTokens ?? null,
        contextTotalOutputTokens: overlay?.contextTotalOutputTokens ?? null,
        agentActivity: overlay?.agentActivity ?? null,
        currentQitems: overlay?.currentQitems ?? [],
        terminalActive: overlay?.terminalActive,
        hasAssignedWork: overlay?.hasAssignedWork ?? false,
        assignedWorkCount: overlay?.assignedWorkCount ?? 0,
        pendingWorkCount: overlay?.pendingWorkCount ?? 0,
        inProgressWorkCount: overlay?.inProgressWorkCount ?? 0,
        blockedWorkCount: overlay?.blockedWorkCount ?? 0,
        identityVerdict: overlay?.identityVerdict ?? null,
        heldReason: overlay?.heldReason ?? null,
        seatStatus: overlay?.seatStatus ?? null,
      },
    };
  });

  // Create pod group nodes
  const groupNodes: RFNode[] = [];
  for (const [podId] of podNodes) {
    groupNodes.push({
      id: `pod-${podId}`,
      type: "podGroup",
      position: { x: 0, y: 0 },
      data: {
        logicalId: podNamespaceById.get(podId) ?? podId,
        podLabel: podLabelById.get(podId) ?? podId,
        podNamespace: podNamespaceById.get(podId) ?? podId,
        rigId: input.rig.id,
        role: null,
        runtime: null,
        model: null,
        status: null,
        binding: null,
        nodeKind: "agent",
        startupStatus: null,
        storedStartupStatus: null,
        canonicalSessionName: null,
        podId,
        restoreOutcome: "n-a",
        oriented: "n-a",
        resumeToken: null,
        resolvedSpecName: null,
        profile: null,
        edgeCount: 0,
        contextUsedPercentage: null,
        contextFresh: false,
        contextAvailability: "unknown",
        contextTotalInputTokens: null,
        contextTotalOutputTokens: null,
        agentActivity: null,
        currentQitems: [],
        terminalActive: null,
        hasAssignedWork: false,
        assignedWorkCount: 0,
        pendingWorkCount: 0,
        inProgressWorkCount: 0,
        blockedWorkCount: 0,
        identityVerdict: null,
        heldReason: null,
      },
    });
  }

  const edges: RFEdge[] = rigEdges.map((edge) => ({
    id: edge.id,
    source: edge.sourceId,
    target: edge.targetId,
    label: edge.kind,
  }));

  return { nodes: [...groupNodes, ...nodes], edges };
}

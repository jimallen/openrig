import type { LogicalId } from "./logical-id.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";
// OF-221: who is a rig's Chief of Staff? No such resolver existed; the recovery-owner resolver answers a different question (who orchestrates THIS seat).
// Pure domain core: reads Rig aggregate topology facts through the `RigTopologyFacts` outbound port. No adapter, SQLite handle, or queue import.
//
// The rule (Jim, 2026-11-04, from of221-design.md section 2):
//   1. exactly one node of the rig declares `role = 'chief-of-staff'` (the seat-side role a spec may carry; no live spec declares it yet), else
//   2. exactly one node whose `agent_ref` names the chief-of-staff agent (OF-238: rigs built the way Jim builds them declare no role; exec.cos carries
//      `local:../../agents/chief-of-staff`), matched on the FINAL path segment exactly, else
//   3. exactly one node is the root of the rig's `delegates_to` edges (it delegates, and nothing delegates to it), else
//   4. none, with the reason. Nothing is guessed: several roots (the kernel has two) or none is "no Chief of Staff", not a pick.
// The answer is the node's current canonical session: its newest session row.

export interface RigChiefOfStaffCandidateNode {
  readonly id: NodeId;
  readonly logicalId: LogicalId;
  readonly role: string | null;
  readonly agentRef: string | null;
}

export interface RigDelegationEdge {
  readonly sourceId: NodeId;
  readonly targetId: NodeId;
}

export interface RigChiefOfStaffTopology {
  readonly name: string;
  readonly archived: boolean;
  readonly nodes: readonly RigChiefOfStaffCandidateNode[];
  readonly delegatesToEdges: readonly RigDelegationEdge[];
}

/** Outbound port for reading a Rig aggregate's topology facts needed to resolve its Chief of Staff
 *  and address rig-scoped notices. Pure domain contract: no SQLite handle or snake_case row DTOs. */
export interface RigTopologyFacts {
  /** Read a rig's name, archive status, nodes, and `delegates_to` edges; null when no rig with `rigId` exists. */
  readRigTopology(rigId: RigId): RigChiefOfStaffTopology | null;
  /** Read a node's newest canonical session name (ordered by creation time desc, session id desc); null when none exists. */
  latestSessionNameOfNode(nodeId: NodeId): SessionName | null;
}

export const CHIEF_OF_STAFF_ROLE = "chief-of-staff";
/** The agent a Chief of Staff seat is made from (`agents/chief-of-staff` in the persona tree). */
export const CHIEF_OF_STAFF_AGENT = "chief-of-staff";

/** The last path segment of an agent ref (`local:../../agents/chief-of-staff`, `path:/x/agents/chief-of-staff/`), trailing slashes ignored; a ref with no
 *  slash (`local:chief-of-staff`) is taken after its scheme. Exact: `chief-of-staff-2` and `not-chief-of-staff` are other agents. */
export function agentRefSegment(ref: string): string {
  const trimmed = ref.trim().replace(/\/+$/, "");
  const afterSlash = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  return afterSlash.slice(afterSlash.lastIndexOf(":") + 1);
}

export type RigChiefOfStaff =
  | { ok: true; nodeId: NodeId; logicalId: LogicalId; session: string; basis: "declared_role" | "agent_ref" | "delegates_to_root" }
  | { ok: false; reason: string };

/** Code-unit ordering matching SQLite's default BINARY collation on `logical_id`. */
function compareByLogicalId(a: { readonly logicalId: LogicalId }, b: { readonly logicalId: LogicalId }): number {
  return a.logicalId < b.logicalId ? -1 : a.logicalId > b.logicalId ? 1 : 0;
}

export function rigChiefOfStaff(topology: RigTopologyFacts, rigId: RigId): RigChiefOfStaff {
  const rig = topology.readRigTopology(rigId);
  if (!rig) return { ok: false, reason: "no_rig" };
  if (rig.archived) return { ok: false, reason: "rig_archived" };

  const declared = rig.nodes
    .filter((n) => n.role === CHIEF_OF_STAFF_ROLE)
    .sort(compareByLogicalId);
  if (declared.length > 1) return { ok: false, reason: `several_declared: ${declared.map((n) => n.logicalId).join(", ")}` };

  let node: RigChiefOfStaffCandidateNode;
  let basis: "declared_role" | "agent_ref" | "delegates_to_root";
  const declaredNode = declared[0];
  if (declaredNode) {
    node = declaredNode;
    basis = "declared_role";
  } else {
    const byAgent = rig.nodes
      .filter((n) => n.agentRef !== null && agentRefSegment(n.agentRef) === CHIEF_OF_STAFF_AGENT)
      .sort(compareByLogicalId);
    if (byAgent.length > 1) {
      return { ok: false, reason: `several_by_agent_ref: ${byAgent.map((n) => n.logicalId).join(", ")}` };
    }
    const agentNode = byAgent[0];
    if (agentNode) {
      node = agentNode;
      basis = "agent_ref";
    } else {
      const delegatesOut: Set<NodeId> = new Set();
      const delegatesIn: Set<NodeId> = new Set();
      for (const edge of rig.delegatesToEdges) {
        delegatesOut.add(edge.sourceId);
        delegatesIn.add(edge.targetId);
      }
      const roots = rig.nodes
        .filter((n) => delegatesOut.has(n.id) && !delegatesIn.has(n.id))
        .sort(compareByLogicalId);
      if (roots.length > 1) return { ok: false, reason: `several_roots: ${roots.map((n) => n.logicalId).join(", ")}` };
      const rootNode = roots[0];
      if (!rootNode) return { ok: false, reason: "no_delegates_to_root" };
      node = rootNode;
      basis = "delegates_to_root";
    }
  }

  const session = topology.latestSessionNameOfNode(node.id);
  if (!session) return { ok: false, reason: `no_session: ${node.logicalId}` };
  return { ok: true, nodeId: node.id, logicalId: node.logicalId, session, basis };
}

import type { RigId } from "../rig-id.js";
import type { NodeId } from "../node-id.js";
import { storedInstantOf, type Instant } from "../time-values.js";
import type { SeatRow } from "./seat-occupant.js";
import type { SeatDirectory, SeatFate } from "./pump-ports.js";
import { absentTargetWasReplaced, legacyOriginalNode, legacyTargetFate, recordedTargetWasRemoved } from "./target-node.js";

/** Facts provided by the seat directory's persistence boundary. Failures are handled by that boundary. */
export interface SeatFateFacts {
  rows(seat: string): readonly SeatRow[];
  liveRigs(seat: string): readonly { id: RigId; name: string }[];
  rigHadSeat(id: RigId, seat: string): boolean;
  nodeOfGeneration(generation: string): NodeId | null;
  nodeExists(nodeId: NodeId): boolean;
  nodeCreatedAt(nodeId: NodeId): Instant | null;
}

const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const nullableText = (value: unknown): boolean => value === null || typeof value === "string";

/** Choose a fate only from coherent facts. A recorded target can disambiguate a name shared by live nodes. */
export function resolveSeatFate(seat: string, target: Parameters<SeatDirectory["fate"]>[1], facts: SeatFateFacts): SeatFate {
  if (target && ((target.generation !== null && !nonempty(target.generation)) || (target.acceptedAt !== null && (typeof target.acceptedAt !== "string" || storedInstantOf(target.acceptedAt) === null))
    || (target.previousOccupant !== undefined && !nullableText(target.previousOccupant))
    || (target.guardNodeId !== undefined && target.guardNodeId !== null && !nonempty(target.guardNodeId))
    || (target.admitted?.kind === "node" && !nonempty(target.admitted.nodeId)))) return { kind: "ambiguous" };
  const rows = facts.rows(seat);
  const ids: Set<string> = new Set();
  for (const row of rows) {
    if (!nonempty(row.nodeId) || !nonempty(row.rig) || !nullableText(row.archivedAt)
      || (row.archivedAt !== null && storedInstantOf(row.archivedAt) === null)
      || !nullableText(row.occupant) || !nullableText(row.conversation) || ids.has(row.nodeId)) return { kind: "ambiguous" };
    ids.add(row.nodeId);
  }
  const live = rows.filter(row => row.archivedAt === null);
  const liveRigs = live.length === 0 ? facts.liveRigs(seat) : [];
  if (liveRigs.some(rig => !nonempty(rig.id) || !nonempty(rig.name))) return { kind: "ambiguous" };
  const history = liveRigs.map(rig => ({ rig, hadSeat: facts.rigHadSeat(rig.id, seat) }));
  if (history.some(h => h.hadSeat) && history.some(h => !h.hadSeat)) return { kind: "ambiguous" };
  const removedRig = history.find(h => h.hadSeat)?.rig;
  if (removedRig) return { kind: "gone", reason: `seat ${seat} was removed from rig ${removedRig.name}`, removedFromRig: removedRig.name };
  const firstRow = rows[0];
  if (live.length === 0 && liveRigs.length === 0 && firstRow !== undefined) return { kind: "gone", reason: `rig ${firstRow.rig} is archived` };
  const singleLive = live.length === 1 ? live[0] : undefined;
  if (target) {
    const currentNode = singleLive ? singleLive.nodeId : null;
    if (target.admitted && target.admitted.kind !== "unrecorded") {
      if (target.admitted.kind === "node" && !nonempty(target.admitted.nodeId)) return { kind: "ambiguous" };
      if (absentTargetWasReplaced(target.admitted, live.length > 0)) return { kind: "removed", reason: `the node for ${seat} was not present at admission` };
      const originalExists = target.admitted.kind !== "node" || facts.nodeExists(target.admitted.nodeId);
      if (recordedTargetWasRemoved(target.admitted, currentNode, originalExists)) return { kind: "removed", reason: `the target node for ${seat} was replaced` };
    } else {
      const generationNode = target.generation === null ? null : facts.nodeOfGeneration(target.generation);
      const previousNode = target.previousOccupant && target.previousOccupant !== "unknown" ? facts.nodeOfGeneration(target.previousOccupant) : null;
      if ((generationNode !== null && !nonempty(generationNode)) || (previousNode !== null && !nonempty(previousNode))) return { kind: "ambiguous" };
      const originalNode = legacyOriginalNode(generationNode, previousNode, target.guardNodeId ?? null);
      const createdAt = currentNode === null ? null : facts.nodeCreatedAt(currentNode);
      if (currentNode !== null && createdAt === null) return { kind: "ambiguous" };
      const originalExists = originalNode !== null && facts.nodeExists(originalNode);
      const legacyFate = legacyTargetFate({ generation: target.generation, generationNode, originalNode, originalExists, currentNode,
        acceptedAt: target.acceptedAt, currentNodeCreatedAt: createdAt });
      if (legacyFate === "removed") return { kind: "removed", reason: `the target node for ${seat} was replaced` };
      if (legacyFate === "possibly_removed") return { kind: "removed", reason: `the node for ${seat} may have been replaced` };
    }
  }
  if (target?.admitted?.kind === "node") {
    const admittedNodeId = target.admitted.nodeId;
    const admitted = live.find(row => row.nodeId === admittedNodeId);
    if (admitted) return { kind: "live", occupantGeneration: admitted.occupant, conversation: admitted.conversation, nodeId: admitted.nodeId };
  }
  if (singleLive) return { kind: "live", occupantGeneration: singleLive.occupant, conversation: singleLive.conversation, nodeId: singleLive.nodeId };
  if (live.length > 1) return { kind: "ambiguous" };
  const firstLiveRig = liveRigs[0];
  if (firstLiveRig !== undefined) return { kind: "gone", reason: `no seat ${seat} in rig ${firstLiveRig.name}` };
  return { kind: "gone", reason: `no seat ${seat} exists` };
}

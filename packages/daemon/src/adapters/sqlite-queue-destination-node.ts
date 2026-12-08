// Shared SQLite anti-corruption helper for classifying recorded queue destination targets
// (workspaces-h54l / ldf4): decodes `destination_node_id` + `destination_node_recorded` into
// domain `TargetNode` and delegates every classification decision to the shared domain rules
// (`classifyDestinationNode` / `classifyDestinationNodeViaDirectory` / `isPriorNodeDestination`).
import type Database from "better-sqlite3";
import { nodeId as mintNodeId, type NodeId } from "../domain/node-id.js";
import {
  classifyDestinationNode,
  classifyDestinationNodeViaDirectory,
  isPriorNodeDestination,
  type DestinationNodeStatus,
} from "../domain/queue/queue-destination-node.js";
import type { GenerationNodeLookup, SeatDirectory } from "../domain/seat-messaging/pump-ports.js";
import { targetNode, type TargetNode } from "../domain/seat-messaging/target-node.js";
import { DbSeatDirectory } from "./sqlite-seat-directory-repository.js";

/** `classifyDestinationNodeViaDirectory` only classifies recorded targets (`node` / `noLocalNode`)
 *  and returns `"unrecorded"` immediately for legacy rows, so legacy generation lookup is never invoked. */
const RECORDED_TARGETS_ONLY_GENERATIONS: GenerationNodeLookup = { nodeOfGeneration: () => null };

export interface DestinationTargetColumns {
  readonly destination_node_id?: string | null;
  readonly destination_node_recorded?: number;
}

export function decodeQueueDestinationTarget(row: DestinationTargetColumns): TargetNode {
  if (row.destination_node_recorded === 1) {
    return row.destination_node_id ? targetNode.node(mintNodeId(row.destination_node_id)) : targetNode.noLocalNode();
  }
  return targetNode.unrecorded("legacy row");
}

export function queueItemsHasDestinationNodeColumns(db: Database.Database): boolean {
  try {
    const cols = new Set((db.prepare("PRAGMA table_info(queue_items)").all() as Array<{ name: string }>).map((row) => row.name));
    return cols.has("destination_node_id") && cols.has("destination_node_recorded");
  } catch {
    return false;
  }
}

export function dbHasSeatTopologyTables(db: Database.Database): boolean {
  try {
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('rigs', 'nodes', 'sessions')").all() as Array<{ name: string }>).map((row) => row.name),
    );
    return tables.has("rigs") && tables.has("nodes") && tables.has("sessions");
  } catch {
    return false;
  }
}

/**
 * Per-read cached predicate: returns true iff a queue row's recorded destination target belongs
 * to a prior (removed or replaced) node under the ldf4 domain rule.
 * Legacy unrecorded rows (`destination_node_recorded = 0`) and `no_local_node` (when still absent)
 * return false. When `liveNodeId` is passed, classifies directly against that live node; otherwise
 * resolves topology via `SeatDirectory` (`DbSeatDirectory` over `db`).
 */
export function createSqlitePriorNodeFilter(
  db: Database.Database,
  opts?: { readonly seatDirectory?: SeatDirectory },
): (destinationSession: string, row: DestinationTargetColumns, liveNodeId?: NodeId) => boolean {
  const directory = opts?.seatDirectory ?? (dbHasSeatTopologyTables(db) ? new DbSeatDirectory(db, RECORDED_TARGETS_ONLY_GENERATIONS) : null);
  const cache = new Map<string, DestinationNodeStatus>();
  return (destinationSession, row, liveNodeId) => {
    const target = decodeQueueDestinationTarget(row);
    if (target.kind === "unrecorded") return false;
    if (liveNodeId !== undefined) {
      const status = classifyDestinationNode(target, liveNodeId, target.kind === "node" && target.nodeId === liveNodeId);
      return isPriorNodeDestination(status);
    }
    if (directory === null) return false;
    const key = `${destinationSession}\0${target.kind}\0${target.kind === "node" ? target.nodeId : ""}`;
    let status = cache.get(key);
    if (status === undefined) {
      status = classifyDestinationNodeViaDirectory(directory, destinationSession, target);
      cache.set(key, status);
    }
    return isPriorNodeDestination(status);
  };
}

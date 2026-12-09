// workspaces-gy8r: OpenRig's own open work as a source of a seat's tasks. A queue row addressed to the seat that is pending, in progress or blocked
// (the rows `rig ps` counts as assigned work) represents it; the row's id is the task reference.
// workspaces-qygj: apply the ldf4 destination-node provenance rule (`classifyDestinationNode` / `isPriorNodeDestination`) so a replacement seat is not
// treated as represented by open rows addressed to its predecessor (or an absent seat before it existed), while legacy unrecorded rows still count.
import type Database from "better-sqlite3";
import { nodeId as mintNodeId, type NodeId } from "../domain/node-id.js";
import {
  classifyDestinationNode,
  classifyDestinationNodeViaDirectory,
  isPriorNodeDestination,
  type DestinationNodeStatus,
} from "../domain/queue/queue-destination-node.js";
import { ACTIVE_QUEUE_STATES } from "../domain/queue-repository.js";
import type { SeatDirectory } from "../domain/seat-messaging/pump-ports.js";
import { targetNode, type TargetNode } from "../domain/seat-messaging/target-node.js";
import { taskRef, type SeatTasks, type SeatTasksReading, type TaskRef, type TaskSeat } from "../domain/seat-tasks/seat-tasks.js";

/** How many open rows are read per seat: one is enough to represent a seat; a few name what it holds. */
export const QUEUE_TASKS_READ_LIMIT = 20;

export interface OpenQueueRows {
  openIdsFor(destinationSession: string, limit: number, liveNodeId?: NodeId): string[];
}

function decodeDestinationTarget(row: { destination_node_id: string | null; destination_node_recorded: number }): TargetNode {
  if (row.destination_node_recorded === 1) {
    return row.destination_node_id ? targetNode.node(mintNodeId(row.destination_node_id)) : targetNode.noLocalNode();
  }
  return targetNode.unrecorded("legacy row");
}

function tableHasDestinationNodeColumns(db: Database.Database): boolean {
  try {
    const cols = new Set((db.prepare("PRAGMA table_info(queue_items)").all() as Array<{ name: string }>).map((row) => row.name));
    return cols.has("destination_node_id") && cols.has("destination_node_recorded");
  } catch {
    return false;
  }
}

/** OpenQueueRows over the queue table: the ids of the rows addressed to a session that are pending, in progress or blocked (ACTIVE_QUEUE_STATES, the
 *  rows QueueRepository.countOpenFor counts), oldest first, at most `limit`, excluding rows whose recorded destination target belongs to a prior
 *  (removed or replaced) node when `liveNodeId` or `seatDirectory` is available. `limit` is applied after filtering so older prior-node rows never
 *  crowd out rows belonging to the current seat. Read-only. */
export function sqliteOpenQueueRows(db: Database.Database, seatDirectory?: SeatDirectory): OpenQueueRows {
  const hasDestinationNodeColumns = tableHasDestinationNodeColumns(db);
  const placeholders = ACTIVE_QUEUE_STATES.map(() => "?").join(", ");
  const selectLegacy = db.prepare(`SELECT qitem_id FROM queue_items WHERE destination_session = ? AND state IN (${placeholders}) ORDER BY ts_created, qitem_id LIMIT ?`);
  const selectWithNode = hasDestinationNodeColumns
    ? db.prepare(`SELECT qitem_id, destination_node_id, destination_node_recorded FROM queue_items WHERE destination_session = ? AND state IN (${placeholders}) ORDER BY ts_created, qitem_id`)
    : null;
  return {
    openIdsFor: (destinationSession, limit, liveNodeId) => {
      if (limit <= 0) return [];
      if (selectWithNode !== null) {
        const classify: ((target: TargetNode) => DestinationNodeStatus) | null = liveNodeId !== undefined
          ? (target) => classifyDestinationNode(target, liveNodeId, target.kind === "node" && target.nodeId === liveNodeId)
          : seatDirectory !== undefined
            ? (target) => classifyDestinationNodeViaDirectory(seatDirectory, destinationSession, target)
            : null;
        if (classify !== null) {
          const rows = selectWithNode.all(destinationSession, ...ACTIVE_QUEUE_STATES) as Array<{
            qitem_id: string;
            destination_node_id: string | null;
            destination_node_recorded: number;
          }>;
          const out: string[] = [];
          for (const row of rows) {
            if (!isPriorNodeDestination(classify(decodeDestinationTarget(row)))) {
              out.push(row.qitem_id);
              if (out.length >= limit) break;
            }
          }
          return out;
        }
      }
      return (selectLegacy.all(destinationSession, ...ACTIVE_QUEUE_STATES, limit) as Array<{ qitem_id: string }>).map((r) => r.qitem_id);
    },
  };
}

export function queueSeatTasks(queue: OpenQueueRows): SeatTasks {
  return {
    source: "queue",
    exhaustive: false, // OpenRig's own rows only: an empty answer does not prove the seat holds no task in the host's tracker (workspaces-pr1x)
    tasksRepresenting(seat: TaskSeat): Promise<SeatTasksReading> {
      const ids = queue.openIdsFor(seat.sessionName, QUEUE_TASKS_READ_LIMIT, seat.nodeId);
      const tasks = ids.map(taskRef).filter((r): r is TaskRef => r !== null);
      // An open row whose id is not a task reference (a caller-supplied id with a space, say) still means open work: never read it as none.
      if (tasks.length === 0 && ids.length > 0) return Promise.resolve({ kind: "unknown", reason: `${ids.length} open queue row(s) whose id is not a task reference` });
      return Promise.resolve({ kind: "known", tasks });
    },
  };
}

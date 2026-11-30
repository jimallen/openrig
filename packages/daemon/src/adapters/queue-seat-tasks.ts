// workspaces-gy8r: OpenRig's own open work as a source of a seat's tasks. A queue row addressed to the seat that is pending, in progress or blocked
// (the rows `rig ps` counts as assigned work) represents it; the row's id is the task reference.
import type Database from "better-sqlite3";
import { ACTIVE_QUEUE_STATES } from "../domain/queue-repository.js";
import { taskRef, type SeatTasks, type SeatTasksReading, type TaskRef, type TaskSeat } from "../domain/seat-tasks/seat-tasks.js";

/** How many open rows are read per seat: one is enough to represent a seat; a few name what it holds. */
export const QUEUE_TASKS_READ_LIMIT = 20;

export interface OpenQueueRows {
  openIdsFor(destinationSession: string, limit: number): string[];
}

/** OpenQueueRows over the queue table: the ids of the rows addressed to a session that are pending, in progress or blocked (ACTIVE_QUEUE_STATES, the
 *  rows QueueRepository.countOpenFor counts), oldest first, at most `limit`. Read-only. */
export function sqliteOpenQueueRows(db: Database.Database): OpenQueueRows {
  const select = db.prepare(`SELECT qitem_id FROM queue_items WHERE destination_session = ? AND state IN (${ACTIVE_QUEUE_STATES.map(() => "?").join(", ")}) ORDER BY ts_created, qitem_id LIMIT ?`);
  return {
    openIdsFor: (destinationSession, limit) => (select.all(destinationSession, ...ACTIVE_QUEUE_STATES, limit) as Array<{ qitem_id: string }>).map((r) => r.qitem_id),
  };
}

export function queueSeatTasks(queue: OpenQueueRows): SeatTasks {
  return {
    source: "queue",
    tasksRepresenting(seat: TaskSeat): Promise<SeatTasksReading> {
      const ids = queue.openIdsFor(seat.sessionName, QUEUE_TASKS_READ_LIMIT);
      const tasks = ids.map(taskRef).filter((r): r is TaskRef => r !== null);
      // An open row whose id is not a task reference (a caller-supplied id with a space, say) still means open work: never read it as none.
      if (tasks.length === 0 && ids.length > 0) return Promise.resolve({ kind: "unknown", reason: `${ids.length} open queue row(s) whose id is not a task reference` });
      return Promise.resolve({ kind: "known", tasks });
    },
  };
}

// workspaces-gy8r: OpenRig's own open work as a source of a seat's tasks. A queue row addressed to the seat that is pending, in progress or blocked
// (the rows `rig ps` counts as assigned work) represents it; the row's id is the task reference.
import { taskRef, type SeatTasks, type SeatTasksReading, type TaskRef, type TaskSeat } from "../domain/seat-tasks/seat-tasks.js";

/** How many open rows are read per seat: one is enough to represent a seat; a few name what it holds. */
export const QUEUE_TASKS_READ_LIMIT = 20;

export interface OpenQueueRows {
  openIdsFor(destinationSession: string, limit: number): string[];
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

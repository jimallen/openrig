// workspaces-gy8r PR-B (Jim, 2026-11-30: "a seat cannot exist unless it is represented in a task"). Bounded context: rig topology (seats). The
// add_member gate: a seat added to a running rig names the task it is for, and is ADMITTED only when that task can be shown to be open for it.
// Pure: no I/O, no framework, no adapter import. The tracker is reached only through the SeatTasks outbound port (seat-tasks.ts).
//
// Ubiquitous language:
//   - the TRACKER is the configured command source (`seat_tasks.command`); OpenRig's own queue is not a tracker for admission, since a task an
//     operator names when adding a seat is a tracker task (a bead), not a queue row;
//   - a seat is ADMITTED for a task when the task reference is well formed and, with a tracker configured, the tracker reports it open for the
//     new seat; with no tracker, or one that answers the rig is untracked (workspaces-ru5d), the reference's shape is the whole check (there is nothing to ask);
//   - a seat is REFUSED with one of three reasons:
//       task_required: no task, or text that is not a task reference;
//       task_not_open: the tracker answered and does not report this task open for the new seat;
//       task_unknown:  the tracker could not answer (failed, timed out, answered garbage, threw), or no admission is wired at all.
// Invariant (fail closed): only `admitted` lets a seat be created. An unknown is never read as admitted; it is retryable, so it is not read as
// task_not_open either.
import { taskRef, type SeatTasks, type SeatTasksReading, type TaskRef, type TaskSeat } from "./seat-tasks.js";
import type { LogicalId } from "../logical-id.js";

export type SeatAdmissionRefusalCode = "task_required" | "task_not_open" | "task_unknown";

export type SeatAdmissionVerdict =
  | { readonly admitted: true; readonly task: TaskRef; readonly checkedBy: string | null }
  | { readonly admitted: false; readonly code: SeatAdmissionRefusalCode; readonly message: string };

/** Outbound need of the gate: the tracker to ask now, or null when none is configured (read per call, so a setting change applies to the next add). */
export interface SeatAdmission {
  tracker(): SeatTasks | null;
}

/** Inbound use case: admit `seat` for `task` (as the caller sent it: unchecked), asking the tracker when one is configured. */
export async function admitSeat(seat: TaskSeat, task: unknown, admission: SeatAdmission): Promise<SeatAdmissionVerdict> {
  const ref = taskRef(task);
  if (ref === null) {
    return {
      admitted: false,
      code: "task_required",
      message: `A seat is added only for a task: name it with --task <ref> (an open task id: letters, digits and . _ : / # -, at most 200 characters). ${seat.sessionName} was not created.`,
    };
  }
  const tracker = admission.tracker();
  if (tracker === null) return { admitted: true, task: ref, checkedBy: null };
  let reading: SeatTasksReading;
  try {
    reading = await tracker.tasksRepresenting(seat);
  } catch (err) {
    reading = { kind: "unknown", reason: err instanceof Error ? err.message : String(err) };
  }
  // The tracker answered that this rig has none (workspaces-ru5d): the same as no tracker configured, so the ref's shape is the whole check.
  if (reading.kind === "untracked") return { admitted: true, task: ref, checkedBy: null };
  if (reading.kind === "unknown") {
    return {
      admitted: false,
      code: "task_unknown",
      message: `The task tracker (${tracker.source}) could not say whether ${ref} is open for ${seat.sessionName}: ${reading.reason}. Nothing was created; retry the add.`,
    };
  }
  if (!reading.tasks.includes(ref)) {
    return {
      admitted: false,
      code: "task_not_open",
      message: `The task tracker (${tracker.source}) does not report ${ref} open for ${seat.sessionName}. Open or assign the task first, then add the seat. Nothing was created.`,
    };
  }
  return { admitted: true, task: ref, checkedBy: tracker.source };
}

/** The verdict when no admission is wired into the caller: refused, never skipped. */
export function noAdmissionWired(seat: TaskSeat): SeatAdmissionVerdict {
  return {
    admitted: false,
    code: "task_unknown",
    message: `Seat admission is not available in this daemon, so ${seat.sessionName} cannot be admitted. Nothing was created.`,
  };
}

/** The tasks an admitted set of new seats was admitted for, by logical id: what a node added to an existing rig must carry (nodes.task_ref). */
export type AdmittedSeatTasks = ReadonlyMap<LogicalId, TaskRef>;

export type SeatsAdmissionVerdict =
  | { readonly admitted: true; readonly tasks: AdmittedSeatTasks }
  | { readonly admitted: false; readonly code: SeatAdmissionRefusalCode; readonly message: string };

/**
 * Inbound use case for a door that adds several seats to an existing rig at once (expand, import into a target rig): every new seat is admitted for
 * the one `task` the request names, in order, and the first refusal refuses the whole request (nothing is created). With no admission wired it is
 * refused, never skipped. An empty set is admitted (it creates nothing).
 */
export async function admitSeats(seats: readonly TaskSeat[], task: unknown, admission: SeatAdmission | undefined): Promise<SeatsAdmissionVerdict> {
  const tasks: Map<LogicalId, TaskRef> = new Map();
  for (const seat of seats) {
    const verdict = admission ? await admitSeat(seat, task, admission) : noAdmissionWired(seat);
    if (!verdict.admitted) return verdict;
    tasks.set(seat.logicalId, verdict.task);
  }
  return { admitted: true, tasks };
}

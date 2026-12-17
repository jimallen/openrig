import type { SeatAdmissionVerdict, SeatsAdmissionVerdict } from "../../src/domain/seat-tasks/seat-admission.js";
import { taskRef, type TaskRef, type TaskSeat } from "../../src/domain/seat-tasks/seat-tasks.js";
import { must } from "./must.js";

/** workspaces-gy8r: the task test seats are admitted for when a test is not about admission. */
export const TEST_SEAT_TASK_ID = "test-seat-task";
export const TEST_SEAT_TASK: TaskRef = must(taskRef(TEST_SEAT_TASK_ID));

/**
 * An add_member admission that admits every seat for TEST_SEAT_TASK with no tracker, as a daemon without seat_tasks.command admits a well-formed
 * task. For tests that drive PodRigInstantiator.addMemberToPod directly and are not about the gate (seat-admission-route.test.ts is).
 */
export function admitAnyTask(): Promise<SeatAdmissionVerdict> {
  return Promise.resolve({ admitted: true, task: TEST_SEAT_TASK, checkedBy: null });
}

/** The same for a door that adds several seats to an existing rig (PodRigInstantiator.materialize / materializeStructured with a targetRigId). */
export function admitAnyTaskSeats(seats: readonly TaskSeat[]): Promise<SeatsAdmissionVerdict> {
  return Promise.resolve({ admitted: true, tasks: new Map(seats.map((seat) => [seat.logicalId, TEST_SEAT_TASK])) });
}

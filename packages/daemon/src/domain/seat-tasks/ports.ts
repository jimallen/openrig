// The seat-tasks context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of seat-tasks goes through this file.
export { admitSeat, noAdmissionWired } from "./seat-admission.js";
export type { SeatAdmission } from "./seat-admission.js";
export { parseSeatTasksCommand } from "./seat-tasks-command.js";

// The domain root's (core's) imports of this context come through here too (workspaces-43k2.40; the kernel-core-boundary census
// enforces it). Re-exports only; the code lives where it did. A type is here when it is in the signature of a name published here.
export { admitSeats } from "./seat-admission.js";
export type { AdmittedSeatTasks, SeatAdmissionRefusalCode, SeatAdmissionVerdict, SeatsAdmissionVerdict } from "./seat-admission.js";
export type { TaskRef, TaskSeat } from "./seat-tasks.js";

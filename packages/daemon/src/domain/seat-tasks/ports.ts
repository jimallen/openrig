// The seat-tasks context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of seat-tasks goes through this file.
export { admitSeat, noAdmissionWired } from "./seat-admission.js";
export type { SeatAdmission } from "./seat-admission.js";
export { parseSeatTasksCommand } from "./seat-tasks-command.js";

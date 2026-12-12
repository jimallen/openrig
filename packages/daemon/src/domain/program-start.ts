// workspaces-ca02.6: why a program could not be started, in the domain's words. The node adapters map the platform's failure
// once (adapters/node-program-start.ts); the readers decide on these words and never read an errno.

/** `not_installed`: no executable where the program was looked for. `could_not_start`: any other failure to start it. */
export type ProgramStartFailureKind = "not_installed" | "could_not_start";

/** A program that did not start: the kind the readers decide on, and the platform's short name for the failure (or its
 *  message), for the reader's own message only. */
export interface ProgramStartFailure {
  kind: ProgramStartFailureKind;
  detail: string;
}

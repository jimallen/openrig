import type { SessionName } from "./session-name.js";
// The runner ports (workspaces-31l, hexagonal unit 3): what the domain asks of a runner seat's files, in the domain's
// words, so the domain stops importing the pda and pi runner protocols. A pda or pi seat's runner keeps its own files
// under the runtime's state root; where they are and how its sidecar reads are the runner protocol's business, and the
// adapters in src/adapters/runner-seat-files.ts answer them with that protocol. The composition root and the routes
// hand the adapters in.

/** A pda seat's runner, as `rig seat pda-release` needs it. */
export interface PdaSeatRunner {
  /** The seat's state folder under the pda state root, and the two files a release reads and writes there. */
  paths(stateRoot: string, sessionName: SessionName): PdaSeatRunnerPaths;
  /** What the runner's sidecar says, or null when the text is not a sidecar. */
  sidecar(raw: string): PdaSidecar | null;
}

export interface PdaSeatRunnerPaths {
  seatRoot: string;
  runnerStatePath: string;
  releaseRequestPath: string;
}

export interface PdaSidecar {
  /** The outbox head the runner holds for a person, if any. */
  held: { requestId: string; code: string } | null;
  /** The runner wrote that it exited. */
  exited: boolean;
  /** Whether the sidecar is fresh enough at `nowMs` to count as the runner's answer. */
  alive(nowMs: number): boolean;
}

/** A pi (or omp) seat's runner, as the seat-messaging hop needs it. `S` is the sidecar as the hop reads it. */
export interface PiSeatRunner<S> {
  /** The seat's runner sidecar under this state root, or null when it is absent or not a sidecar. */
  state(stateRoot: string, seat: string): S | null;
  /** The seat's state folder under this state root (where its gate log is). */
  seatRoot(stateRoot: string, seat: string): string;
}

import type { ShellExec } from "./shell-exec.js";

/**
 * How a runtime probe failed, in the domain's words (workspaces-ca02.8). A probe is a `<runtime> --version` run through the
 * preflight's shell exec, or a SeatRuntimeProbe. Only the node adapter (adapters/node-runtime-probe-failure.ts) reads the
 * rejection: its codes, exit status, signal and output. The domain decides on these answers and never on a platform code.
 */
export interface ProbeFailureDescription {
  /** Bounded text that is safe to show: an exit status, a recognised failure category, a signal. Never the runtime's own
   *  output, environment, paths or stack trace. With nothing recognised it is "execution failed". */
  readonly detail: string;
  /** Spec preflight's reading: the failure says the executable is missing, either the platform found no such program
   *  and nothing else was recognised, or the shell's output said "not found". It picks the "Pi was not found" notice. */
  readonly executableMissing: boolean;
  /** Runtime sighting's reading: the platform reported no such program, whatever else the failure carries. Unlike
   *  `executableMissing` it never consults the output. Each reading keeps its caller's decision as it was. */
  readonly noSuchProgram: boolean;
}

/** Describes a rejected runtime probe. Implemented by the node adapter; any rejection it does not recognise gets
 *  "execution failed" with both readings false. */
export type ProbeFailureDescriber = (rejection: unknown) => ProbeFailureDescription;

/**
 * The shell exec a runtime probe runs through, together with the describer of its failures. They travel as one
 * dependency, present or absent together, so a context can never hold an exec whose failures it cannot describe.
 * `describeFailure` also describes the failures of a SeatRuntimeProbe passed beside it.
 */
export interface RuntimeProbeExec {
  readonly run: ShellExec;
  readonly describeFailure: ProbeFailureDescriber;
}

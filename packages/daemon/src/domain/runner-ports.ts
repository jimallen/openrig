// Runner state is read through this domain port.

/** A pi (or omp) seat's runner, as the seat-messaging hop needs it. `S` is the sidecar as the hop reads it. */
export interface PiSeatRunner<S> {
  /** The seat's runner sidecar under this state root, or null when it is absent or not a sidecar. */
  state(stateRoot: string, seat: string): S | null;
  /** The seat's state folder under this state root (where its gate log is). */
  seatRoot(stateRoot: string, seat: string): string;
}

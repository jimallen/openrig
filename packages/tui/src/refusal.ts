/** A daemon's refusal, translated into the TUI session's language. */
export interface DaemonRefusal {
  method: string;
  route: string;
  status: number;
  error: string;
  whatToDo: string | null;
}

export type RefusalOrigin = "ambient" | "action";
export interface RefusalSink {
  report(refusal: DaemonRefusal & { origin: RefusalOrigin; presentation: "caller" | "session" }): void;
}

export class DaemonRefusalError extends Error {
  constructor(readonly refusal: DaemonRefusal, readonly freshAllowed?: boolean) {
    super([refusal.error, ...(refusal.whatToDo ? [`what to do: ${refusal.whatToDo}`] : [])].join("\n"));
  }
}

// workspaces-pocg.3: the hc core's wire facts the domain reads: the generation this build speaks, the three ways a call to the core goes wrong, and the
// `hello` it answers with. The runtime verifier judges a core by them. They name no socket and no file; the client that talks to the socket is
// src/adapters/hc-client.ts, which imports them back and re-exports them.

/** The protocol generation this build speaks. A core on any other refuses `hello`, and the daemon must stop there. */
export const HC_GENERATION = 1;

/** A mismatch can arrive from an untyped peer; never render a nonnumeric value. */
export function hcGenerationMismatch(generation: unknown): string {
  return typeof generation === "number"
    ? `core speaks generation ${String(generation)}, this build ${String(HC_GENERATION)}`
    : `core did not report a numeric generation, this build ${String(HC_GENERATION)}`;
}

/** Nothing reached the core: no socket, refused, or `hello` never answered. The core may be fine or gone; a caller
 *  must read this as "unknown", never as "the terminal is gone". */
export class HcUnavailableError extends Error {
  override readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.cause = cause;
    this.name = "HcUnavailableError";
  }
}

/** The request was written and no reply came. It may still take effect: a queued send outlives its client (spike
 *  1+2), so a caller must verify before it retries. */
export class HcOutcomeUnknownError extends Error {
  readonly method: string;
  constructor(message: string, method: string) {
    super(message);
    this.method = method;
    this.name = "HcOutcomeUnknownError";
  }
}

/** The core answered with a refusal. `kind` is hc's stable word: not_found, finished, blocked, status_mismatch,
 *  name_taken, unsupported_generation, ... */
export class HcError extends Error {
  readonly kind: string;
  readonly code: number;
  readonly hint: string | undefined;
  constructor(message: string, kind: string, code: number, hint?: string) {
    super(message);
    this.kind = kind;
    this.code = code;
    this.hint = hint;
    this.name = "HcError";
  }
}

export interface HcHello {
  generation: number;
  version: string;
  /** Which core answered. An older hc leaves out the id, or the whole object (o9o.165 verify-sec F4; workspaces-87f): every reader
   *  handles both, and a pin on the id cannot be judged without one. */
  core?: { id?: string; name?: string };
  framed: boolean;
  methods: string[];
  features: string[];
}

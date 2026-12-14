// Executable Decision Graphs (EDG), Phase 1 (workspaces-q0ygw.1.1; design .workspaces/handoffs/workspaces-q0ygw.1.md, rulings on the
// q0ygw.1 bead). A seat hands OpenRig a graph of literal steps it already knows, gated on receipts it will observe; OpenRig runs the steps
// with no LLM turn between them and stops at the first thing it was not told to expect. This module holds the context's language: the
// validated graph (GraphSpec), its steps, the closed guard language, and the receipt a step's attempt leaves. No I/O.

/** A step's name inside its graph. Minted only by the validator. */
export type StepId = string & { readonly __edgStepId: unique symbol };
/** A run's identity: the graph's own id or one minted for it. Also a folder name, so the grammar is narrow. */
export type GraphId = string & { readonly __edgGraphId: unique symbol };

export const EDG_SPEC_VERSION = 1;
export const STEP_ID_PATTERN: RegExp = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const GRAPH_ID_PATTERN: RegExp = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const ENV_NAME_PATTERN: RegExp = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Each limit's default and ceiling. A value over its ceiling is refused, never clamped. */
export const EDG_LIMITS: {
  readonly maxNodes: { readonly default: number; readonly min: number; readonly ceiling: number };
  readonly maxWallMs: { readonly default: number; readonly min: number; readonly ceiling: number };
  readonly defaultTimeoutMs: { readonly default: number; readonly min: number };
  readonly maxOutputBytes: { readonly default: number; readonly min: number; readonly ceiling: number };
  readonly regexChars: number;
  readonly regexScanBytes: { readonly default: number; readonly min: number; readonly ceiling: number };
  readonly labelChars: number;
  readonly jsonPathSegments: number;
  readonly jsonPathSegmentChars: number;
} = {
  maxNodes: { default: 12, min: 1, ceiling: 32 },
  maxWallMs: { default: 600_000, min: 1_000, ceiling: 1_800_000 },
  defaultTimeoutMs: { default: 120_000, min: 1_000 },
  maxOutputBytes: { default: 8_192, min: 1_024, ceiling: 32_768 },
  regexChars: 256,
  regexScanBytes: { default: 16_384, min: 1, ceiling: 65_536 },
  labelChars: 200,
  jsonPathSegments: 16,
  jsonPathSegmentChars: 128,
};

export type ConflictPolicy = "fail_closed" | "jev";

export interface GraphLimits {
  readonly maxNodes: number;
  readonly maxWallMs: number;
  readonly defaultTimeoutMs: number;
  /** The receipt packet's whole budget, in bytes (no tokenizer exists; about 4 bytes a token). Full output always spills to a file. */
  readonly maxOutputBytes: number;
}

/** A JSON value a json_field guard may compare against. */
export type GuardScalar = string | number | boolean | null;

/** The Phase 1 guard language (CoS ruling Q2): closed, serializable, evaluated only over receipts already observed. */
export type EdgGuard =
  | { readonly op: "always" }
  | { readonly op: "exit_code"; readonly step: StepId; readonly eq: number }
  | { readonly op: "exit_code_not"; readonly step: StepId; readonly neq: number }
  | { readonly op: "all_deps_exit_code"; readonly eq: number }
  | { readonly op: "stdout_matches"; readonly step: StepId; readonly regex: string; readonly maxBytes: number }
  | { readonly op: "stderr_matches"; readonly step: StepId; readonly regex: string; readonly maxBytes: number }
  | { readonly op: "stdout_not_matches"; readonly step: StepId; readonly regex: string; readonly maxBytes: number }
  | { readonly op: "json_field_eq"; readonly step: StepId; readonly path: readonly string[]; readonly value: GuardScalar }
  | { readonly op: "json_field_in"; readonly step: StepId; readonly path: readonly string[]; readonly values: readonly GuardScalar[] }
  | { readonly op: "and"; readonly guards: readonly EdgGuard[] }
  | { readonly op: "or"; readonly guards: readonly EdgGuard[] }
  | { readonly op: "not"; readonly guard: EdgGuard };

/** The one Phase 1 step kind (Jim, Q1): any program, as literal argv, run with no shell, in a confined working directory. */
export interface ExecStep {
  readonly id: StepId;
  readonly kind: "exec";
  /** Never interpreted: no shell, no substitution. argv[0] is any program the seat itself could run. */
  readonly argv: readonly string[];
  /** Relative to the invocation directory; the WorkingDirectory port confines it for real. Absent: the invocation directory. */
  readonly cwd?: string;
  /** Absent: the step inherits the seat's environment. Present: only these variables (CoS ruling Q4). */
  readonly envAllowlist?: readonly string[];
  readonly dependsOn: readonly StepId[];
  /** The resolved guard: when the spec gives none, all dependencies exited 0 (or always, for a step with no dependencies). */
  readonly guard: EdgGuard;
  readonly parallelSafe: boolean;
  readonly timeoutMs: number;
}

/** The fields of an accepted graph. */
export interface GraphSpecBody {
  readonly version: typeof EDG_SPEC_VERSION;
  readonly graphId?: GraphId;
  readonly label?: string;
  readonly limits: GraphLimits;
  readonly conflictPolicy: ConflictPolicy;
  readonly steps: readonly ExecStep[];
  /** sha256 over the canonical JSON of everything above (INV-GRAPH-HASH). */
  readonly graphHash: string;
}

/** A graph the validator accepted. Immutable; its hash binds every run of it. Branded: validateGraph is its only constructor, so a graph
 *  that skipped the invariants cannot be handed to a run (a plain object literal does not type as a GraphSpec). */
export type GraphSpec = GraphSpecBody & { readonly __edgValidatedGraph: unique symbol };

/** How a step's attempt ended, as observed. A non-zero exit is an outcome like any other; the guards decide what follows. */
export type StepOutcome =
  | { readonly kind: "exited"; readonly code: number }
  | { readonly kind: "signaled"; readonly signal: string }
  | { readonly kind: "timed_out" }
  | { readonly kind: "spawn_failed"; readonly reason: string };

/** What one attempt of one step observably did. Written only from what the executor observed (INV-RECEIPT-OBSERVED). */
export interface StepReceipt {
  readonly stepId: StepId;
  readonly attempt: number;
  readonly outcome: StepOutcome;
  /** The last bytes of each stream, at most the run's tail bound. */
  readonly stdoutTail: string;
  readonly stderrTail: string;
  /** True when the tail holds the stream whole (nothing was cut). A json_field guard reads only a whole stdout. */
  readonly stdoutComplete: boolean;
  readonly stderrComplete: boolean;
}

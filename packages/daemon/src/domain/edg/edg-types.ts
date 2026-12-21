// Executable Decision Graphs (EDG), Phase 1 & Phase 3 seam (workspaces-q0ygw.1.1, workspaces-q0ygw.3.1).
// A seat or daemon hands OpenRig a graph of literal steps it already knows, gated on receipts it will observe; OpenRig runs the steps
// with no LLM turn between them and stops at the first thing it was not told to expect. This module holds the context's language: the
// validated graph (GraphSpec / ContinuationGraphSpec), its steps (ExecStep | RigActionStep), the closed guard language, the structural
// receipt pointer ($successor_of:<node_id>), and the receipt a step's attempt leaves. No I/O.

/** A step's name inside its graph. Minted only by the validator. */
export type StepId = string & { readonly __edgStepId: unique symbol };
/** A run's identity: the graph's own id or one minted for it. Also a folder name, so the grammar is narrow. */
export type GraphId = string & { readonly __edgGraphId: unique symbol };

export const EDG_SPEC_VERSION = 1;
export const STEP_ID_PATTERN: RegExp = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const GRAPH_ID_PATTERN: RegExp = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const ENV_NAME_PATTERN: RegExp = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Structural pointer prefix referencing a daemon-minted successor qitem produced by an ancestor queue.handoff step. */
export const SUCCESSOR_REF_PREFIX = "$successor_of:";
/** Synthetic step id used by workflow guarded_exec outcome guards (validateGuardedExecGuard). */
export const SELF_STEP_ID: StepId = "self" as StepId;

/** The three reasoning boundaries a substitution certificate may structurally omit (RFC 3.4). */
export type BypassedBoundary = "in_seat_turn" | "daemon_workflow_step" | "seat_wakeup";
export const BYPASSED_BOUNDARIES: readonly BypassedBoundary[] = ["in_seat_turn", "daemon_workflow_step", "seat_wakeup"];

/** Closed queue states accepted by queue_exit_eq guards. */
export type EdgQueueState = "pending" | "in-progress" | "done" | "blocked" | "failed" | "denied" | "canceled" | "handed-off";
export const EDG_QUEUE_STATES: readonly EdgQueueState[] = [
  "pending", "in-progress", "done", "blocked", "failed", "denied", "canceled", "handed-off",
];

/** Closed target states accepted by rig_action verb queue.close. */
export type EdgQueueCloseState = "done" | "failed" | "denied" | "canceled";
export const EDG_QUEUE_CLOSE_STATES: readonly EdgQueueCloseState[] = ["done", "failed", "denied", "canceled"];

/** Closed workflow exit kinds accepted by rig_action verb workflow.project (mirrors WORKFLOW_EXIT_KINDS). */
export type EdgWorkflowExitKind = "handoff" | "waiting" | "done" | "failed";
export const EDG_WORKFLOW_EXIT_KINDS: readonly EdgWorkflowExitKind[] = ["handoff", "waiting", "done", "failed"];

/** Closed urgency values accepted by rig_action verb seat.send. */
export type EdgSeatSendUrgency = "normal" | "urgent";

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
  readonly verdictValues: number;
  readonly verdictChars: number;
  readonly actionTags: number;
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
  verdictValues: 32,
  verdictChars: 64,
  actionTags: 32,
};

/** workspaces-egtav (INV-WALL-CEILING): the bounds of the host's wall ceiling. A graph's max_wall_ms is bounded by the ceiling the host
 *  sets (policies.edg.max_wall_ceiling_ms); unset it is "default" (EDG_LIMITS.maxWallMs.ceiling), and no host may set it past "absolute". */
export const EDG_WALL_CEILING_MS: { readonly default: number; readonly absolute: number } = {
  default: EDG_LIMITS.maxWallMs.ceiling,
  absolute: 14_400_000,
};

export type EdgWallPolicyReading = { readonly ok: true; readonly policy: EdgWallPolicy } | { readonly ok: false; readonly error: string };

/** workspaces-egtav: the host's wall-ceiling policy, a value object made only by read() (or its two named policies), so a ceiling in
 *  force is always a whole number of ms within EDG_WALL_CEILING_MS. A value out of range is refused, never clamped. */
export class EdgWallPolicy {
  static readonly default: EdgWallPolicy = new EdgWallPolicy(EDG_WALL_CEILING_MS.default);
  static readonly absolute: EdgWallPolicy = new EdgWallPolicy(EDG_WALL_CEILING_MS.absolute);
  readonly maxWallCeilingMs: number;
  private constructor(maxWallCeilingMs: number) { this.maxWallCeilingMs = maxWallCeilingMs; }

  /** The policy from the setting's raw value: unset (undefined or "") is the default; a number, or a string of digits, within the bounds. */
  static read(raw: unknown): EdgWallPolicyReading {
    if (raw === undefined || raw === "") return { ok: true, policy: EdgWallPolicy.default };
    const ms = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    const { default: min, absolute: max } = EDG_WALL_CEILING_MS;
    if (!Number.isSafeInteger(ms) || ms < min || ms > max) {
      return { ok: false, error: "the wall ceiling must be a whole number of ms within " + String(min) + ".." + String(max) + ", got " + JSON.stringify(raw) };
    }
    return { ok: true, policy: new EdgWallPolicy(ms) };
  }
}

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

/** A qitem reference in a Phase 3 guard or rig_action: either a literal qitem id or a validated $successor_of:<step> pointer. */
export type QueueItemTarget =
  | { readonly kind: "literal"; readonly qitemId: string }
  | { readonly kind: "successor_of"; readonly step: StepId };

/** Read-only queue observation supplied to guards via GuardView. Missing verdict always evaluates false (closure != acceptance). */
export interface QueueReceiptObservation {
  readonly state: string;
  readonly acceptanceVerdict?: string;
}

/** The closed EDG guard language (Phase 1 + Phase 3): serializable, evaluated only over receipts already observed. */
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
  | { readonly op: "queue_exit_eq"; readonly qitem: QueueItemTarget; readonly state: EdgQueueState }
  | { readonly op: "acceptance_verdict_in"; readonly qitem: QueueItemTarget; readonly verdicts: readonly string[] }
  | { readonly op: "and"; readonly guards: readonly EdgGuard[] }
  | { readonly op: "or"; readonly guards: readonly EdgGuard[] }
  | { readonly op: "not"; readonly guard: EdgGuard };

/** Phase 1 step kind (Jim, Q1): any program, as literal argv, run with no shell, in a confined working directory. */
export interface ExecStep {
  readonly id: StepId;
  readonly kind: "exec";
  /** Never interpreted: no shell, no substitution, no $successor_of: pointers (INV-LITERAL-CLOSURE). */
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

/** Closed Phase 3 rig_action verbs (RFC 5.2). */
export type RigActionVerb = "queue.handoff" | "queue.close" | "workflow.project" | "seat.send";

/** Authored rig_action specification (may contain validated $successor_of:<step> pointers in qitem fields). */
export type RigActionSpec =
  | {
      readonly verb: "queue.handoff";
      readonly qitem: QueueItemTarget;
      readonly to: string;
      readonly note?: string;
      readonly body?: string;
      readonly summary?: string;
      readonly evidenceRef?: string;
      readonly priority?: string;
      readonly tier?: string;
      readonly tags?: readonly string[];
      readonly targetRepo?: string;
      readonly host?: string;
      readonly completeSource?: boolean;
    }
  | {
      readonly verb: "queue.close";
      readonly qitem: QueueItemTarget;
      readonly state: EdgQueueCloseState;
      readonly closureReason?: string;
      readonly closureTarget?: string;
      readonly note?: string;
      readonly summary?: string;
      readonly evidenceRef?: string;
    }
  | {
      readonly verb: "workflow.project";
      readonly workflowInstanceId: string;
      readonly qitem: QueueItemTarget;
      readonly exit: EdgWorkflowExitKind;
      readonly summary?: string;
      readonly evidenceRef?: string;
    }
  | {
      readonly verb: "seat.send";
      readonly to: string;
      readonly message: string;
      readonly urgency?: EdgSeatSendUrgency;
    };

/** Concrete resolved rig_action passed to RigActionExecutor and SubstitutionCertificate (every $successor_of resolved). */
export type ResolvedRigAction =
  | {
      readonly verb: "queue.handoff";
      readonly qitemId: string;
      readonly to: string;
      readonly note?: string;
      readonly body?: string;
      readonly summary?: string;
      readonly evidenceRef?: string;
      readonly priority?: string;
      readonly tier?: string;
      readonly tags?: readonly string[];
      readonly targetRepo?: string;
      readonly host?: string;
      readonly completeSource?: boolean;
    }
  | {
      readonly verb: "queue.close";
      readonly qitemId: string;
      readonly state: EdgQueueCloseState;
      readonly closureReason?: string;
      readonly closureTarget?: string;
      readonly note?: string;
      readonly summary?: string;
      readonly evidenceRef?: string;
    }
  | {
      readonly verb: "workflow.project";
      readonly workflowInstanceId: string;
      readonly qitemId: string;
      readonly exit: EdgWorkflowExitKind;
      readonly summary?: string;
      readonly evidenceRef?: string;
    }
  | {
      readonly verb: "seat.send";
      readonly to: string;
      readonly message: string;
      readonly urgency?: EdgSeatSendUrgency;
    };

/** Phase 3 daemon-coordination step kind: closed rig_action verbs, zero arbitrary host subprocesses. */
export interface RigActionStep {
  readonly id: StepId;
  readonly kind: "rig_action";
  readonly action: RigActionSpec;
  readonly dependsOn: readonly StepId[];
  readonly guard: EdgGuard;
  readonly parallelSafe: boolean;
  readonly timeoutMs: number;
}

/** Discriminated union of all accepted EDG step kinds. */
export type EdgStep = ExecStep | RigActionStep;

/** The fields of an accepted graph. */
export interface GraphSpecBody {
  readonly version: typeof EDG_SPEC_VERSION;
  readonly graphId?: GraphId;
  readonly label?: string;
  readonly limits: GraphLimits;
  readonly conflictPolicy: ConflictPolicy;
  readonly steps: readonly EdgStep[];
  /** sha256 over the canonical JSON of everything above (INV-GRAPH-HASH). */
  readonly graphHash: string;
}

/** A graph the validator accepted. Immutable; its hash binds every run of it. Branded: validateGraph is its only constructor, so a graph
 *  that skipped the invariants cannot be handed to a run (a plain object literal does not type as a GraphSpec). */
export type GraphSpec = GraphSpecBody & { readonly __edgValidatedGraph: unique symbol };

/** A validated continuation graph (INV-CONTINUATION-PROFILE): every step is a RigActionStep and uses continuation-compatible guards. */
export type ContinuationGraphSpec = GraphSpec & {
  readonly steps: readonly RigActionStep[];
  readonly __edgValidatedContinuation: unique symbol;
};

/** How a step's attempt ended, as observed. A non-zero exit is an outcome like any other; the guards decide what follows. */
export type StepOutcome =
  | { readonly kind: "exited"; readonly code: number }
  | { readonly kind: "signaled"; readonly signal: string }
  | { readonly kind: "timed_out" }
  | { readonly kind: "spawn_failed"; readonly reason: string }
  | { readonly kind: "action_completed"; readonly successorQitemId?: string }
  | { readonly kind: "action_failed"; readonly reason: string };

/** A step succeeded when it exited 0, or its rig_action completed. Anything else (a non-zero exit, a signal, a timeout, a failed spawn, a
 *  failed action) is a failure: the receipt packet shows it, and the scheduler asks whether a guard read it (workspaces-2d9g9). */
export function outcomeSucceeded(outcome: StepOutcome): boolean {
  return (outcome.kind === "exited" && outcome.code === 0) || outcome.kind === "action_completed";
}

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
